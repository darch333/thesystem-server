// ── A signal's result: ONE rule, every writer and every reader ───────────────
//
// A signal's result is a HIGH-WATER MARK. The moment it reaches a take-profit,
// where it got to is permanent: the pips are measured from entry to the highest
// target it reached, and nothing that happens afterwards — price falling back to
// an earlier target, back to entry, or running on into the stop — may lower,
// replace or remove them.
//
// The stop is recorded only as HOW the signal finally closed (`closed_by`),
// never as its result. Only a signal stopped before it ever reached a take
// profit is a loss, and its pips run from entry to the stop, exactly as before.
//
// Every total, average, win rate, card and stats page reads pips through this
// module, so no two readers can disagree about the same signal.

export const TP_RANK: Record<string, number> = {
  active: 0,
  tp1_hit: 1,
  tp2_hit: 2,
  tp3_hit: 3,
  tp4_hit: 4,
  tp5_hit: 5,
};

// Channel wording that means a metal or a coin rather than a ticker.
const ALIASES: Record<string, string> = {
  GOLD: 'XAUUSD',
  XAU: 'XAUUSD',
  BITCOIN: 'BTCUSD',
  BTC: 'BTCUSD',
};

export function signalPipSize(pair: string): number {
  const raw = String(pair || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const p = ALIASES[raw] || raw;
  if (p === 'XAUUSD' || p === 'XAGUSD') return 0.1;
  if (p === 'BTCUSD' || p === 'ETHUSD') return 1;
  if (/JPY$/.test(p)) return 0.01;
  if (/^[A-Z]{6}$/.test(p)) return 0.0001;
  return 1;
}

// Signed pips from the entry midpoint to a price, in the record's direction.
// The bounds are ordered, so a zone written high-to-low measures the same.
export function pipsFromEntry(rec: any, price: number): number | null {
  const a = Number(rec?.entry_min);
  const b = Number(rec?.entry_max);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  if (!Number.isFinite(price) || price <= 0) return null;
  const entry = (Math.min(a, b) + Math.max(a, b)) / 2;
  const dir = rec?.direction === 'buy' ? 1 : -1;
  return Number((((price - entry) / signalPipSize(String(rec?.pair || ''))) * dir).toFixed(1));
}

// The price of a target level, or null when the signal carries no such level.
export function tpPriceAt(s: any, n: number): number | null {
  if (!Number.isFinite(n) || n < 1) return null;
  const v = Number(s?.[`tp${n}`]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

// The highest target the signal is known to have reached: the stored mark, the
// stored best, or — for records written before the mark existed — its status.
export function peakTpOf(s: any): number {
  const stored = Math.max(Number(s?.peak_tp) || 0, Number(s?.best_tp) || 0);
  const rank = TP_RANK[String(s?.status || '')] ?? 0;
  return Math.min(5, Math.max(stored, rank));
}

// The pips at that mark: entry to the target reached.
export function peakPipsOf(s: any, peak: number = peakTpOf(s)): number | null {
  if (peak < 1) return null;
  const price = tpPriceAt(s, peak);
  if (price != null) {
    const pips = pipsFromEntry(s, price);
    if (pips != null) return pips;
  }
  const stored = Number(s?.peak_pips);
  return Number.isFinite(stored) ? stored : null;
}

// A newly reached level, merged in — the mark only ever goes up.
export function raisePeak(s: any, reached: number): Record<string, any> {
  const peak = peakTpOf(s);
  if (!Number.isFinite(reached) || reached < 1 || reached <= peak) return {};
  const patch: Record<string, any> = { best_tp: reached, peak_tp: reached };
  const price = tpPriceAt(s, reached);
  const pips = price == null ? null : pipsFromEntry(s, price);
  if (pips != null) patch.peak_pips = pips;
  return patch;
}

// How a signal closed. Only `stop`/`entry` can ever be a loss or a breakeven,
// and only when no target was reached first.
export type CloseReason = 'tp' | 'stop' | 'entry' | 'client' | 'expired';

// The one settle rule. Given a signal whose mark is current, returns exactly
// the fields to store: a win at its highest target whenever one was reached,
// otherwise the loss or breakeven the close reason earns.
//
// A target reached is ALWAYS a win — TP1 banked and then the stop taken
// afterwards is a win, never a loss. The stop that follows only records how the
// signal finished (`closed_by`).
export function settleSignal(s: any, closedBy: CloseReason): Record<string, any> {
  const peak = peakTpOf(s);
  if (peak >= 1) {
    const peakPips = peakPipsOf(s, peak);
    // Pips come from the target reached. When that level carries no usable
    // price, the read-side fallback supplies them, so a win can never inherit
    // the stop's negative figure.
    const pips = peakPips != null
      ? peakPips
      : signalResultPips({ ...s, peak_tp: peak, best_tp: peak, status: 'closed_win' });
    return {
      status: 'closed_win',
      best_tp: peak,
      peak_tp: peak,
      ...(peakPips != null ? { peak_pips: peakPips } : {}),
      result_pips: pips,
      closed_by: closedBy,
    };
  }
  if (closedBy === 'stop') {
    const pips = pipsFromEntry(s, Number(s?.stop_loss));
    return {
      status: 'closed_loss',
      closed_by: 'stop',
      ...(pips != null ? { result_pips: pips } : {}),
    };
  }
  if (closedBy === 'entry') {
    return { status: 'closed_breakeven', result_pips: 0, closed_by: 'entry' };
  }
  if (closedBy === 'expired') {
    return { status: 'expired', closed_by: 'expired' };
  }
  return { status: 'closed_win', closed_by: 'client' };
}

// The stored result pips of a signal — from the high-water mark, never from how
// it happened to close. Used by every total, average, win rate and leaderboard.
export function signalResultPips(s: any): number {
  const peak = peakTpOf(s);
  if (peak >= 1) {
    const pips = peakPipsOf(s, peak);
    if (pips != null) return pips;
    // No price stored on the level it reached: fall back to the highest priced
    // target at or below the mark, then to a positive stored result.
    for (let n = peak; n >= 1; n--) {
      const price = tpPriceAt(s, n);
      if (price != null) return pipsFromEntry(s, price) ?? 0;
    }
    const stored = Number(s?.result_pips);
    if (Number.isFinite(stored) && stored > 0) return stored;
    return 0;
  }
  const stored = Number(s?.result_pips);
  if (Number.isFinite(stored)) return stored;
  if (String(s?.status) === 'closed_loss') {
    const pips = pipsFromEntry(s, Number(s?.stop_loss));
    if (pips != null) return pips;
  }
  return 0;
}

// Whether the signal counts as a win at all — a target reached, whatever the
// signal's status says now.
export function isWinOf(s: any): boolean {
  return peakTpOf(s) >= 1;
}