// Relationship measurement.
//
// The system works out how each cross-market instrument relates to each tradeable
// one from the price history it already holds. Nothing here is told that gold
// moves against the dollar or that indices move against yields — it measures the
// relationship on the window it has, reports how strong it is, and reports
// whether it is holding or changing.
//
// A relationship is therefore dynamic context, not a rule. When the data says a
// correlation has weakened or flipped, that is what the engine passes on.

import type { Candle } from "../market/types.ts";

export interface CorrelationRead {
  partner: string; // the tradeable instrument this relationship is measured against
  bars: number; // overlapping daily observations used
  value: number | null; // Pearson r on daily returns, long window
  strength: number; // |value|, 0 when unmeasured
  direction: "same" | "inverse" | "none";
  recent: number | null; // r on the short window
  change: number | null; // recent − value
  regime: "strengthening" | "weakening" | "stable" | "flipped" | "unknown";
  relativeStrength: number | null; // partner's cumulative return minus the context's, in %
  divergence: boolean; // normally coupled, but moving apart right now
  note: string;
}

const DAY_MS = 86_400_000;

// Daily bars from different sources are stamped at different hours — one at the
// session open, another at midnight — so they are aligned on the calendar day
// rather than on the exact millisecond.
function byDay(candles: Candle[]): Map<number, number> {
  const m = new Map<number, number>();
  candles.forEach((c) => {
    const d = Math.floor(c.t / DAY_MS);
    m.set(d, c.c); // candles arrive oldest-first, so the last bar of the day wins
  });
  return m;
}

// Log returns over the days both series actually share.
function alignedReturns(context: Candle[], partner: Candle[]): { rc: number[]; rp: number[] } {
  const c = byDay(context);
  const p = byDay(partner);
  const days = [...c.keys()].filter((d) => p.has(d)).sort((a, b) => a - b);

  const rc: number[] = [];
  const rp: number[] = [];
  for (let i = 1; i < days.length; i += 1) {
    const prevC = c.get(days[i - 1])!;
    const prevP = p.get(days[i - 1])!;
    const nowC = c.get(days[i])!;
    const nowP = p.get(days[i])!;
    if (prevC <= 0 || prevP <= 0 || nowC <= 0 || nowP <= 0) continue;
    rc.push(Math.log(nowC / prevC));
    rp.push(Math.log(nowP / prevP));
  }
  return { rc, rp };
}

function pearson(x: number[], y: number[]): number | null {
  const n = Math.min(x.length, y.length);
  if (n < 10) return null;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += x[i];
    sy += y[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = x[i] - mx;
    const b = y[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx === 0 || dy === 0) return null;
  return num / Math.sqrt(dx * dy);
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function measureCorrelation(
  partner: string,
  contextCandles: Candle[],
  partnerCandles: Candle[],
  longWindow = 120,
  shortWindow = 30,
): CorrelationRead {
  const empty: CorrelationRead = {
    partner,
    bars: 0,
    value: null,
    strength: 0,
    direction: "none",
    recent: null,
    change: null,
    regime: "unknown",
    relativeStrength: null,
    divergence: false,
    note: "Not enough overlapping history to measure a relationship",
  };

  if (contextCandles.length < 20 || partnerCandles.length < 20) return empty;

  const { rc, rp } = alignedReturns(contextCandles, partnerCandles);
  const n = rc.length;
  if (n < 20) return { ...empty, bars: n };

  const value = pearson(rc.slice(-longWindow), rp.slice(-longWindow));
  const recent = n >= shortWindow ? pearson(rc.slice(-shortWindow), rp.slice(-shortWindow)) : null;

  const strength = value == null ? 0 : Math.abs(value);
  const direction: CorrelationRead["direction"] =
    value == null || strength < 0.2 ? "none" : value > 0 ? "same" : "inverse";

  const change = value != null && recent != null ? recent - value : null;
  let regime: CorrelationRead["regime"] = "unknown";
  if (value != null) {
    if (change == null) regime = "stable";
    else if (value * (recent as number) < 0) regime = "flipped";
    else if (Math.abs(change) < 0.2) regime = "stable";
    else regime = Math.abs(recent as number) > Math.abs(value) ? "strengthening" : "weakening";
  }

  // Cumulative return over the shared window, so the two can be compared
  // directly rather than only through their correlation.
  const span = Math.min(longWindow, n);
  const cumC = rc.slice(-span).reduce((a, r) => a + r, 0) * 100;
  const cumP = rp.slice(-span).reduce((a, r) => a + r, 0) * 100;
  const relativeStrength = round2(cumP - cumC);

  // Normally coupled, moving apart right now: the partner's recent direction is
  // the opposite of what the measured relationship says it should be.
  const recentC = rc.slice(-Math.min(5, n)).reduce((a, r) => a + r, 0);
  const recentP = rp.slice(-Math.min(5, n)).reduce((a, r) => a + r, 0);
  const expected = value == null ? 0 : Math.sign(recentC) * Math.sign(value);
  const divergence = strength >= 0.35 && recentC !== 0 && recentP !== 0 && Math.sign(recentP) !== expected;

  const note =
    value == null
      ? "Not enough overlapping history to measure a relationship"
      : `${direction === "inverse" ? "Inverse" : direction === "same" ? "Positive" : "Weak"} relationship (r ${value.toFixed(2)} over ${span} days${recent != null ? `, ${(recent as number).toFixed(2)} recently` : ""}) — ${regime}${divergence ? ", currently diverging" : ""}`;

  return {
    partner,
    bars: n,
    value: value == null ? null : round2(value),
    strength: round2(strength),
    direction,
    recent: recent == null ? null : round2(recent),
    change: change == null ? null : round2(change),
    regime,
    relativeStrength,
    divergence,
    note,
  };
}