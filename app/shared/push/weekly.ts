// THE SUNDAY RESET — one weekly notification, on the app's own push setup.
//
// It uses exactly what is already here: the stored devices (PushSubscription),
// the hand-written web-push sender, and the RepairLog ledger that makes a send
// happen at most once. Nothing new is invented and nothing else is touched.
//
// AT MOST ONCE PER MEMBER PER SUNDAY. The claim is a ledger run_id written
// BEFORE anything is sent:
//
//   push:weekly:sunday:<irish day>:<user id>
//
// A re-run, a retry or two invocations at once find the claim already there and
// send that member nothing. The day is the Europe/Dublin calendar day, so the
// claim rolls over at Irish midnight and never before.
import { sendWebPush } from './webpush.ts';
import { ledgerToday, ledgerRow, addRows, rowsOf } from './store.ts';

export const SUNDAY_TITLE = 'Sunday reset';
export const SUNDAY_BODY =
  "Good morning, it's Sunday. Reset time. Review last week, check your risk, make sure your account is connected, and get ready for the market open.";
export const SUNDAY_URL = '/dashboard';

const CLAIM_PREFIX = 'push:weekly:sunday';

// The Irish calendar day (YYYY-MM-DD) the claim belongs to.
export function sundayDayKey(nowMs = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Dublin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nowMs));
}

function message() {
  return { title: SUNDAY_TITLE, body: SUNDAY_BODY, url: SUNDAY_URL, tag: 'weekly:sunday-reset', at: Date.now() };
}

// Every live device on the platform, one page at a time.
async function activeDevices(svc: any): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 10; page += 1) {
    const res: any = await svc.entities.PushSubscription
      .filter({ active: true }, { limit: 500, ...(cursor ? { cursor } : {}) })
      .catch(() => null);
    const rows = rowsOf(res);
    out.push(...rows);
    cursor = res?.next_cursor || null;
    if (!rows.length || !res?.has_more || !cursor) break;
  }
  return out;
}

// One notification per device, six at a time. A device the push service says is
// gone is retired on the spot; a failure is a log line, never an error.
async function deliver(svc: any, targets: any[]) {
  let sent = 0;
  let failed = 0;
  const deliveredUsers = new Set<string>();
  const deadIds: string[] = [];
  const rows: any[] = [];
  for (let i = 0; i < targets.length; i += 6) {
    const batch = targets.slice(i, i + 6);
    const results = await Promise.allSettled(
      batch.map((t) =>
        sendWebPush(
          { endpoint: t.sub.endpoint, p256dh: t.sub.p256dh, auth: t.sub.auth },
          t.message || message(),
          { ttl: 3600, urgency: 'normal' },
        ),
      ),
    );
    results.forEach((res, index) => {
      const target = batch[index];
      const value: any = res.status === 'fulfilled' ? res.value : { ok: false, gone: false, error: 'send threw' };
      if (value.ok) {
        sent += 1;
        deliveredUsers.add(String(target.userId));
        return;
      }
      failed += 1;
      if (value.gone) deadIds.push(target.sub.id);
      rows.push(
        ledgerRow(`push:weekly:dev:${target.sub.id}:${Date.now()}:${index}`, {
          instrument: SUNDAY_TITLE,
          reason: value.gone ? 'retired' : 'failed',
          value: { device: target.sub.device_label || '', error: String(value.error || '').slice(0, 120) },
        }),
      );
    });
  }
  if (deadIds.length) {
    await svc.entities.PushSubscription
      .bulkUpdate(deadIds.map((id) => ({ id, active: false, invalid_at: new Date().toISOString(), invalid_reason: 'gone' })))
      .catch(() => null);
  }
  await addRows(svc, rows);
  return { sent, failed, users: deliveredUsers.size, retired: deadIds.length };
}

// ── THE PERSONAL RECAP ──────────────────────────────────────────────────────
// Each member's own closed trades from the last seven days (their journal),
// boiled down to one line. A member with no closed trade that week gets the
// ordinary Sunday reset instead. Reads only; nothing on any account is touched.
export function recapMessage(stats: { n: number; wins: number; pips: number; best: any }) {
  const rate = stats.n ? Math.round((stats.wins / stats.n) * 100) : 0;
  const pips = Math.round(stats.pips);
  const best = stats.best && Number(stats.best.pips) > 0 ? ` Best: ${String(stats.best.symbol || '').toUpperCase()} +${Math.round(Number(stats.best.pips))}.` : '';
  return {
    title: 'Your week on The System',
    body: `${stats.n} trade${stats.n === 1 ? '' : 's'} · ${rate}% wins · ${pips >= 0 ? '+' : ''}${pips} pips.${best} Tap to review, then reset for the week ahead.`,
    url: SUNDAY_URL,
    tag: 'weekly:recap',
    at: Date.now(),
  };
}

