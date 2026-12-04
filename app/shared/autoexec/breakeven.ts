// ── Auto execution: break-even on Order B ───────────────────────────────────
//
// Pure. Given what the broker says about the two tickets and the closing deal
// of Order A, it decides whether Order B's stop should move to Order B's OWN
// fill price. The position state at the broker is the truth; the signal tracker
// is only ever a second proof that TP1 was reached, never a price.
//
// The outcomes the log shows:
//   waiting — Order A is still open, so nothing is due yet.
//   move    — the trigger is met: set Order B's stop to its own fill price.
//   done    — Order B's stop is already at or better than that price.
//   skip    — the trade can never break even (A closed at its stop, A closed
//             away from TP1, B already closed, no TP1, A never placed).
//   retry   — something needed is not readable yet; the next pass looks again.
//
// Two rules that are enforced here, not in the caller:
//   • B's entry is read from B'S OWN POSITION, never from the stored row and
//     never from the signal. An unreadable fill is a retry, not a guess.
//   • a move is only ever TOWARD profit: the target must be strictly better than
//     the stop B holds now. A stop that is already at or past break-even is left
//     exactly where it is.

import { signalPipSize } from '../tracking/highWater.ts';

export type BreakEvenAction = 'waiting' | 'move' | 'done' | 'skip' | 'retry';

export interface BreakEvenDecision {
  action: BreakEvenAction;
  reason: string;
  price: number | null;
}

const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// Decimals of a price, so a stop is written the way the broker writes prices
// for that instrument.
function decimalsOf(v: number | null): number {
  if (v == null || !Number.isFinite(v)) return 0;
  const text = String(v);
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : Math.min(8, text.length - dot - 1);
}

