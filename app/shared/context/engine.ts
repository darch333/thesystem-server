// The market-context engine.
//
// Plain code, recalculated on every candle close. It answers the questions a
// setup needs before it can be judged: what is the trend on the two higher
// timeframes, where are the levels that matter, how volatile is this instrument
// right now, which session is open, and is high-impact news about to land.
//
// Every value is derived from stored candles. Nothing is fetched here and
// nothing is guessed.

import type { Candle } from "../market/types.ts";
import { sessionOf, sessionLabel } from "../analysis/sessions.ts";
import { ema, rsi, atr } from "../analysis/indicators.ts";
import type { NewsRisk } from "../market/calendar.ts";

export type TrendState = "up" | "down" | "range";
export type VolatilityRegime = "quiet" | "normal" | "expanded";

export interface TrendRead {
  timeframe: string;
  state: TrendState;
  ema50: number | null;
  ema200: number | null;
  slope_atr: number | null;
  structure: "higher_highs" | "lower_lows" | "mixed";
  swing_high: number | null;
  swing_low: number | null;
  note: string;
}

export interface KeyLevel {
  source: string;
  kind: "high" | "low";
  price: number;
  time: number;
  timeframe: string;
}

export interface VolatilityRead {
  atr: number | null;
  atr_average_20d: number | null;
  ratio: number | null;
  regime: VolatilityRegime;
}

export interface MarketContext {
  symbol: string;
  price: number;
  entry_timeframe: string;
  trend_timeframe: string;
  bias_timeframe: string;
  bias: TrendRead;
  trend: TrendRead;
  levels: {
    prev_day_high: number | null;
    prev_day_low: number | null;
    prev_week_high: number | null;
    prev_week_low: number | null;
    session_high: number | null;
    session_low: number | null;
    swings: KeyLevel[];
  };
  volatility: VolatilityRead;
  session: { name: string; label: string };
  news: NewsRisk;
  entry: { ema20: number | null; rsi: number | null; atr: number | null };
  at: string;
}

export interface Swing {
  index: number;
  kind: "high" | "low";
  price: number;
  time: number;
}

export interface PreparedFrame {
  tf: string;
  candles: Candle[];
  ema20: (number | null)[];
  ema50: (number | null)[];
  ema200: (number | null)[];
  rsi: (number | null)[];
  atr: (number | null)[];
  swings: Swing[];
  prevWeek: { high: number | null; low: number | null }[];
}

// Fractal pivots: a swing high is a bar whose high is above the two bars either
// side of it. Two is enough to be a real turn and few enough to find them
// everywhere they matter.
function findSwings(candles: Candle[], wing = 2): Swing[] {
  const out: Swing[] = [];
  for (let i = wing; i < candles.length - wing; i += 1) {
    let isHigh = true;
    let isLow = true;
    for (let k = i - wing; k <= i + wing; k += 1) {
      if (k === i) continue;
      if (candles[k].h >= candles[i].h) isHigh = false;
      if (candles[k].l <= candles[i].l) isLow = false;
    }
    if (isHigh) out.push({ index: i, kind: "high", price: candles[i].h, time: candles[i].t });
    if (isLow) out.push({ index: i, kind: "low", price: candles[i].l, time: candles[i].t });
  }
  return out;
}

const weekStart = (t: number): number => {
  const d = new Date(t);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
};

// The previous completed week's high and low, aligned to each daily bar.
function previousWeeks(candles: Candle[]): { high: number | null; low: number | null }[] {
  const order: number[] = [];
  const buckets = new Map<number, Candle[]>();
  const indexWeek: number[] = [];
  candles.forEach((c, i) => {
    const w = weekStart(c.t);
    if (!buckets.has(w)) {
      buckets.set(w, []);
      order.push(w);
    }
    buckets.get(w)!.push(c);
    indexWeek[i] = w;
  });
  const stats = new Map<number, { high: number; low: number }>();
  order.forEach((w) => {
    const group = buckets.get(w)!;
    stats.set(w, {
      high: Math.max(...group.map((c) => c.h)),
      low: Math.min(...group.map((c) => c.l)),
    });
  });
  return candles.map((_, i) => {
    const pos = order.indexOf(indexWeek[i]);
    const prev = pos > 0 ? stats.get(order[pos - 1]) : null;
    return { high: prev ? prev.high : null, low: prev ? prev.low : null };
  });
}

