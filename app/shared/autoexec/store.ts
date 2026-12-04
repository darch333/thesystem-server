// ── Auto execution: the one setting row, the lock, and the ledger reads ─────
//
// There must only ever be ONE AutoExecSetting row. The canonical row is the
// NEWEST; older duplicates are merged into it (state forced OFF) and deleted,
// so every reader and every writer in the app works on the same row. A read
// that FAILS never creates a row — that is how the duplicates were born.

import {
  OWNER_USER_ID,
  SETTING_KEY,
  DEFAULT_MAX_SIGNAL_AGE_MIN,
  DEFAULT_MAX_SPREAD_PCT,
  DEFAULT_MAX_OPEN_POSITIONS,
  DEFAULT_DAILY_LOSS_LIMIT_PCT,
  DEFAULT_MIN_FREE_MARGIN,
  DEFAULT_BREAKEVEN_BUFFER_POINTS,
  RUN_LOCK_MS,
  FINGERPRINT_WINDOW_MS,
  LEDGER_SCAN_LIMIT,
} from './config.ts';

import { once } from '../db/read.ts';

export const pageOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

// ── Which desk channel a signal came from ───────────────────────────────────
// Every outcome names the channel the signal arrived from, in the owner's own
// words, so a skip is never just "XAUUSD" with no idea which channel posted it.
// The mapping is read ONCE per pass and held for it: a pass settles many signals
// and the names never change mid-pass, so naming the channel costs one small
// read however many signals the pass decides.
async function channelNames(svc: any): Promise<Map<string, string>> {
  try {
    const rows = pageOf(await svc.entities.SignalChannel.filter({}, { limit: 50 }));
    return new Map(rows.map((r: any) => [String(r.chat_id || ''), String(r.name || '')]));
  } catch {
    return new Map();
  }
}

export async function channelLabel(svc: any, chatId: any): Promise<string> {
  const chat = String(chatId || '');
  if (!chat) return '';
  const map = await once(svc, 'autoexec:channel-names', () => channelNames(svc));
  return String((map as Map<string, string>)?.get(chat) || '');
}

// A row in one of these states is finished: the signal never gets another one.
export const FINAL_STATUSES = ['sent', 'missed', 'skipped', 'failed', 'dry_run'];
export const WAITING_STATUS = 'waiting';

export async function settingsPage(svc: any): Promise<{ rows: any[]; failed: boolean }> {
  try {
    const page = await svc.entities.AutoExecSetting.filter(
      { key: SETTING_KEY },
      { sort: '-created_date', limit: 8 },
    );
    return { rows: pageOf(page), failed: false };
  } catch {
    return { rows: [], failed: true };
  }
}

export async function healSettings(svc: any): Promise<{ row: any | null; removed: string[]; before: any[] }> {
  const { rows, failed } = await settingsPage(svc);
  if (failed || !rows.length) return { row: null, removed: [], before: [] };
  const [canonical, ...rest] = rows;
  if (!rest.length) return { row: canonical, removed: [], before: rows };

  const merged = { ...canonical, state: 'off' };
  try {
    await svc.entities.AutoExecSetting.update(canonical.id, {
      state: 'off',
      updated_at: new Date().toISOString(),
      last_result: `Merged ${rest.length + 1} duplicate setting rows into one — the switch is off.`,
    });
  } catch {
    /* the deletes below still remove the duplicates */
  }
  const removed: string[] = [];
  for (const row of rest) {
    try {
      await svc.entities.AutoExecSetting.delete(row.id);
      removed.push(row.id);
    } catch {
      /* leave it: never throw over a duplicate */
    }
  }
  return { row: merged, removed, before: rows };
}

export async function readSetting(svc: any) {
  const { row } = await healSettings(svc);
  return row;
}

// Created only when the read SUCCEEDED and found nothing at all.
export async function ensureSetting(svc: any) {
  const { rows, failed } = await settingsPage(svc);
  if (failed) return null;
  if (rows.length > 1) return (await healSettings(svc)).row;
  if (rows.length === 1) return rows[0];
  try {
    return await svc.entities.AutoExecSetting.create({
      key: SETTING_KEY,
      owner_user_id: OWNER_USER_ID,
      state: 'off',
      // Both channels start ON, so a fresh row trades exactly as before.
      session_trades_on: true,
      gold_scalps_on: true,
      max_signal_age_minutes: DEFAULT_MAX_SIGNAL_AGE_MIN,
      max_spread_pct: DEFAULT_MAX_SPREAD_PCT,
      max_open_positions: DEFAULT_MAX_OPEN_POSITIONS,
      daily_loss_limit_pct: DEFAULT_DAILY_LOSS_LIMIT_PCT,
      min_free_margin: DEFAULT_MIN_FREE_MARGIN,
      breakeven_buffer_points: DEFAULT_BREAKEVEN_BUFFER_POINTS,
      updated_at: new Date().toISOString(),
    });
  } catch {
    return null;
  }
}

// ── The loop lease ──────────────────────────────────────────────────────────
// A scheduled run holds a 60-second lease that it refreshes on every pass, so a
// second scheduled invocation arriving inside the same five minutes stands down
// instead of running a parallel loop. The per-pass lock still guards the pass
// itself; the lease guards the cadence.
export const LOOP_LEASE_MS = 60 * 1000;

export async function claimLoop(svc: any, setting: any): Promise<string | null> {
  if (!setting?.id) return null;
  const at = Date.parse(String(setting.loop_at || '')) || 0;
  if (at && Date.now() - at < LOOP_LEASE_MS) return null;
  const token = crypto.randomUUID();
  try {
    await svc.entities.AutoExecSetting.update(setting.id, { loop_at: new Date().toISOString(), loop_owner: token });
  } catch {
    return null;
  }
  const after = await readSetting(svc);
  return after?.loop_owner === token ? token : null;
}

