// ── Auto execution: the day's own cash movements ────────────────────────────
//
// A withdrawal is not a loss and a deposit is not a profit. The -5% stop judges
// the day on EQUITY against the day's opening balance, so money moved in or out
// of the account by hand lands in that figure as if the market had taken it: on
// 2026-11-20 a 30.00 withdrawal from a 1037.62 account read as a further 2.9% of
// loss and fired the stop on a day that was only 3.16% down.
//
// So the day's own balance operations — deal type 2: deposits, withdrawals and
// credit adjustments, never a trade — are read for the day and taken out of the
// measure: the opening balance is adjusted by them before equity is compared
// with it. A trade's own profit is the trading result and is exactly what the
// stop exists to measure, so trades are never counted here.
//
// WHICH MOVEMENTS BELONG TO THE DAY is decided by the account's own arithmetic,
// not by a clock. Broker stamps run in server time, hours ahead of UTC, and a
// stamp read the wrong way puts last night's credits inside today — so instead
// the deals are walked backwards from the balance read now until the running
// total reaches the day's opening balance. Everything balance-moving inside that
// stretch happened after the opening balance was taken; everything before it did
// not. No time zone, no offset, no daylight saving.
//
// Read from the account's own history and cached on the setting row: a history
// read is far too expensive to make on every 20-second pass. Nothing asks for it
// except a figure already at or past the limit, or a stop that is already on, so
// an ordinary pass costs nothing at all.

import { fxSessionFetch } from '../fxrelayer/fxFetch.ts';
import { dublinDayKey } from './day.ts';

// How long a read total is reused before the history is read again.
export const CASH_TTL_MS = 60 * 1000;
// How far back the walk may go before the history is called too short.
const MAX_WALK = 600;
// Two balances agree when they differ by less than half a cent.
const SAME = 0.05;

export interface DayCash {
  day: string;
  deposits: number;
  // Taken out, as a positive amount.
  withdrawals: number;
  // deposits − withdrawals: what the day's opening balance is adjusted by.
  net: number;
  at: number | null;
  source: 'broker' | 'cached' | 'none';
  error: string | null;
}

const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const round = (v: number) => Math.round(v * 100) / 100;

export const noCash = (day: string): DayCash => ({
  day,
  deposits: 0,
  withdrawals: 0,
  net: 0,
  at: null,
  source: 'none',
  error: null,
});

// The day's balance operations, found by walking the deals back to the day's
// opening balance.
export async function readDayCash(
  sessionId: string,
  args: { startBalance: number; currentBalance: number; nowMs?: number },
): Promise<DayCash> {
  const day = dublinDayKey(args.nowMs || Date.now());
  const start = Number(args.startBalance);
  const current = Number(args.currentBalance);
  if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(current)) {
    return { ...noCash(day), error: 'No balance to walk back from.' };
  }

  let payload: any = null;
  try {
    payload = await fxSessionFetch(sessionId, 'history', { timeoutMs: 20000, retries: 1 });
  } catch (error: any) {
    return { ...noCash(day), error: String(error?.message || error).slice(0, 120) };
  }

  const deals: any[] = Array.isArray(payload?.data?.deals)
    ? payload.data.deals
    : Array.isArray(payload?.deals)
      ? payload.deals
      : [];
  if (!deals.length) return { ...noCash(day), error: 'The account history came back empty.' };

  // Oldest last: the walk undoes one deal at a time towards the opening balance.
  const ordered = deals
    .slice()
    .sort((a, b) => Number(a?.time) - Number(b?.time) || Number(a?.ticket) - Number(b?.ticket));

  let running = current;
  let walked = 0;
  const ops: any[] = [];
  for (let i = ordered.length - 1; i >= 0 && walked < MAX_WALK; i -= 1) {
    if (Math.abs(running - start) <= SAME) break;
    const deal = ordered[i];
    running -= num(deal?.profit);
    walked += 1;
    if (Number(deal?.type) === 2) ops.push(deal);
  }

  // The history does not reach back to the opening balance: a partial total is
  // never claimed, because a half-counted withdrawal reads as a loss again.
  if (Math.abs(running - start) > SAME) {
    return { ...noCash(day), error: 'The history does not reach back to the day\'s opening balance.' };
  }

  let deposits = 0;
  let withdrawals = 0;
  for (const deal of ops) {
    const profit = num(deal?.profit);
    if (profit > 0) deposits += profit;
    else if (profit < 0) withdrawals += -profit;
  }

  return {
    day,
    deposits: round(deposits),
    withdrawals: round(withdrawals),
    net: round(deposits - withdrawals),
    at: Date.now(),
    source: 'broker',
    error: null,
  };
}

// The day's cash movements: the setting row's own total while it is fresh
// enough, else read from the broker and written back. A failed read keeps the
// total already held, so the measure never silently drops a movement it knew.
export async function ensureDayCash(
  svc: any,
  sessionId: string,
  setting: any,
  args: { startBalance: number; currentBalance: number; nowMs?: number },
): Promise<DayCash> {
  const nowMs = args.nowMs || Date.now();
  const day = dublinDayKey(nowMs);
  const cachedAt = Date.parse(String(setting?.day_cash_at || ''));
  const sameDay = String(setting?.day_cash_day || '') === day;
  const held = {
    deposits: num(setting?.day_cash_deposits),
    withdrawals: num(setting?.day_cash_withdrawals),
    net: num(setting?.day_cash_net),
  };

  if (sameDay && Number.isFinite(cachedAt) && nowMs - cachedAt < CASH_TTL_MS) {
    return { day, ...held, at: cachedAt, source: 'cached', error: null };
  }

  const fresh = await readDayCash(sessionId, args);
  if (fresh.source !== 'broker') return sameDay ? { ...fresh, ...held } : fresh;

  await svc.entities.AutoExecSetting.update(setting.id, {
    day_cash_day: fresh.day,
    day_cash_deposits: fresh.deposits,
    day_cash_withdrawals: fresh.withdrawals,
    day_cash_net: fresh.net,
    day_cash_at: new Date(fresh.at as number).toISOString(),
  }).catch(() => null);

  return fresh;
}

// One plain phrase for an alert or the panel: what was moved by hand today.
export function cashNote(cash: DayCash | null): string {
  if (!cash || (!cash.deposits && !cash.withdrawals)) return '';
  const parts = [];
  if (cash.withdrawals) parts.push(`${cash.withdrawals.toFixed(2)} withdrawn`);
  if (cash.deposits) parts.push(`${cash.deposits.toFixed(2)} deposited`);
  return `${parts.join(', ')} today`;
}