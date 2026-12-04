// ── Auto execution: the daily -5% stop ──────────────────────────────────────
//
// The measure is the engine's OWN, unchanged: `day_start_balance` (the account
// balance recorded by the first pass of the day) against the account's EQUITY
// now — so floating loss is included — and the threshold is the engine's own
// `daily_loss_limit_pct` setting (5% by default), the same figure the existing
// daily loss limit uses in limits.ts. Exactly at the limit counts; a hair above
// it does not, and the figure is compared at two decimals so 5.0% is not lost
// to floating-point noise.
//
// When it fires:
//   1. every leg of every pair the ENGINE opened is closed at market (positions
//      this engine did not open are never touched), and any of its own order
//      still resting is chased until the broker's list holds none of its own;
//   2. a persistent halt row is written (AutoExecEvent halt:current) carrying the
//      Irish day, so a restart, a redeploy or another invocation cannot forget
//      it;
//   3. every path that could place an order skips new signals with
//      "Skipped: daily loss halt" and marks them decided;
//   4. the owner is told once.
//
// The halt lifts by itself at midnight Europe/Dublin: the stored day stops
// matching the current Irish day, and the next check clears it.
//
// A 502/504 on a close is unknown, not failed: `closeUntilGone` re-reads the
// broker's position list after every attempt, so a close that landed is never
// sent twice, and the halt stays on until the engine's own list is empty.

import { alertOwner } from './alerts.ts';
import { closeUntilGone } from './protect.ts';
import { readPositions, readSnapshot } from './broker.ts';
import { readWarmAccount } from './warm.ts';
import { readEquityForHalt } from './equity.ts';
import { closeRowLegs, enginePositions, openEngineRows } from './engineClose.ts';
import { EVENT_KEY, readEvent, writeEvent } from './events.ts';
import { DUBLIN_TZ, dublinDayKey } from './day.ts';
import { cashNote, ensureDayCash, noCash, type DayCash } from './cash.ts';

export const DAILY_HALT_REASON = 'Skipped: daily loss halt';
export const DAILY_CLOSE_REASON = 'Daily -5% stop';
// How often the check runs while the engine holds anything open.
export const DAILY_CHECK_MS = 20 * 1000;

// The Irish calendar day lives in day.ts, so the day's opening balance and the
// halt are keyed by exactly the same day. Re-exported here because every caller
// that asks about the halt day already imports this module.
export { DUBLIN_TZ, dublinDayKey };

// The engine's own limit — the figure behind its existing daily loss limit.
export function haltPctOf(setting: any): number {
  const n = Number(setting?.daily_loss_limit_pct);
  return Number.isFinite(n) && n > 0 ? n : 5;
}

// The day's loss as a positive percentage, at two decimals. Null when the day's
// opening balance or the equity is not readable — a missing reading never fires
// the stop.
//
// `cashNet` is the day's deposits minus its withdrawals: money the owner moved
// in or out by hand is not a trading result, so the opening balance is adjusted
// by it before equity is compared with it. The percentage is still of the day's
// own opening balance, so the limit keeps meaning exactly what it always meant.
export function dailyLossPct(setting: any, account: any, cashNet = 0): number | null {
  // A figure that is absent is absent, not zero: Number(null) is 0, which would
  // read as a 100% loss and fire the stop on nothing at all.
  const given = (v: any) => (v === null || v === undefined || v === '' ? NaN : Number(v));
  const start = given(setting?.day_start_balance);
  const equity = given(account?.equity);
  if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(equity)) return null;
  const moved = given(cashNet);
  const base = start + (Number.isFinite(moved) ? moved : 0);
  if (!(base > 0)) return null;
  return Math.round(((base - equity) / start) * 10000) / 100;
}

// The halt in force now: an expired day is reported, not acted on.
export async function readHalt(svc: any, nowMs: number = Date.now()) {
  const row = await readEvent(svc, EVENT_KEY.halt);
  if (!row || String(row.status) !== 'on') return { on: false, expired: false, day: row?.day ?? null, loss_pct: null };
  const today = dublinDayKey(nowMs);
  if (String(row.day || '') !== today) {
    return { on: false, expired: true, day: String(row.day || ''), loss_pct: row.loss_pct ?? null };
  }
  return { on: true, expired: false, day: String(row.day || ''), loss_pct: row.loss_pct ?? null, at: row.at ?? null };
}

export async function setHalt(svc: any, args: { day: string; lossPct: number | null; nowMs?: number }) {
  return writeEvent(svc, EVENT_KEY.halt, {
    kind: 'daily_halt',
    status: 'on',
    day: args.day,
    loss_pct: args.lossPct,
    at: new Date(args.nowMs || Date.now()).toISOString(),
    note: `The day's loss reached ${args.lossPct ?? '?'}% against the ${args.day} opening balance.`,
  });
}