export async function touchLoop(svc: any, setting: any, token: string | null) {
  if (!setting?.id || !token) return;
  await svc.entities.AutoExecSetting
    .update(setting.id, { loop_at: new Date().toISOString() })
    .catch(() => {});
}

export async function releaseLoop(svc: any, setting: any, token: string | null) {
  if (!setting?.id || !token) return;
  const after = await readSetting(svc);
  if (after?.loop_owner !== token) return;
  await svc.entities.AutoExecSetting
    .update(setting.id, { loop_at: null, loop_owner: null })
    .catch(() => {});
}

// ── The run lock ─────────────────────────────────────────────────────────────
// Held only while a pass works, so two passes awake at once can never both act.
export async function acquireLock(svc: any, setting: any): Promise<string | null> {
  if (!setting?.id) return null;
  const at = Date.parse(String(setting.lock_at || '')) || 0;
  if (at && Date.now() - at < RUN_LOCK_MS) return null;
  const token = crypto.randomUUID();
  try {
    await svc.entities.AutoExecSetting.update(setting.id, {
      lock_at: new Date().toISOString(),
      lock_token: token,
    });
  } catch {
    return null;
  }
  const after = await readSetting(svc);
  return after?.lock_token === token ? token : null;
}

export async function releaseLock(svc: any, setting: any, token: string | null) {
  if (!setting?.id || !token) return;
  const after = await readSetting(svc);
  if (after?.lock_token !== token) return;
  await svc.entities.AutoExecSetting
    .update(setting.id, { lock_at: null, lock_token: null })
    .catch(() => {});
}

// "Last check" — written at most once every 20 seconds unless it is news.
export async function noteCheck(svc: any, setting: any, result: string, error: string | null = null, force = false) {
  if (!setting?.id) return;
  const at = Date.parse(String(setting.last_check_at || '')) || 0;
  if (!force && at && Date.now() - at < 20000) return;
  const patch: any = {
    last_check_at: new Date().toISOString(),
    last_run_at: new Date().toISOString(),
    last_result: result,
  };
  if (force || error !== setting.last_error) patch.last_error = error;
  await svc.entities.AutoExecSetting.update(setting.id, patch).catch(() => {});
}

// Three targeted reads, and every row needed to stop a duplicate:
//   • the last 24 hours (the fingerprint window),
//   • this pass's signals by id, however old they are,
//   • every row still holding a live position, whatever its age.
// `lean` is for the pass that a NEW signal starts: it needs this signal's own
// rows and the trades still being watched, not the whole day's ledger. The
// 24-hour scan exists to recognise a repeated setup by fingerprint, and that
// fingerprint never stands a signal down — so skipping it can never let a
// duplicate through, it only saves the widest read on the fastest path.
export async function readLedger(svc: any, signalIds: string[], opts: { lean?: boolean } = {}) {
  const since = new Date(Date.now() - FINGERPRINT_WINDOW_MS).toISOString();
  const safe = async (fn: () => Promise<any>): Promise<any[]> => {
    try {
      return pageOf(await fn());
    } catch {
      return [];
    }
  };
  const [recent, forSignals, sent] = await Promise.all([
    opts?.lean
      ? Promise.resolve([])
      : safe(() => svc.entities.AutoExecOrder.filter({ created_date: { $gte: since } }, { sort: '-created_date', limit: LEDGER_SCAN_LIMIT })),
    signalIds.length
      ? safe(() => svc.entities.AutoExecOrder.filter({ signal_id: { $in: signalIds } }, { sort: '-created_date', limit: 60 }))
      : Promise.resolve([]),
    safe(() => svc.entities.AutoExecOrder.filter({ status: 'sent' }, { sort: '-created_date', limit: 30 })),
  ]);

  const rows: any[] = [];
  const seenIds = new Set<string>();
  for (const row of [...forSignals, ...sent, ...recent]) {
    const id = String(row?.id || '');
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    rows.push(row);
  }

  const signalKeys = new Set<string>();
  const dryKeys = new Set<string>();
  const liveFps = new Set<string>();
  const dryFps = new Set<string>();
  const finalBySignal = new Map<string, any>();
  const waitingBySignal = new Map<string, any>();

  for (const row of rows) {
    const key = String(row.signal_key || '');
    if (key && !key.startsWith('autoexec:waiting:')) {
      (key.startsWith('autoexec:dry:') ? dryKeys : signalKeys).add(key);
    }
    const fp = String(row.fingerprint_key || '');
    if (fp) (fp.endsWith(':dry') ? dryFps : liveFps).add(fp);
    const sid = String(row.signal_id || '');
    if (!sid) continue;
    if (FINAL_STATUSES.includes(String(row.status || ''))) {
      if (!finalBySignal.has(sid)) finalBySignal.set(sid, row);
    } else if (String(row.status) === WAITING_STATUS && !waitingBySignal.has(sid)) {
      waitingBySignal.set(sid, row);
    }
  }

  return {
    rows,
    sent,
    // A `pending` row may already have an order at the broker (a pass that
    // stopped between the claim and the record). The sweep looks at these too,
    // because the position carries the comment either way.
    watching: rows.filter((r) => ['sent', 'pending'].includes(String(r.status || ''))),
    signalKeys,
    dryKeys,
    liveFps,
    dryFps,
    finalBySignal,
    waitingBySignal,
    finalFor: (id: string) => finalBySignal.get(String(id)) || null,
    waitingFor: (id: string) => waitingBySignal.get(String(id)) || null,
  };
}