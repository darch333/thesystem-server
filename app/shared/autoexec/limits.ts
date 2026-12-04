import { dublinDayKey } from './day.ts';

// ── Auto execution: the safety limits ───────────────────────────────────────
//
// Pure: no reads, no writes. Three account limits protect the real money, and
// they are the ONLY things that can stand a signal down here:
//
//   1. the maximum open positions the account may carry (30),
//   2. the daily loss limit, measured from the day's opening balance (5%),
//   3. the minimum free margin (150).
//
// There is NO cap on how many signals a day may be taken. Every signal is taken
// while the account can carry it — including one that arrives while other pairs
// are open, and one that arrives while open trades are in drawdown. Open
// positions on a DIFFERENT signal never block anything; only the account's own
// capacity does.
//
// The fourth guard (the spread) lives in decide.ts, because it needs the
// signal's own stop distance to judge it.
//
// A missing reading is never a reason to refuse: the broker routinely answers a
// position re-read with a zero free-margin, and refusing every signal on that
// would skip real trades. Only a real figure that is actually under the limit
// stands a signal down.

export interface LimitVerdict {
  ok: boolean;
  reason: string | null;
}

export interface LimitInput {
  setting: any;
  // As the broker reported it: equity includes floating profit and loss.
  account: { balance?: number | null; equity?: number | null; free_margin?: number | null } | null;
  openPositions: number;
}

const figure = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function evaluateLimits(input: LimitInput): LimitVerdict {
  const setting = input.setting || {};

  const maxOpen = figure(setting.max_open_positions) ?? 30;
  if (maxOpen > 0 && input.openPositions >= maxOpen) {
    return {
      ok: false,
      reason: `The account already holds ${input.openPositions} open positions and the limit is ${maxOpen}.`,
    };
  }

  const pct = figure(setting.daily_loss_limit_pct) ?? 5;
  const start = figure(setting.day_start_balance);
  const equity = figure(input.account?.equity);
  // The day's own deposits and withdrawals are not a trading result: the floor
  // moves with them, exactly as the -5% stop's measure does — so a withdrawal
  // can never stand an entry down as if the market had taken the money.
  const cashNet =
    String(setting.day_cash_day || '') === String(setting.day_key || '') ? figure(setting.day_cash_net) ?? 0 : 0;
  if (pct > 0 && start !== null && start > 0 && equity !== null) {
    const base = start + cashNet;
    const floor = base * (1 - pct / 100);
    if (base > 0 && equity <= floor) {
      return {
        ok: false,
        reason: `Equity ${equity.toFixed(2)} is at or below the ${pct}% daily loss limit (opening balance ${base.toFixed(
          2,
        )}${cashNet ? `, adjusted for the day's cash movements` : ''}, floor ${floor.toFixed(2)}).`,
      };
    }
  }

  const minMargin = figure(setting.min_free_margin) ?? 150;
  const free = figure(input.account?.free_margin);
  // A zero or absent read is not evidence of no margin — it is evidence of a
  // partial read, and it never stands a signal down.
  if (minMargin > 0 && free !== null && free > 0 && free < minMargin) {
    return { ok: false, reason: `Free margin ${free.toFixed(2)} is under the ${minMargin} minimum.` };
  }

  return { ok: true, reason: null };
}

// One day key, so the daily loss limit measures from exactly one opening balance
// a day — and the SAME key the halt uses: midnight Europe/Dublin, winter or
// summer. It used to be UTC, which reset the opening balance at 01:00 Irish time
// in summer while the halt lifted at midnight — an hour of measuring a fresh day
// against yesterday's balance.
export function dayKeyOf(nowMs: number): string {
  return dublinDayKey(nowMs);
}