export async function clearHalt(svc: any, day: string, note = 'The Irish day changed — the halt lifted by itself.') {
  return writeEvent(svc, EVENT_KEY.halt, {
    kind: 'daily_halt',
    status: 'off',
    note,
    cleared_at: new Date().toISOString(),
    cleared_for_day: day,
  });
}

// Close everything the engine still holds. Confirmed by the broker's own list,
// every time — that is what makes an unknown answer safe to retry.
async function closeUntilFlat(args: { svc: any; sessionId: string; day: string; dry?: boolean }) {
  const { svc, sessionId, day, dry } = args;
  let legs = 0;
  let pairs = 0;
  const rows = await openEngineRows(svc);
  for (const row of rows) {
    const res = await closeRowLegs(svc, sessionId, row, { reason: DAILY_CLOSE_REASON, dry });
    legs += res.closed.length;
    if (res.closed.length) {
      pairs += 1;
      const confirmedAt = new Date().toISOString();
      await writeEvent(svc, `daily:${day}:${row.id}`, {
        kind: 'daily_close',
        status: res.left.length ? 'partial' : 'closed',
        day,
        signal_id: row.signal_id ?? null,
        order_id: row.id,
        reason: DAILY_CLOSE_REASON,
        legs_closed: res.closed.length,
        at: confirmedAt,
        ...(res.left.length ? { note: 'Still trying to close the remaining leg.' } : { closed_at: confirmedAt }),
      });
    }
  }

  // An engine position whose row was lost (a pass that died between the send and
  // the record) is still this engine's: its own comment is the mark, and nothing
  // without that mark is ever touched.
  const after = await readPositions(sessionId);
  for (const pos of enginePositions(after)) {
    const ticket = String(pos?.ticket ?? pos?.position ?? pos?.id ?? '');
    if (!ticket) continue;
    if (dry) continue;
    const res = await closeUntilGone(sessionId, ticket);
    if (res.closed) legs += 1;
  }

  const finalList = await readPositions(sessionId);
  const left = enginePositions(finalList).length;
  return { legs, pairs, left };
}

// The whole rule, judged on figures the caller already holds: a pass passes the
// snapshot it read for the limits, so this costs nothing extra until it fires.
export async function dailyStopCheck(args: {
  svc: any;
  setting: any;
  sessionId: string;
  account: any;
  positions?: any[] | null;
  dry?: boolean;
  nowMs?: number;
}) {
  const { svc, setting, sessionId, account, dry = false } = args;
  const nowMs = args.nowMs || Date.now();
  const day = dublinDayKey(nowMs);
  const pct = haltPctOf(setting);

  let halt = await readHalt(svc, nowMs);
  if (halt.expired) {
    await clearHalt(svc, day);
    halt = { on: false, expired: false, day, loss_pct: null } as any;
  }

  // The raw figure first: equity against the day's opening balance, which costs
  // nothing. Only when it is at or past the limit — or when a stop is already on
  // — are the day's own cash movements read, and a withdrawal is never allowed
  // to read as a loss.
  const rawLossPct = dailyLossPct(setting, account);
  let cash: DayCash = noCash(day);
  if ((rawLossPct !== null && rawLossPct >= pct) || halt.on) {
    cash = await ensureDayCash(svc, sessionId, setting, {
      startBalance: Number(setting?.day_start_balance),
      currentBalance: Number(account?.balance),
      nowMs,
    });
  }
  const lossPct = dailyLossPct(setting, account, cash.net);
  const engineOpen = enginePositions(args.positions ?? null).length > 0;

  if (!halt.on) {
    if (lossPct === null || lossPct < pct) {
      return { halted: false, loss_pct: lossPct, raw_loss_pct: rawLossPct, cash, threshold: pct, closed: 0, left: 0 };
    }
    // The -5% stop fires. The halt row is written FIRST, so no order can slip
    // through while the closing runs.
    await setHalt(svc, { day, lossPct, nowMs });
    const res = await closeUntilFlat({ svc, sessionId, day, dry });
    await alertOwner(svc, {
      type: 'daily_stop',
      eventId: `${day}:daily-stop`,
      title: `Auto execution — the ${pct}% daily stop fired`,
      body: `The day's loss reached ${lossPct}% (opening balance ${Number(setting?.day_start_balance).toFixed(2)}${
        cash.net ? `, with ${cashNote(cash)} left out` : ''
      }, equity ${Number(account?.equity).toFixed(2)}), so the engine closed ${res.pairs} position(s) (${res.legs} leg${
        res.legs === 1 ? '' : 's'
      })${res.left ? `, with ${res.left} still being retried` : ''}. It places no new trades until midnight Irish time.`,
    }).catch(() => null);
    return { halted: true, loss_pct: lossPct, raw_loss_pct: rawLossPct, cash, threshold: pct, closed: res.legs, pairs: res.pairs, left: res.left };
  }

  // A stop that was fired by money moving out of the account rather than by the
  // market lifts itself here: the same day, judged again without its own cash
  // movements, is under the limit.
  if (lossPct !== null && lossPct < pct) {
    await clearHalt(
      svc,
      day,
      cashNote(cash)
        ? `The ${halt.loss_pct ?? '?'}% reading was not a trading loss — ${cashNote(cash)} is left out of the measure.`
        : `The ${halt.loss_pct ?? '?'}% reading no longer stands against the day's opening balance.`,
    );
    return { halted: false, cleared: true, loss_pct: lossPct, raw_loss_pct: rawLossPct, cash, threshold: pct, closed: 0, left: 0 };
  }

  // Already halted: keep closing until the engine's own list is empty.
  if (!engineOpen) return { halted: true, loss_pct: halt.loss_pct ?? lossPct, raw_loss_pct: rawLossPct, cash, threshold: pct, closed: 0, left: 0 };
  const res = await closeUntilFlat({ svc, sessionId, day, dry });
  return { halted: true, loss_pct: halt.loss_pct ?? lossPct, threshold: pct, closed: res.legs, pairs: res.pairs, left: res.left };
}

