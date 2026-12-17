// ── Auto execution: the entry decision ──────────────────────────────────────
//
// Pure: given a signal, a live quote and the settings, it says whether to
// enter, to keep waiting, or that the signal can never be entered. Nothing
// here reads or writes anything, so the same rule can be tested without a
// broker and cannot drift between the dry run and the live run.
//
// enter   — the fill-side price is INSIDE the entry zone; place the orders now.
// wait    — the price is outside the zone (or not yet in it). A trade is never
//           taken outside the zone: the signal keeps waiting, and the moment
//           the price trades into the zone the stream enters it.
// blocked — a temporary condition (market shut, no price); nothing is written,
//           so the next run tries again. The spread never blocks: a signal
//           inside its zone is taken whatever the spread is.
// missed  — the chance is gone for good (the stop or TP1 was already touched,
//           or the signal is too old / no longer live).
// skip    — the signal can never be traded as it stands (broken zone, no TP1,
//           instrument not offered by the broker).

export type EntryAction = 'enter' | 'wait' | 'blocked' | 'missed' | 'skip';

export interface Decision {
  action: EntryAction;
  reason: string;
  price: number | null;
  lo: number | null;
  hi: number | null;
  spread: number | null;
  stopDistance: number | null;
}

export interface DecideContext {
  maxAgeMinutes: number;
  maxSpreadPct: number;
  marketClosed: boolean;
  nowMs: number;
}