// Everything a frame needs computed once, so the same numbers can be read at
// any bar index — which is what lets the backtester replay the exact live logic
// without recomputing an indicator per bar.
export function prepareFrame(tf: string, candles: Candle[]): PreparedFrame {
  const closes = candles.map((c) => c.c);
  const levels = tf === "D1";
  return {
    tf,
    candles,
    ema20: ema(closes, 20),
    ema50: ema(closes, 50),
    ema200: ema(closes, 200),
    rsi: rsi(closes, 14),
    atr: atr(candles, 14),
    swings: findSwings(candles),
    prevWeek: levels ? previousWeeks(candles) : [],
  };
}

export interface PreparedContext {
  entry: PreparedFrame;
  trend: PreparedFrame;
  bias: PreparedFrame;
  levels: PreparedFrame;
}

export function prepareContext(frames: Record<string, Candle[]>): PreparedContext | null {
  const entry = frames.M15;
  const trend = frames.H1;
  const bias = frames.H4;
  const levels = frames.D1;
  if (!entry?.length || !trend?.length || !bias?.length || !levels?.length) return null;
  return {
    entry: prepareFrame("M15", entry),
    trend: prepareFrame("H1", trend),
    bias: prepareFrame("H4", bias),
    levels: prepareFrame("D1", levels),
  };
}

// The last bar at or before an instant — how a higher timeframe is read at the
// moment a lower-timeframe bar closed.
export function indexAtOrBefore(candles: Candle[], t: number): number {
  let lo = 0;
  let hi = candles.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].t <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

function trendRead(frame: PreparedFrame, idx: number, label: string): TrendRead {
  const empty: TrendRead = {
    timeframe: frame.tf,
    state: "range",
    ema50: null,
    ema200: null,
    slope_atr: null,
    structure: "mixed",
    swing_high: null,
    swing_low: null,
    note: `${label} has too little history to read`,
  };
  if (idx < 0 || frame.candles.length < 60) return empty;

  const e50 = frame.ema50[idx];
  const e200 = frame.ema200[idx];
  const atrNow = frame.atr[idx];
  const refIdx = Math.max(0, idx - 5);
  const ref = frame.ema50[refIdx];
  const slope = e50 != null && ref != null ? e50 - ref : null;
  const slopeAtr = slope != null && atrNow ? Number((slope / atrNow).toFixed(2)) : null;

  const highs = frame.swings.filter((s) => s.kind === "high" && s.index <= idx).slice(-2);
  const lows = frame.swings.filter((s) => s.kind === "low" && s.index <= idx).slice(-2);
  const hh = highs.length === 2 ? highs[1].price > highs[0].price : null;
  const ll = lows.length === 2 ? lows[1].price < lows[0].price : null;

  let state: TrendState = "range";
  if (e50 != null && e200 != null && slope != null) {
    const upStructure = hh === null ? true : hh;
    const downStructure = ll === null ? true : ll;
    if (e50 > e200 && slope > 0 && upStructure) state = "up";
    else if (e50 < e200 && slope < 0 && downStructure) state = "down";
  }

  const structure = hh && !ll ? "higher_highs" : ll && !hh ? "lower_lows" : "mixed";
  const note =
    state === "range"
      ? `${label} is ranging — averages and structure disagree`
      : `${label} is trending ${state} — EMA 50 ${state === "up" ? "above" : "below"} EMA 200, rising/falling ${slopeAtr ?? 0} ATR over 5 bars`;

  return {
    timeframe: frame.tf,
    state,
    ema50: e50 ?? null,
    ema200: e200 ?? null,
    slope_atr: slopeAtr,
    structure,
    swing_high: highs.length ? highs[highs.length - 1].price : null,
    swing_low: lows.length ? lows[lows.length - 1].price : null,
    note,
  };
}