// The same rule for the watch loop, which has no pass and no snapshot: it reads
// the loop's own warm account row (written every few seconds on this session)
// and only pays for a real account read when the limit has actually been
// reached. That keeps the check at one small read per cycle and still runs it
// whether or not any watch window is open.
export async function dailyStopWatch(args: {
  svc: any;
  setting: any;
  sessionId: string;
  dry?: boolean;
  nowMs?: number;
}) {
  const { svc, setting, sessionId, dry = false } = args;
  const nowMs = args.nowMs || Date.now();
  const day = dublinDayKey(nowMs);

  let halt = await readHalt(svc, nowMs);
  if (halt.expired) {
    await clearHalt(svc, day);
    halt = { on: false, expired: false, day, loss_pct: null } as any;
  }

  if (!halt.on) {
    // Where the figure comes from matters as much as the figure. The live window
    // is the ONLY writer of the warm row and it closes after four minutes, so
    // between two windows that row is stale within twenty seconds — a check that
    // only ever looked at it would judge nothing for most of the hour. While the
    // engine holds anything open the account is therefore read itself, paced at
    // one read every twenty seconds by equity.ts; with nothing open there is
    // nothing a halt could close and no figure is needed.
    const openRows = await openEngineRows(svc);
    const holdsOpen = openRows.length > 0;
    let fig: any;
    if (holdsOpen) {
      fig = await readEquityForHalt({ svc, sessionId, nowMs });
    } else {
      const warm = await readWarmAccount(svc);
      const equity = Number.isFinite(Number(warm?.equity)) && warm?.equity !== null ? Number(warm?.equity) : null;
      fig = { equity, balance: null, age_ms: null, stale: false, source: 'warm' };
    }

    const lossPct = dailyLossPct(setting, { equity: fig.equity });
    const shape = { stale: Boolean(fig.stale), equity_age_ms: fig.age_ms, equity_source: fig.source };
    if (lossPct === null || lossPct < haltPctOf(setting)) {
      // Nothing open and no figure is not a fault: there is nothing to judge it
      // for. While something IS open and no figure could be read, the check has
      // not run — reported as such, so the guard opens its session and tries
      // again instead of staying quiet.
      return { halted: false, loss_pct: lossPct, checked: !(holdsOpen && lossPct === null), closed: 0, open: openRows.length, ...shape };
    }

    // At or past the limit: the account is read for real, with its positions,
    // before anything closes — so the halt is never fired on an old figure.
    const snap = await readSnapshot(sessionId);
    if (!snap.ok) {
      return { halted: false, loss_pct: lossPct, checked: false, closed: 0, ...shape, note: 'The account could not be read — nothing acted on.' };
    }
    const judged = await dailyStopCheck({ svc, setting, sessionId, account: snap.account, positions: snap.positions, dry, nowMs });
    // What is STILL open after the stop has run: nothing means the guard's run has
    // no reason to keep ticking.
    return { ...judged, open: Number(judged.left) || 0, ...shape };
  }

  const snap = await readSnapshot(sessionId);
  if (!snap.ok) return { halted: true, checked: false, note: 'The account could not be read — the halt stays on.' };
  const judged = await dailyStopCheck({ svc, setting, sessionId, account: snap.account, positions: snap.positions, dry, nowMs });
  return { ...judged, open: Number(judged.left) || 0 };
}