const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function decideEntry(
  sig: any,
  quote: { bid?: number | null; ask?: number | null } | null,
  ctx: DecideContext,
): Decision {
  const blank = (action: EntryAction, reason: string): Decision => ({
    action,
    reason,
    price: null,
    lo: null,
    hi: null,
    spread: null,
    stopDistance: null,
  });

  // Limit-order signals are not auto executed (members set them by swiping).
  if (String(sig?.order_type || '') === 'Limit') return blank('skip', 'Limit orders are not taken by auto execution.');
  if (Array.isArray(sig?.viewer_ids) && sig.viewer_ids.length > 0) return blank('skip', 'A partner signal is for her own clients, not the owner engine.');
  const direction = String(sig?.direction || '').toLowerCase();
  const isBuy = direction === 'buy';
  if (!isBuy && direction !== 'sell') return blank('skip', 'The signal has no direction.');

  // The signal must still be live. Anything settled, cancelled, expired or
  // already at a target is never entered.
  const status = String(sig?.status || '');
  if (status !== 'active') {
    return blank('missed', `The signal is no longer live (${status || 'unknown'}).`);
  }

  const postedMs = Date.parse(String(sig?.created_date || ''));
  if (!Number.isFinite(postedMs)) return blank('skip', 'The signal has no posted time.');
  const ageMin = (ctx.nowMs - postedMs) / 60000;
  if (ageMin > ctx.maxAgeMinutes) {
    return blank('missed', `The signal is older than ${ctx.maxAgeMinutes} minutes.`);
  }

  const a = num(sig?.entry_min);
  const b = num(sig?.entry_max);
  if (a === null || b === null || a <= 0 || b <= 0) {
    return blank('skip', 'The entry zone is missing or invalid.');
  }
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);

  const stop = num(sig?.stop_loss);
  const tp1 = num(sig?.tp1);
  if (stop === null || stop <= 0) return blank('skip', 'The signal has no stop loss.');
  if (tp1 === null || tp1 <= 0) return blank('skip', 'The signal has no TP1, so no order can be placed.');

  // The price a market order would fill at: the ask for a buy, the bid for a
  // sell — never the mid.
  const side = isBuy ? 'ask' : 'bid';
  const quoted = num(quote?.[side]);
  const live = quoted !== null && quoted > 0 ? quoted : null;
  const other = num(isBuy ? quote?.bid : quote?.ask);
  const spread = live !== null && other !== null ? Math.abs(live - other) : null;

  const base = { price: live, lo, hi, spread, stopDistance: live !== null ? Math.abs(live - stop) : null };

  // The stop or TP1 already traded means the chance is gone for good. Judged
  // only on a real price — with none, there is nothing to say it has traded.
  if (live !== null) {
    if (isBuy ? live <= stop : live >= stop) {
      return { action: 'missed', reason: 'The stop loss has already been touched.', ...base };
    }
    if (isBuy ? live >= tp1 : live <= tp1) {
      return { action: 'missed', reason: 'TP1 has already been reached.', ...base };
    }
  }
  if (Number(sig?.best_tp) >= 1 || Number(sig?.peak_tp) >= 1) {
    return { action: 'missed', reason: 'A target has already been reached on this signal.', ...base };
  }

  if (live === null) return blank('blocked', `No live ${side} price is available right now.`);

  if (ctx.marketClosed) {
    return { action: 'blocked', reason: 'The market for this instrument is closed.', ...base };
  }

  // The zone IS the entry. A trade is never taken outside it — not before the
  // price reaches it, and not after the price has gone past it. Outside the
  // zone the signal waits; the moment the fill-side price trades inside the
  // zone it is entered. Everything that would make the trade wrong for good has
  // already been refused above: a signal that is no longer live, one older than
  // the limit, and one whose stop or TP1 has already traded.
  const inside = live >= lo && live <= hi;
  if (!inside) {
    return {
      action: 'wait',
      reason: `Price ${live} is ${live < lo ? 'below' : 'above'} the entry zone (${lo} – ${hi}) — waiting for it to come into the zone.`,
      ...base,
    };
  }

  // The spread is never a reason to stand aside: inside its zone the signal is
  // taken whatever the spread is at that moment, because a copy account that
  // waits for a tighter spread has simply missed the trade. It is still read
  // and kept on the row so the cost of a wide entry stays visible.
  if (!base.stopDistance || !Number.isFinite(base.stopDistance) || base.stopDistance <= 0) {
    return { action: 'skip', reason: 'The stop loss sits at the entry price, so the trade has no risk distance.', ...base };
  }

  // The spread is never a reason to throw a signal away, but it IS a reason not
  // to pay a wide spread for the entry: while the spread is a larger share of
  // the stop distance than the guard allows, the signal keeps waiting and the
  // price is judged again on the next tick.
  const spreadPctOfStop =
    base.spread != null && base.stopDistance ? (base.spread / base.stopDistance) * 100 : null;
  if (spreadPctOfStop != null && Number.isFinite(ctx.maxSpreadPct) && ctx.maxSpreadPct > 0 && spreadPctOfStop > ctx.maxSpreadPct) {
    return {
      action: 'blocked',
      reason: `The spread (${base.spread}) is ${spreadPctOfStop.toFixed(1)}% of the distance to the stop — the guard allows ${
        ctx.maxSpreadPct
      }%. It keeps watching and enters when the spread tightens.`,
      ...base,
    };
  }

  return {
    action: 'enter',
    reason: 'Price is inside the entry zone.',
    ...base,
  };
}

// One readable fingerprint per setup: instrument, direction, zone, stop and
// both targets. A duplicate row of the same signal folds to the same string.
export function fingerprintOf(sig: any): string {
  const n = (v: any) => (v === null || v === undefined || v === '' ? '-' : String(Number(v)));
  const zone = [num(sig?.entry_min), num(sig?.entry_max)].filter((v) => v !== null);
  const lo = zone.length === 2 ? Math.min(zone[0] as number, zone[1] as number) : '-';
  const hi = zone.length === 2 ? Math.max(zone[0] as number, zone[1] as number) : '-';
  return [
    String(sig?.pair || '').toUpperCase(),
    String(sig?.direction || '').toLowerCase(),
    String(lo),
    String(hi),
    n(sig?.stop_loss),
    n(sig?.tp1),
    n(sig?.tp2),
  ].join('|');
}

// A short, stable hash — enough to key a fingerprint, never a security hash.
export function fingerprintKey(fingerprint: string): string {
  let h = 5381;
  for (let i = 0; i < fingerprint.length; i++) h = ((h << 5) + h + fingerprint.charCodeAt(i)) >>> 0;
  return `autoexec:fp:${h.toString(36)}`;
}

export function signalKeyOf(signalId: string): string {
  return `autoexec:signal:${String(signalId)}`;
}