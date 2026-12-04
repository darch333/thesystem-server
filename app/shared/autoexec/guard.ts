// ── Auto execution: the 20-second guard ─────────────────────────────────────
//
// The live window is what ENTERS trades, and it closes when its own four-minute
// budget ends — so between two windows there is a hole of up to a minute in
// which nothing at all is running on the engine. Two things must never wait for
// a window:
//
//   • the -5% daily stop, which has to be judged at least every twenty seconds
//     the whole time the engine holds anything open;
//   • a channel reply that asked for a close while the entry was still in
//     flight, which has to be finished as soon as the broker confirms it —
//     not on whatever pass happens to come next.
//
// So the guard is deliberately tiny and holds NO price stream: it reads the
// loop's own warm account row (one small read) and only touches the account
// itself when there is something to close.
//
// HOW LONG A RUN LASTS IS DECIDED BY WHAT IS OPEN
//   • Nothing open and nothing deferred: ONE tick and out. A second tick could
//     only find the same nothing, so the remaining window would be pure idle
//     cost. The day is still judged on that tick, so a day already past the
//     limit is halted on it exactly as before.
//   • A position this engine holds, or a close still waiting for the broker:
//     the run keeps ticking every twenty seconds for four minutes and
//     forty-five, which ends inside its own five-minute slot, so the next
//     invocation starts twenty seconds after the last check.
// A pass that places a pair starts a run AT ONCE (see kick.ts), so the long case
// begins with the position rather than up to five minutes later. If that start
// fails, the scheduled run still picks the pair up. A scheduled invocation that
// finds such a run still ticking WAITS for it rather than standing down for its
// whole slot, so a kick landing mid-slot never opens a five-minute hole.
//
// It places no orders, ever. It can only close what this engine already opened.

import { dailyStopWatch, DAILY_CHECK_MS } from './dailyStop.ts';
import { flushPendingCloses } from './channelClose.ts';
import { readLedger, readSetting } from './store.ts';
import { readEvents } from './events.ts';
import { ensureAutoExecSession } from './broker.ts';

// A tick every twenty seconds for four minutes and forty-five, so the window ends
// inside its own five-minute slot and the next invocation starts twenty seconds
// later — the shortest gap the platform's schedule allows.
export const GUARD_TICKS = 15;
const GUARD_WINDOW_MS = 285 * 1000;
export const GUARD_LEASE_MS = 15 * 1000;
const GUARD_LEASE_KEY = 'autoexec:guard';

// One tick. Costs one setting read, one deferred-close read and one warm account
// read while there is nothing to close — a real account read only when the daily
// stop has actually been reached or a deferred close is waiting.
export async function guardTick(args: { base44: any; svc: any; nowMs?: number }) {
  const { base44, svc } = args;
  const nowMs = args.nowMs || Date.now();

  const setting = await readSetting(svc);
  if (!setting?.id) return { ok: false, ran: false, reason: 'no_setting_row' };
  if (String(setting?.state || 'off') === 'off') {
    return { ok: true, ran: false, reason: 'The switch is off.' };
  }
  const dry = String(setting.state) === 'dry';
  let sessionId = String(setting.session_id || '');

  const pending = await readEvents(svc, { kind: 'channel_close', status: 'waiting_broker' }, 10);

  // The day's loss, judged on every tick whatever is open and whatever is
  // deferred. With nothing near the limit this is the warm row only.
  let daily = await dailyStopWatch({ svc, setting, sessionId, dry, nowMs });

  // The check needed the account and could not read it — the stored session may
  // have gone while no window was open. The engine re-opens its OWN session and
  // judges once more, exactly as the live window does, so a halt is never missed
  // because of a dead session.
  if (daily.checked === false) {
    const opened = await ensureAutoExecSession(base44, svc, setting);
    if (opened.ok && opened.sessionId) {
      sessionId = String(opened.sessionId);
      daily = await dailyStopWatch({ svc, setting: { ...setting, session_id: sessionId }, sessionId, dry, nowMs });
    }
  }

  // Is there anything a SECOND tick could find? A position this engine holds open,
  // or a close still waiting for the broker. `null` means this tick could not tell
  // — it could not read the account, so it does not know what is open. Unknown is
  // never treated as idle: a run that cannot see the book keeps its loop.
  const openNow = Number.isFinite(Number(daily.open)) ? Number(daily.open) : null;
  const idle = !pending.length && openNow === 0;

  // Nothing deferred and the day is fine: done for this tick.
  if (!pending.length) {
    return {
      ok: true,
      ran: true,
      checked: daily.checked !== false,
      halted: Boolean(daily.halted),
      left: Number(daily.left) || 0,
      open: openNow,
      idle,
      flushed: 0,
      // The age of the figure the day's loss was judged on, so a stale reading is
      // visible rather than assumed fresh.
      equity_age_ms: daily.equity_age_ms ?? null,
      equity_stale: Boolean(daily.stale),
    };
  }

  // Something asked to close and is still waiting for the broker. The guard has
  // no pass to hang it on, so it finishes it here, confirmed by the broker's own
  // position list — never guessed, and never twice (the event row is the key).
  if (!sessionId) {
    const opened = await ensureAutoExecSession(base44, svc, setting);
    if (opened.ok && opened.sessionId) sessionId = String(opened.sessionId);
  }
  if (!sessionId) {
    return { ok: false, ran: true, halted: Boolean(daily.halted), flushed: 0, reason: 'The engine session could not be opened.' };
  }
  const ids = [...new Set(pending.map((e: any) => String(e.signal_id || '')).filter(Boolean))];
  const { rows } = await readLedger(svc, ids, { lean: true });
  const flushedRes = await flushPendingCloses({ svc, sessionId, rows, dry });
  return {
    ok: true,
    ran: true,
    checked: daily.checked !== false,
    halted: Boolean(daily.halted),
    left: Number(daily.left) || 0,
    open: openNow,
    idle,
    flushed: flushedRes.closed,
    pending: pending.length,
    equity_age_ms: daily.equity_age_ms ?? null,
    equity_stale: Boolean(daily.stale),
  };
}