// Rounded to the precision of the fill itself (and of the buffer, when one is
// set), so the stop lands on exactly the price B was filled at.
function roundLike(value: number, reference: number | null, hint: number | null): number {
  const decimals = Math.max(decimalsOf(reference), decimalsOf(hint));
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

// How close two prices must be to be the same price: a tenth of a pip on this
// instrument (a cent on gold, a tenth of a pip on a currency pair). Never a
// percentage of the price — a fifth of a percent of gold is eight dollars, which
// is a whole stop distance.
function priceTolerance(pair: string): number {
  return Math.max(1e-8, signalPipSize(pair) / 10);
}

// MT5 records why a deal was made as a number: 4 is the stop, 5 the target,
// 6 a stop-out. The relay may send the word instead, so both are read.
const TP_CODES = ['5'];
const SL_CODES = ['4', '6'];

const isTpReason = (reason: string): boolean =>
  TP_CODES.includes(reason) ||
  reason === 'tp' ||
  reason === 'takeprofit' ||
  reason === 'take_profit' ||
  reason.includes('tp');
const isSlReason = (reason: string): boolean =>
  SL_CODES.includes(reason) ||
  reason === 'sl' ||
  reason === 'so' ||
  reason === 'stop' ||
  reason === 'stoploss' ||
  reason === 'stop_loss' ||
  reason.includes('sl');

export interface BreakEvenInput {
  order: any;
  // Is Order A still open at the broker?
  legAOpen: boolean;
  // Order B's live position, or null when it is no longer open.
  legB: any | null;
  // Order A's closing deal, when the broker reports one.
  legAExit: { reason: string; price: number | null } | null;
  quote: { bid?: number | null; ask?: number | null } | null;
  buffer: number;
  // Has TP1 already been reached on this signal? Read from the desk tracker as a
  // SECOND proof that stands even when the relay's history read comes back empty
  // or the price has since pulled back off TP1.
  tp1Hit?: boolean;
}

export function decideBreakEven(input: BreakEvenInput): BreakEvenDecision {
  const order = input.order || {};
  const direction = String(order.direction || '').toLowerCase();
  const isBuy = direction === 'buy';
  if (!isBuy && direction !== 'sell') {
    return { action: 'skip', reason: 'The signal has no direction.', price: null };
  }
  const tp1 = num(order.tp1);
  if (tp1 == null || tp1 <= 0) {
    return { action: 'skip', reason: 'The signal has no TP1, so break-even can never trigger.', price: null };
  }
  // Without Order A there is no TP1 to confirm — a half-filled pair is left alone.
  if (!order.leg_a_ticket) {
    return { action: 'skip', reason: 'Order A was never placed, so there is no TP1 to wait for.', price: null };
  }
  // Order B must still be open: a closed position has nothing to move.
  if (!input.legB) {
    return { action: 'skip', reason: 'Order B is already closed — nothing to move.', price: null };
  }

  // B's own fill, from B's own position. The stored row is never used as a
  // substitute: a stop set from a guessed price is worse than no stop at all.
  const entry = num(input.legB.open_price ?? input.legB.price_open);
  if (entry == null || entry <= 0) {
    return { action: 'retry', reason: "Order B's own fill price is not readable yet.", price: null };
  }

  const buffer = Number.isFinite(Number(input.buffer)) ? Math.abs(Number(input.buffer)) : 0;
  const target = roundLike(isBuy ? entry + buffer : entry - buffer, entry, buffer);
  const currentSl = num(input.legB.sl);
  const tolerance = priceTolerance(String(order.pair || ''));

  // Never widen risk, and never touch a stop already at or beyond break-even.
  if (currentSl != null) {
    const atOrBetter = isBuy ? currentSl >= target - tolerance : currentSl <= target + tolerance;
    if (atOrBetter) {
      return {
        action: 'done',
        reason: `Order B's stop is already at or better than its own entry ${entry} (${currentSl}).`,
        price: currentSl,
      };
    }
  }

  // The trigger is Order A's confirmed close at TP1. While A is open nothing is
  // moved, whatever the price does.
  if (input.legAOpen) {
    return { action: 'waiting', reason: 'Waiting for Order A to close at TP1 — Order B is untouched until then.', price: null };
  }

  const exit = input.legAExit;
  const exitPrice = exit ? num(exit.price) : null;
  const exitReason = String(exit?.reason || '').toLowerCase();
  const atTp1 = exitPrice != null && (isBuy ? exitPrice >= tp1 - tolerance : exitPrice <= tp1 + tolerance);

  // Order A's own closing deal, matched on A's ticket.
  if (exit && (exit.reason || exitPrice != null)) {
    if (isSlReason(exitReason) && !atTp1) {
      return {
        action: 'skip',
        reason: 'Order A closed at its stop loss — TP1 was never reached, so Order B is left exactly as it is.',
        price: null,
      };
    }
    if (atTp1 || (isTpReason(exitReason) && exitPrice == null)) {
      return {
        action: 'move',
        reason: `Order A closed at TP1 (${exitPrice ?? tp1}) — moving Order B's stop to its own entry ${target}.`,
        price: target,
      };
    }
    // A closed, but the deal does not prove TP1. Keep reading rather than
    // declaring the trade finished: a missing or shuffled history answer is not
    // proof that TP1 was never reached.
    return {
      action: 'retry',
      reason: `Order A has closed (${exitReason || 'no reason given'}${
        exitPrice != null ? ` at ${exitPrice}` : ''
      }) — TP1 (${tp1}) is not proven yet.`,
      price: null,
    };
  }

  // No closing deal yet: the live price is the second proof.
  if (input.tp1Hit) {
    return {
      action: 'move',
      reason: `Order A has closed and TP1 (${tp1}) has been reached on the desk — moving Order B's stop to its own entry ${target}.`,
      price: target,
    };
  }
  const price = num(isBuy ? input.quote?.bid : input.quote?.ask);
  if (price == null) {
    return { action: 'retry', reason: 'Order A has closed and no live price is readable to prove TP1 yet.', price: null };
  }
  const reached = isBuy ? price >= tp1 - tolerance : price <= tp1 + tolerance;
  if (!reached) {
    return {
      action: 'retry',
      reason: `Order A has closed but the price (${price}) has not proven TP1 (${tp1}) — the engine keeps reading.`,
      price: null,
    };
  }
  return {
    action: 'move',
    reason: `Price reached TP1 (${tp1}) with Order A closed — moving Order B's stop to its own entry ${target}.`,
    price: target,
  };
}