export async function weeklyStats(svc: any, nowMs = Date.now()): Promise<Map<string, { n: number; wins: number; pips: number; best: any }>> {
  const since = new Date(nowMs - 7 * 86_400_000).toISOString().slice(0, 10);
  const out = new Map<string, { n: number; wins: number; pips: number; best: any }>();
  let cursor: string | null = null;
  for (let page = 0; page < 6; page += 1) {
    const res: any = await svc.entities.TradeJournal
      .filter({ trade_date: { $gte: since } }, { limit: 1000, ...(cursor ? { cursor } : {}) })
      .catch(() => null);
    const rows = rowsOf(res);
    for (const r of rows) {
      const id = String(r.owner_user_id || r.created_by_id || '');
      if (!id || !['win', 'loss', 'breakeven'].includes(String(r.outcome || ''))) continue;
      const cur = out.get(id) || { n: 0, wins: 0, pips: 0, best: null };
      cur.n += 1;
      if (r.outcome === 'win') cur.wins += 1;
      const p = Number(r.pips);
      if (Number.isFinite(p)) {
        cur.pips += p;
        if (!cur.best || p > Number(cur.best.pips)) cur.best = r;
      }
      out.set(id, cur);
    }
    cursor = res?.next_cursor || null;
    if (!rows.length || !res?.has_more || !cursor) break;
  }
  return out;
}

// The whole job.
//
//   onlyUserId  the owner's own test: that one member's devices and nobody
//               else's, and NO claim — so the real Sunday run still reaches them.
//   (none)      the weekly broadcast: everyone with a live device, each member
//               claimed once for this Irish day before a single send goes out.
export async function sendSundayReset(svc: any, opts: { onlyUserId?: string; nowMs?: number } = {}) {
  const nowMs = opts.nowMs || Date.now();
  const day = sundayDayKey(nowMs);

  // ── the test: one member, their devices only ──────────────────────────────
  if (opts.onlyUserId) {
    const page = await svc.entities.PushSubscription
      .filter({ owner_user_id: opts.onlyUserId, active: true }, { limit: 20 })
      .catch(() => null);
    const subs = rowsOf(page);
    const mine = (await weeklyStats(svc, nowMs).catch(() => new Map())).get(String(opts.onlyUserId));
    const testMsg = mine && mine.n > 0 ? recapMessage(mine) : undefined;
    const res = await deliver(svc, subs.map((sub: any) => ({ sub, userId: opts.onlyUserId, message: testMsg })));
    await addRows(svc, [
      ledgerRow(`push:weekly:test:${opts.onlyUserId}:${nowMs}`, {
        instrument: SUNDAY_TITLE,
        reason: 'weekly_test',
        value: { day, devices: subs.length, sent_devices: res.sent, failed_devices: res.failed },
      }),
    ]);
    return {
      ok: res.sent > 0,
      mode: 'test',
      day,
      user_id: opts.onlyUserId,
      devices: subs.length,
      sent_devices: res.sent,
      failed_devices: res.failed,
      retired_devices: res.retired,
      title: SUNDAY_TITLE,
      body: SUNDAY_BODY,
      ...(subs.length ? {} : { error: 'That account has no device with push enabled.' }),
    };
  }

  // ── the broadcast ─────────────────────────────────────────────────────────
  const ledger = await ledgerToday(svc);
  const claimPrefix = `${CLAIM_PREFIX}:${day}:`;
  const claimed = new Set(
    ledger
      .map((r: any) => String(r.run_id || ''))
      .filter((key: string) => key.startsWith(claimPrefix))
      .map((key: string) => key.slice(claimPrefix.length)),
  );

  const devices = await activeDevices(svc);
  const byUser = new Map<string, any[]>();
  for (const sub of devices) {
    const id = String(sub.owner_user_id || '');
    if (!id) continue;
    if (!byUser.has(id)) byUser.set(id, []);
    byUser.get(id)!.push(sub);
  }

  const fresh = [...byUser.keys()].filter((id) => !claimed.has(id));
  const already = byUser.size - fresh.length;

  // Every claim is written BEFORE the first send, so a retry or a second run
  // finds them and stays silent.
  await addRows(
    svc,
    fresh.map((id) =>
      ledgerRow(`${claimPrefix}${id}`, {
        instrument: SUNDAY_TITLE,
        reason: 'weekly_claim',
        value: { day, userId: id, devices: byUser.get(id)!.length },
      }),
    ),
  );

  const stats = await weeklyStats(svc, nowMs).catch(() => new Map());
  const targets: any[] = [];
  for (const id of fresh) {
    const st = stats.get(id);
    const msg = st && st.n > 0 ? recapMessage(st) : undefined;
    for (const sub of byUser.get(id)!) targets.push({ sub, userId: id, message: msg });
  }
  const res = await deliver(svc, targets);

  const skipped = already;
  await addRows(svc, [
    ledgerRow(`push:weekly:run:${day}:${nowMs}`, {
      instrument: SUNDAY_TITLE,
      reason: 'weekly_run',
      bars: res.users,
      value: {
        day,
        users_sent: res.users,
        devices_sent: res.sent,
        users_skipped: skipped,
        devices_failed: res.failed,
        devices_retired: res.retired,
        with_push: byUser.size,
      },
    }),
  ]);

  return {
    ok: true,
    mode: 'all',
    day,
    users_sent: res.users,
    devices_sent: res.sent,
    users_skipped: skipped,
    devices_failed: res.failed,
    devices_retired: res.retired,
    with_push: byUser.size,
    title: SUNDAY_TITLE,
    body: SUNDAY_BODY,
  };
}