// A lease row, so a slow predecessor cannot have a second guard ticking beside
// it. It is a convenience, never a lock: if the row cannot be read or written the
// guard simply runs, and the work it does is idempotent anyway.
async function readLease(svc: any) {
  try {
    const page = await svc.entities.RuntimeCache.filter({ key: GUARD_LEASE_KEY }, { limit: 1 });
    const rows = Array.isArray(page) ? page : page?.items || [];
    const row = rows[0];
    return row ? { id: row.id, at: Number(JSON.parse(String(row.payload || '{}'))?.at) || 0 } : null;
  } catch {
    return null;
  }
}

async function writeLease(svc: any, held: any) {
  const payload = JSON.stringify({ at: Date.now() });
  try {
    if (held?.id) await svc.entities.RuntimeCache.update(held.id, { payload });
    else await svc.entities.RuntimeCache.create({ key: GUARD_LEASE_KEY, payload });
  } catch {
    /* no lease is written: the guard still runs */
  }
}

// One scheduled invocation: a tick every twenty seconds for the length of its own
// window. The spacing is a parameter so the proof harness can run the same code
// in milliseconds; nothing in the engine ever shortens it.
export async function runGuard(
  base44: any,
  opts: {
    ticks?: number;
    spacingMs?: number;
    windowMs?: number;
    leaseStepMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
) {
  const svc = base44.asServiceRole;
  const ticks = Math.max(1, Math.min(GUARD_TICKS, Number(opts.ticks) || GUARD_TICKS));
  const spacing = Math.max(0, Number(opts.spacingMs ?? DAILY_CHECK_MS));
  const windowMs = Math.max(0, Number(opts.windowMs ?? GUARD_WINDOW_MS));
  const sleep = opts.sleep || ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const started = Date.now();

  const deadline = started + windowMs;
  const leaseStep = Math.max(1, Number(opts.leaseStepMs ?? GUARD_LEASE_MS));

  // A predecessor still inside its own window is left to finish — it is checking
  // the same twenty seconds. But this invocation does NOT then walk away for five
  // minutes: a run started by a kick can land mid-slot, and standing down for the
  // whole slot would leave a position unchecked until the slot after next. So it
  // waits for the lease to come free, a step at a time and never past its own
  // budget, and then takes over. The lease is a convenience, not a lock: if it
  // cannot be read, the run simply starts.
  let lease = await readLease(svc);
  if (lease && Date.now() - lease.at < GUARD_LEASE_MS) {
    while (lease && Date.now() - lease.at < GUARD_LEASE_MS && Date.now() + leaseStep < deadline) {
      await sleep(leaseStep);
      lease = await readLease(svc);
    }
    if (lease && Date.now() - lease.at < GUARD_LEASE_MS) {
      // Still held and no budget left to wait for it: take one real tick anyway,
      // so this slot is never a hole, and leave the rest of the window to the
      // predecessor. The next invocation resumes the cadence.
      const out = await guardTick({ base44, svc });
      return {
        ok: true,
        ticks: 1,
        idle: Boolean(out.idle),
        open: Number(out.open) || 0,
        halted: Boolean(out.halted),
        flushed: Number(out.flushed) || 0,
        left: Number(out.left) || 0,
        reason: 'A predecessor still holds the cadence — one tick taken, the next run resumes.',
        results: [out],
      };
    }
  }
  await writeLease(svc, lease);

  const ticksRun: any[] = [];
  for (let i = 0; i < ticks; i += 1) {
    if (i) {
      if (spacing) await sleep(spacing);
      // The window ends inside its own slot so the next invocation is not blocked
      // by this one and does not overlap it.
      if (windowMs && Date.now() - started + spacing > windowMs) break;
      await writeLease(svc, await readLease(svc));
    }
    const out = await guardTick({ base44, svc });
    ticksRun.push(out);
    // The switch being off ends the whole invocation at once: nothing to guard.
    if (!out.ran) break;
    // Nothing open and nothing deferred: one tick IS this run. A second tick could
    // only find the same nothing, so the rest of the window would be pure idle
    // cost. The moment anything is open (or a close is deferred) the loop below
    // runs its full twenty-second cadence exactly as before.
    if (out.idle) break;
  }

  // A window that ends hands the lease back, so the next invocation is never
  // skipped by a stale stamp.
  await writeLease(svc, await readLease(svc)).catch(() => null);
  const held = await readLease(svc);
  if (held?.id) await svc.entities.RuntimeCache.update(held.id, { payload: JSON.stringify({ at: 0 }) }).catch(() => null);

  const last = ticksRun[ticksRun.length - 1] || null;
  return {
    ok: true,
    ticks: ticksRun.length,
    // True when the run was the idle one-tick kind: nothing open, nothing deferred.
    idle: Boolean(last?.idle),
    open: Number(last?.open) || 0,
    halted: Boolean(last?.halted),
    flushed: ticksRun.reduce((n, t) => n + (Number(t?.flushed) || 0), 0),
    left: Number(last?.left) || 0,
    reason: last?.reason || null,
    results: ticksRun,
  };
}