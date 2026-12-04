// ── Auto execution: the equity the -5% stop is judged on ────────────────────
//
// WHERE IT COMES FROM
// Only a real broker read ever writes account figures: the live window's own loop
// (every five seconds while a window is open) or a pass. Both land in the warm row
// (autoexec:account), and readWarmAccount refuses a row older than twenty seconds.
//
// WHY THAT ALONE IS NOT ENOUGH
// The window closes after four minutes of every five-minute slot, so between two
// windows nothing refreshes that row: twenty seconds later it is stale, and a
// guard that only ever looked at it would judge the -5% stop on nothing for most
// of the hour. So while the engine holds anything open, the guard reads the
// account itself — at most one read every twenty seconds, never more — and keeps
// the last figure on its own small row, so a tick inside those twenty seconds
// costs no broker read at all, and an answered "no" is not asked again either.
//
// A figure more than sixty seconds old is called stale and logged as such, and is
// still judged on rather than not judged at all: the halt it may fire is confirmed
// against the broker's own account and position list before a single position is
// closed, and a figure a minute old is far nearer the truth than none.

import { readWarmAccount } from './warm.ts';
import { readSnapshot } from './broker.ts';

// At most one real read per this spacing, however often the guard ticks.
export const EQUITY_POLL_MS = 20 * 1000;
// A figure older than this is called stale in the guard's own log.
export const EQUITY_STALE_MS = 60 * 1000;
const KEY = 'autoexec:equity';

export interface EquityFigure {
  equity: number | null;
  balance: number | null;
  // When the stored figure itself was read; 0 when none ever was.
  at: number;
  // How old that figure is, in ms. Null when there is no figure at all.
  age_ms: number | null;
  stale: boolean;
  source: 'warm' | 'broker' | 'remembered' | 'none';
}

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

async function readRow(svc: any) {
  try {
    const page = await svc.entities.RuntimeCache.filter({ key: KEY }, { limit: 1 });
    return rowsOf(page)[0] || null;
  } catch {
    return null;
  }
}

async function writeRow(svc: any, row: any, payload: any) {
  try {
    const body = { payload: JSON.stringify(payload), saved_at: new Date().toISOString() };
    if (row?.id) await svc.entities.RuntimeCache.update(row.id, body);
    else await svc.entities.RuntimeCache.create({ key: KEY, ...body });
  } catch {
    /* a cache that will not write costs the next tick a read, nothing else */
  }
}

const figure = (
  equity: number | null,
  balance: number | null,
  at: number,
  source: EquityFigure['source'],
  nowMs: number,
): EquityFigure => ({
  equity,
  balance,
  at,
  age_ms: at ? Math.max(0, nowMs - at) : null,
  stale: !at || nowMs - at > EQUITY_STALE_MS,
  source,
});

const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// The figure to judge the day's loss on, and how old it is. Costs one small
// entity read when the window's figures are fresh, one real account read at most
// every twenty seconds when they are not.
export async function readEquityForHalt(args: { svc: any; sessionId: string; nowMs?: number }): Promise<EquityFigure> {
  const { svc, sessionId } = args;
  const nowMs = args.nowMs || Date.now();

  // The window's own figures first: nothing is cheaper, and nothing is better,
  // than a reading the loop took seconds ago.
  const warm = await readWarmAccount(svc);
  const warmEquity = num(warm?.equity);
  if (warm && warmEquity !== null) {
    return figure(warmEquity, num(warm.balance), Number(warm.ts) || nowMs, 'warm', nowMs);
  }

  const row = await readRow(svc);
  let held: any = null;
  if (row?.payload) {
    try {
      held = JSON.parse(String(row.payload));
    } catch {
      held = null;
    }
  }
  const triedAt = Number(held?.tried_at) || 0;
  const figAt = Number(held?.fig_at) || 0;
  const heldEquity = num(held?.equity);
  const heldBalance = num(held?.balance);

  // Inside the twenty-second spacing nothing is read at all: the figure in hand
  // stands, and so does the fact that a read was already attempted.
  if (triedAt && nowMs - triedAt < EQUITY_POLL_MS) {
    return heldEquity === null ? figure(null, null, 0, 'none', nowMs) : figure(heldEquity, heldBalance, figAt, 'remembered', nowMs);
  }

  if (!figAt) console.log('[autoexec guard] equity stale — no figure yet; reading the account');
  else if (nowMs - figAt > EQUITY_STALE_MS) {
    console.log(`[autoexec guard] equity stale — last read ${Math.round((nowMs - figAt) / 1000)}s ago; reading the account`);
  }

  const snap: any = sessionId ? await readSnapshot(sessionId) : { ok: false, account: null };
  const equity = snap?.ok ? num(snap?.account?.equity) : null;
  if (equity !== null) {
    const balance = num(snap?.account?.balance);
    await writeRow(svc, row, { tried_at: nowMs, fig_at: nowMs, equity, balance });
    return figure(equity, balance, nowMs, 'broker', nowMs);
  }

  // The broker would not answer: the last figure that could be read stands, and
  // the attempt is stamped so the next twenty seconds cost no read either.
  await writeRow(svc, row, { tried_at: nowMs, fig_at: figAt, equity: heldEquity, balance: heldBalance });
  return heldEquity === null ? figure(null, null, 0, 'none', nowMs) : figure(heldEquity, heldBalance, figAt, 'remembered', nowMs);
}