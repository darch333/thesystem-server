import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { deriveKey, decryptText } from '../../shared/mtaccess/crypto.ts';
import { fxGet } from '../../shared/fxrelayer/urls.ts';
import { scrub } from '../../shared/mtaccess/repairPlan.ts';
import { LIVE_TESTING_LABEL } from '../../shared/fxrelayer/proxyPools.ts';
import { rowsOf, str, sleep, readCache, writeCache } from '../../shared/db/cache.ts';
import { notifyMember } from '../../shared/autoreconnect/notify.ts';
import {
  MAX_PER_TICK,
  GAP_MS,
  MAX_TICKS,
  TOUCH_MS,
  TICK_BUDGET_MS,
  NOTIFY_KEEP,
  NOTIFY_DAY_MS,
  CONNECT_URL,
  NOTIFY_TITLE,
  MSG_NOT_CONNECTED,
  buildQueue,
  classifyFailure,
  insideWindow,
  alreadyNotified,
} from '../../shared/autoreconnect/plan.ts';

// ── The one-off reconnect run ──────────────────────────────────────────────
//
// WHAT IT IS. ONE pass over the accounts that have failed to connect. The run
// builds a queue once, then works through it: up to five accounts per tick, one
// at a time, twenty seconds apart, through the EXISTING ensureFxSession path
// the Session Keeper and Repair connections already call — the account's own
// stored password, on its pinned proxy. Nothing about that path changes here:
// no tries, no waits, no locks, no proxy assignment, no session closed.
//
// IT IS NOT A LOOP. There is no repeating schedule. The run's own record is
// what asks for the next tick, so the moment the queue is finished nothing arms
// it again and the workflow stops firing for good. 60 ticks is the hard stop.
//
// IT NEVER TRIES what a retry cannot fix: refused credentials, an unrecognised
// or demo server, a missing or undecryptable password. Those accounts go
// straight to the member's one notification.
//
// Actions: status (owner) | start (owner, and the publish trigger) |
// tick + rearm (the run workflow only).

const RUN_KEY = 'current';
const NOTIFIED_KEY = 'autoreconnect:notified';
const STALL_MS = 30 * 60 * 1000;

const num = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const iso = (ms: number) => new Date(ms).toISOString();

type Run = { row: any; value: any };

async function loadRun(svc: any): Promise<Run | null> {
  const page = await svc.entities.ReconnectRun.filter({ key: RUN_KEY }, { limit: 1 }).catch(() => ({ items: [] }));
  const row = rowsOf(page)[0] || null;
  return row ? { row, value: row } : null;
}

async function saveRun(svc: any, run: Run | null, patch: any): Promise<void> {
  if (run?.row?.id) {
    await svc.entities.ReconnectRun.update(run.row.id, patch).catch(() => null);
    return;
  }
  await svc.entities.ReconnectRun.create({ key: RUN_KEY, ...patch }).catch(() => null);
}