// The context at one bar of the entry timeframe. The live scanner calls it with
// the last index; the backtester calls it at every bar it replays.
export function buildContextAt(
  prepared: PreparedContext,
  symbol: string,
  index: number,
  news: NewsRisk,
): MarketContext | null {
  const { entry, trend, bias, levels } = prepared;
  if (index < 0 || index >= entry.candles.length) return null;

  const bar = entry.candles[index];
  const trendIdx = indexAtOrBefore(trend.candles, bar.t);
  const biasIdx = indexAtOrBefore(bias.candles, bar.t);
  const levelsIdx = indexAtOrBefore(levels.candles, bar.t);

  const biasRead = trendRead(bias, biasIdx, "The 4-hour");
  const trendFilterRead = trendRead(trend, trendIdx, "The 1-hour");

  // Previous day and week extremes — the levels price is most likely to be
  // reaching for.
  const prevDay = levelsIdx > 0 ? levels.candles[levelsIdx - 1] : null;
  const prevWeek = levelsIdx >= 0 ? levels.prevWeek[levelsIdx] : null;

  // The session running right now, and its extremes so far.
  const session = sessionOf(bar.t);
  let sessionHigh: number | null = null;
  let sessionLow: number | null = null;
  if (session !== "closed") {
    for (let i = index; i >= 0; i -= 1) {
      const c = entry.candles[i];
      if (sessionOf(c.t) !== session) break;
      sessionHigh = sessionHigh == null ? c.h : Math.max(sessionHigh, c.h);
      sessionLow = sessionLow == null ? c.l : Math.min(sessionLow, c.l);
    }
  }

  // The latest three swings on each higher timeframe.
  const swings: KeyLevel[] = [];
  (["H1", "H4"] as const).forEach((tf) => {
    const frame = tf === "H1" ? trend : bias;
    const idx = tf === "H1" ? trendIdx : biasIdx;
    if (idx < 0) return;
    const highs = frame.swings.filter((s) => s.kind === "high" && s.index <= idx).slice(-3);
    const lows = frame.swings.filter((s) => s.kind === "low" && s.index <= idx).slice(-3);
    [...highs, ...lows].forEach((s) =>
      swings.push({
        source: `${tf} swing ${s.kind}`,
        kind: s.kind,
        price: s.price,
        time: s.time,
        timeframe: tf,
      }),
    );
  });
  // The three most recent swings on each side, kept separately: taking the six
  // most recent swings of any kind can leave every level on one side of price,
  // which would leave a long with nothing to target.
  const recentHighs = swings.filter((s) => s.kind === "high").sort((a, b) => b.time - a.time).slice(0, 3);
  const recentLows = swings.filter((s) => s.kind === "low").sort((a, b) => b.time - a.time).slice(0, 3);
  swings.length = 0;
  swings.push(...recentHighs, ...recentLows);

  // Volatility: today's ATR against its own twenty-day average. Measured on the
  // daily frame, which is what "20-day" means.
  const atrNow = levelsIdx >= 0 ? levels.atr[levelsIdx] : null;
  const window = levels.atr.slice(Math.max(0, levelsIdx - 19), levelsIdx + 1).filter((v): v is number => v != null);
  const atrAvg = window.length >= 5 ? window.reduce((a, b) => a + b, 0) / window.length : null;
  const ratio = atrNow != null && atrAvg ? Number((atrNow / atrAvg).toFixed(2)) : null;
  const regime: VolatilityRegime = ratio == null ? "normal" : ratio < 0.7 ? "quiet" : ratio > 1.3 ? "expanded" : "normal";

  return {
    symbol,
    price: bar.c,
    entry_timeframe: entry.tf,
    trend_timeframe: trend.tf,
    bias_timeframe: bias.tf,
    bias: biasRead,
    trend: trendFilterRead,
    levels: {
      prev_day_high: prevDay ? prevDay.h : null,
      prev_day_low: prevDay ? prevDay.l : null,
      prev_week_high: prevWeek?.high ?? null,
      prev_week_low: prevWeek?.low ?? null,
      session_high: sessionHigh,
      session_low: sessionLow,
      swings,
    },
    volatility: { atr: atrNow, atr_average_20d: atrAvg, ratio, regime },
    session: { name: session, label: sessionLabel(session) },
    news,
    entry: {
      ema20: entry.ema20[index] ?? null,
      rsi: entry.rsi[index] ?? null,
      atr: entry.atr[index] ?? null,
    },
    at: new Date(bar.t).toISOString(),
  };
}

// The context as of the most recent closed bar.
export function buildContext(
  prepared: PreparedContext,
  symbol: string,
  news: NewsRisk,
): MarketContext | null {
  return buildContextAt(prepared, symbol, prepared.entry.candles.length - 1, news);
}

// Every level a target could legitimately be placed at, nearest first from a
// given price in a given direction.
export function levelsAhead(ctx: MarketContext, direction: "buy" | "sell"): number[] {
  const raw = [
    ctx.levels.prev_day_high,
    ctx.levels.prev_day_low,
    ctx.levels.prev_week_high,
    ctx.levels.prev_week_low,
    ctx.levels.session_high,
    ctx.levels.session_low,
    ...ctx.levels.swings.map((s) => s.price),
  ].filter((v): v is number => v != null && Number.isFinite(v));

  const unique = [...new Set(raw.map((v) => Number(v.toFixed(6))))];
  return unique
    .filter((p) => (direction === "buy" ? p > ctx.price : p < ctx.price))
    .sort((a, b) => (direction === "buy" ? a - b : b - a));
}