// A read-only look at the relay: the same /health probe the app's own health
// check reads. It opens nothing and touches no session.
async function relayHealthy(): Promise<{ ok: boolean; status: number; live: number | null; note: string }> {
  const apiKey = process.env.FXRELAYER_API_KEY;
  if (!apiKey) return { ok: false, status: 0, live: null, note: 'No relay key configured' };
  try {
    const res = await fxGet('/health', {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    const d = data?.data || data || {};
    const healthy = res.ok && (d.status === 'healthy' || d.ok === true);
    return {
      ok: healthy,
      status: res.status,
      live: Number.isFinite(Number(d.active_sessions)) ? Number(d.active_sessions) : null,
      note: healthy ? '' : `The relay answered ${res.status}${d.status ? ` (${d.status})` : ''}`,
    };
  } catch {
    return { ok: false, status: 0, live: null, note: 'The relay did not answer' };
  }
}

type Ctx = {
  accounts: any[];
  records: Map<string, any>;
  ctxFor: (a: any) => any;
};

// Everything the queue is built from. The same reads the Session Keeper makes,
// so the two jobs agree on who is approved, who is busy and who is the engine.
async function loadContext(svc: any, now: number): Promise<Ctx> {
  const [accPage, reqPage, joinPage, swipePage, openPage, enginePage, userPage] = await Promise.all([
    svc.entities.FxAccount.filter({}, { limit: 400 }).catch(() => ({ items: [] })),
    svc.entities.MTAccessRequest.filter({ status: 'approved' }, { limit: 400 }).catch(() => ({ items: [] })),
    svc.entities.ClientRequest.filter({ status: 'accepted' }, { limit: 500 }).catch(() => ({ items: [] })),
    svc.entities.AutoCopyOrder
      .filter({ status: { $in: ['queued', 'sent'] }, closed_at: { $exists: false } }, { limit: 200 })
      .catch(() => ({ items: [] })),
    svc.entities.AutoExecOrder.filter({ status: 'sent', closed_at: { $exists: false } }, { limit: 50 }).catch(() => ({ items: [] })),
    svc.entities.AutoExecSetting.filter({ key: 'autoexec' }, { limit: 1 }).catch(() => ({ items: [] })),
    svc.entities.User.list({ limit: 500 }).catch(() => []),
  ]);

  const approved = new Set<string>();
  for (const r of rowsOf(reqPage)) approved.add(str(r.user_id));
  for (const r of rowsOf(joinPage)) approved.add(str(r.user_id));

  const inFlight = new Set<string>();
  for (const o of rowsOf(swipePage)) inFlight.add(str(o.owner_user_id));
  for (const o of rowsOf(openPage)) inFlight.add(str(o.owner_user_id));

  // The owner and the admins are never queued and never written to.
  const staff = new Set<string>();
  const nameOf: Record<string, string> = {};
  for (const u of rowsOf(userPage)) {
    const id = str(u.id);
    nameOf[id] = str(u.full_name) || '(no name)';
    if (str(u.role) === 'admin') staff.add(id);
  }

  const engine = rowsOf(enginePage)[0] || null;
  const engineSessionId = str(engine?.session_id);

  // Decrypting a stored password is CPU only — no read, no relay call.
  let key: any = null;
  try {
    const secret = process.env.MT_ACCESS_ENC_KEY;
    if (secret) key = await deriveKey(secret);
  } catch {
    key = null;
  }
  const checkPassword = async (record: any) => {
    if (!record?.mt5_password || !key) return false;
    try {
      const plain = await decryptText(key, str(record.mt5_password));
      return Boolean(String(plain || '').trim());
    } catch {
      return false;
    }
  };

  const accounts: any[] = [];
  for (const a of rowsOf(accPage)) {
    const memberId = str(a.owner_user_id);
    const hasPassword = await checkPassword(a);
    accounts.push({
      record: a,
      id: str(a.id),
      member: nameOf[memberId] || '(no name)',
      memberId,
      server: str(a.mt5_server),
      status: str(a.status),
      sessionId: str(a.fx_session_id),
      error: str(a.session_error),
      // When the session path last touched this account — the keeper's renewals
      // and a repair press both write these. Nothing extra is read for it.
      touchedMs: Math.max(Date.parse(str(a.session_verified_at)) || 0, Date.parse(str(a.updated_date)) || 0),
      hasPassword,
      proxyLabel: a.proxy_host ? 'pinned' : 'none',
      // A record the member switched off is a deliberate state: never
      // reconnected behind their back.
      deliberate: a.active === false,
      liveTesting: str(a.label) === LIVE_TESTING_LABEL,
    });
  }

  const ctxFor = (a: any) => ({
    approved: approved.has(a.memberId),
    staff: staff.has(a.memberId),
    inFlight: inFlight.has(a.memberId),
    engineAccount: Boolean(engineSessionId) && a.sessionId === engineSessionId,
  });

  return { accounts, records: new Map(accounts.map((a) => [a.id, a])), ctxFor };
}

const countsOf = (queue: any[]) => ({
  queued: queue.filter((e) => e.state === 'queued').length,
  reconnected: queue.filter((e) => e.state === 'connected').length,
  failed: queue.filter((e) => e.state === 'failed').length,
  notified: queue.filter((e) => e.notified_at).length,
  waiting: queue.filter((e) => (e.state === 'failed' || e.state === 'notify') && !e.notified_at).length,
  total: queue.length,
});

// ── start: build the queue and arm the first tick ───────────────────────────
async function startRun(svc: any, body: any, now: number): Promise<Response> {
  const existing = await loadRun(svc);

  // A publish must not restart a run that is still working. The owner's
  // "Run again" always starts a fresh one.
  if (body?.on_publish === true && str(existing?.value?.status) === 'running') {
    return Response.json({ ok: true, skipped: 'a run is already going' });
  }

  const ctx = await loadContext(svc, now);
  const plan = buildQueue({ accounts: ctx.accounts, ctxFor: ctx.ctxFor });
  const queue = [...plan.attempt, ...plan.notify].map((e) => ({ ...e, notified_at: null, note: '' }));

  // Arm on a clean false → true edge, so the run workflow always fires.
  if (existing?.value?.armed === true) {
    await saveRun(svc, existing, { armed: false });
    existing!.value = { ...existing!.value, armed: false };
  }

  await saveRun(svc, existing, {
    key: RUN_KEY,
    status: 'running',
    armed: true,
    ticks: 0,
    started_at: iso(now),
    finished_at: null,
    last_tick_at: null,
    wake_at: iso(now),
    stop_reason: '',
    queue,
  });

  return Response.json({
    ok: true,
    mode: 'start',
    counts: countsOf(queue),
    skipped: plan.skipped,
  });
}

// ── rearm: the run workflow asking for the next tick ────────────────────────
async function rearm(svc: any, now: number): Promise<Response> {
  const run = await loadRun(svc);
  if (!run || str(run.value.status) !== 'running') {
    return Response.json({ ok: true, more: false, done: true });
  }
  await saveRun(svc, run, { armed: true, wake_at: iso(now) });
  return Response.json({ ok: true, rearmed: true });
}

// ── tick: the next batch, the held messages, and whether there is more ──────
async function tick(base44: any, svc: any, now: number): Promise<Response> {
  const run = await loadRun(svc);
  if (!run || str(run.value.status) !== 'running') {
    return Response.json({ ok: true, more: false, done: true });
  }

  const ticks = num(run.value.ticks) + 1;
  if (ticks > MAX_TICKS) {
    await saveRun(svc, run, {
      status: 'done',
      armed: false,
      ticks,
      finished_at: iso(now),
      stop_reason: `Stopped at the ${MAX_TICKS}-tick safety stop`,
    });
    return Response.json({ ok: true, more: false, done: true, stop: 'tick cap' });
  }

  // Disarm FIRST: this tick's own progress writes must never start another one.
  await saveRun(svc, run, { armed: false, ticks, last_tick_at: iso(now) });

  const health = await relayHealthy();
  if (!health.ok) {
    // Nothing is attempted this tick. The run stays alive for the next one.
    return Response.json({ ok: true, more: true, hold: false, skipped: 'relay not healthy', relay: health });
  }

  const ctx = await loadContext(svc, now);
  const queue: any[] = Array.isArray(run.value.queue) ? run.value.queue.map((e: any) => ({ ...e })) : [];
  const started = Date.now();
  let attempted = 0;
  let consecutive5xx = 0;
  let stopReason = '';

  for (const entry of queue) {
    if (entry.state !== 'queued') continue;
    if (attempted >= MAX_PER_TICK) break;
    if (Date.now() - started > TICK_BUDGET_MS) {
      stopReason = 'Out of time for this tick';
      break;
    }

    const account = ctx.records.get(str(entry.account_id));
    if (!account) {
      entry.state = 'skipped';
      entry.reason = 'The account is no longer there';
      continue;
    }
    // The keeper and a repair press use the same session path: leave an account
    // they touched in the last ten minutes for a later tick.
    if (account.touchedMs && now - account.touchedMs < TOUCH_MS) {
      entry.reason = 'Waiting — the keeper or a repair touched it in the last 10 minutes';
      continue;
    }

    let res: any;
    try {
      // THE existing path, called exactly as the keeper and repair call it.
      res = await ensureFxSession(base44, account.record, svc.entities.FxAccount, { forceProbe: true });
    } catch (error: any) {
      res = { ok: false, status: Number(error?.status) || 0, error: str(error?.message) };
    }

    const httpStatus = Number(res?.status) || Number(res?.probe_status) || 0;
    const outcome = res?.ok ? 'connected' : res?.busy ? 'waiting' : 'failed';
    const reason = classifyFailure({
      server: account.server,
      message: str(res?.error) || account.error,
      status: httpStatus,
      hasPassword: account.hasPassword,
      hasSession: Boolean(res?.sessionId),
    });

    await svc.entities.ConnectAttempt.create({
      account_id: account.id,
      member_user_id: account.memberId,
      member_name: account.member,
      source: 'auto',
      // The existing path probes first and only opens a dead session.
      step: str(res?.how) === 'kept' ? 'session probe' : 'session open',
      outcome,
      http_status: httpStatus,
      error_code: reason,
      relay_body: scrub(str(res?.error)).slice(0, 300),
      proxy_label: account.proxyLabel,
      at: iso(Date.now()),
    }).catch(() => null);

    attempted += 1;
    if (outcome === 'connected') {
      entry.state = 'connected';
      entry.reason = '';
    } else {
      // Tried once only: a busy relay or a failed open both end this account's
      // attempt, and the member is told the account is not connected.
      entry.state = 'failed';
      entry.reason = outcome === 'waiting' ? 'The relay was busy with it' : reason;
      entry.message = MSG_NOT_CONNECTED;
    }

    if (httpStatus >= 500) consecutive5xx += 1;
    else consecutive5xx = 0;
    if (consecutive5xx >= 3) {
      stopReason = 'Three 5xx in a row — waiting for the next tick';
      break;
    }
    if (attempted < MAX_PER_TICK) await sleep(GAP_MS);
  }

  // ── who is owed a message, and may it go now? ───────────────────────────
  const found = await readCache(svc, NOTIFIED_KEY);
  const map: Record<string, string> = { ...(found?.value?.map || {}) };
  const open = insideWindow(Date.now());
  let notified = 0;
  let held = 0;

  for (const entry of queue) {
    if (entry.state !== 'failed' && entry.state !== 'notify') continue;
    if (entry.notified_at) continue;
    if (alreadyNotified(map, str(entry.user_id), Date.now())) {
      entry.notified_at = iso(Date.now());
      entry.note = 'Already told today';
      continue;
    }
    if (!open) {
      held += 1;
      continue;
    }
    const sent = await notifyMember(svc, str(entry.user_id), {
      title: NOTIFY_TITLE,
      body: str(entry.message) || MSG_NOT_CONNECTED,
      url: CONNECT_URL,
    });
    entry.notified_at = iso(Date.now());
    entry.note = sent.ok ? 'Told' : str(sent.reason);
    if (sent.ok) {
      map[str(entry.user_id)] = iso(Date.now());
      notified += 1;
    }
  }

  if (notified > 0) {
    const cutoff = Date.now() - NOTIFY_DAY_MS;
    const trimmed: Record<string, string> = {};
    for (const [id, at] of Object.entries(map)) {
      if ((Date.parse(at) || 0) > cutoff) trimmed[id] = at;
    }
    await writeCache(svc, NOTIFIED_KEY, { map: Object.fromEntries(Object.entries(trimmed).slice(-NOTIFY_KEEP)) });
  }

  const stillQueued = queue.some((e) => e.state === 'queued');
  const stillHeld = queue.some((e) => (e.state === 'failed' || e.state === 'notify') && !e.notified_at);
  const more = stillQueued || stillHeld;
  const hold = !stillQueued && stillHeld;

  await saveRun(svc, run, {
    queue,
    status: more ? 'running' : 'done',
    armed: false,
    ticks,
    last_tick_at: iso(Date.now()),
    finished_at: more ? null : iso(Date.now()),
    stop_reason: more ? stopReason : 'Finished',
  });

  return Response.json({
    ok: true,
    more,
    hold,
    attempted,
    notified,
    held,
    left: countsOf(queue).queued,
    stop: stopReason,
    relay: health,
  });
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = str(body?.action || 'status');
    const now = Date.now();

    if (action === 'start') return await startRun(svc, body, now);
    if (action === 'tick') return await tick(base44, svc, now);
    if (action === 'rearm') return await rearm(svc, now);

    // ── status: the owner's one line ──────────────────────────────────────
    const run = await loadRun(svc);
    const queue: any[] = Array.isArray(run?.value?.queue) ? run.value.queue : [];
    const lastTick = Date.parse(str(run?.value?.last_tick_at)) || 0;
    const status = str(run?.value?.status) || 'idle';
    return Response.json({
      ok: true,
      status,
      counts: countsOf(queue),
      ticks: num(run?.value?.ticks),
      started_at: str(run?.value?.started_at) || null,
      finished_at: str(run?.value?.finished_at) || null,
      last_tick_at: str(run?.value?.last_tick_at) || null,
      stop_reason: str(run?.value?.stop_reason),
      stalled: status === 'running' && lastTick > 0 && now - lastTick > STALL_MS,
    });
  } catch (error: any) {
    return Response.json(
      { error: 'The reconnect run could not answer', detail: str(error?.message).slice(0, 200) },
      { status: 500 },
    );
  }
}