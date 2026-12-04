// Instrument behaviour profile.
//
// The old engine asked "is this bar big?" against a fixed multiple of the
// average range. That single number is why the read-out was biased toward
// extremes: 1.8× is a routine bar on gold and a genuine outlier on EURUSD, so
// the same threshold meant "nothing to see" on one instrument and "something
// happened" on another.
//
// Nothing in this module works that way. Every threshold here is the
// instrument's own, measured from the candles the system already stores: the
// distribution of its bar ranges, of its multi-bar legs, and of the high-to-low
// span it normally covers in twenty bars. A move is then described by where it
// sits against those quantiles — never against a constant.
//
// Move size is a description, not a mark out of ten. Nothing here is added to
// setup quality, and nothing here can create a signal; it is reported alongside
// the setup so a trader can see whether the market is behaving normally.

import type { Candle } from "../market/types.ts";
import { isRealBar } from "../market/quality.ts";

export type MoveBand = "quiet" | "normal" | "elevated" | "extreme";

export interface MoveProfile {
  bars: number;
  legBars: number;
  spanBars: number;

  // Bar range — a single candle, high to low.
  barP25: number;
  barP50: number;
  barP75: number;
  barP90: number;
  barP95: number;

  // Leg displacement — how far price travels over `legBars` bars. This is the
  // move a trader actually reads off a chart, as opposed to one candle.
  legP25: number;
  legP50: number;
  legP75: number;
  legP90: number;
  legP95: number;

  // The high-to-low span of a `spanBars` window.
  spanP50: number;

  // Normalised, so instruments can be compared with each other at all.
  typicalRangePct: number;
  typicalLegPct: number;

  // p95 / p50 of the bar range: how much wider this instrument's busiest bars
  // are than its typical one. Reported as a number and deliberately not turned
  // into a label. Over a window as short as a day the ratio mostly reflects how
  // much of the sample happened to be quiet, so calling an instrument "steady"
  // or "bursty" from it would be a judgement the data does not support.
  tailRatio: number;
}

export interface MoveRead {
  band: MoveBand;
  // The bar itself.
  barRange: number;
  barRatio: number; // against this instrument's median bar
  barBand: MoveBand;
  // The leg — the multi-bar move.
  legMove: number;
  legRatio: number;
  legBand: MoveBand;
  // Both as a percentage of price, so gold and EURUSD can be read side by side.
  barRangePct: number;
  legMovePct: number;
  direction: "bullish" | "bearish" | "flat";
  // This instrument's own line for a notable bar, in price terms. Everything at
  // or above it is expansion *here*.
  extremeAt: number;
  // Plain-language description. Deliberately not a quality score.
  label: string;
  detail: string;
  // The instrument's own baseline, restated so the yardstick travels with the
  // reading rather than being assumed by whoever is looking at it.
  typicalBarPct: number;
  typicalLegPct: number;
  legBars: number;
  tailRatio: number;
}

const MIN_BARS = 80;

// Linear-interpolated quantile of an already-sorted array.
function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

export function buildMoveProfile(candles: Candle[], legBars = 5, spanBars = 20): MoveProfile | null {
  // Built from real bars only. A zero-range bar says nothing about how an
  // instrument behaves, and including them would make every instrument look
  // spikier than it is purely as a function of how many syncs ran.
  const clean = candles.filter(isRealBar);
  if (clean.length < MIN_BARS) return null;

  const rangeSorted = clean.map((c) => c.h - c.l).sort((a, b) => a - b);

  const legs: number[] = [];
  for (let i = legBars; i < clean.length; i += 1) legs.push(Math.abs(clean[i].c - clean[i - legBars].c));
  const legSorted = legs.sort((a, b) => a - b);

  // The high-to-low span of each rolling window. This is what tells the engine
  // whether the recent range is genuinely narrow for this instrument.
  const spans: number[] = [];
  for (let i = spanBars - 1; i < clean.length; i += 1) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - spanBars + 1; j <= i; j += 1) {
      if (clean[j].h > hi) hi = clean[j].h;
      if (clean[j].l < lo) lo = clean[j].l;
    }
    spans.push(hi - lo);
  }
  const spanSorted = spans.sort((a, b) => a - b);

  const price = clean[clean.length - 1].c || 1;
  const barP50 = quantile(rangeSorted, 0.5);
  const barP95 = quantile(rangeSorted, 0.95);
  const legP50 = quantile(legSorted, 0.5);

  return {
    bars: clean.length,
    legBars,
    spanBars,
    barP25: quantile(rangeSorted, 0.25),
    barP50,
    barP75: quantile(rangeSorted, 0.75),
    barP90: quantile(rangeSorted, 0.9),
    barP95,
    legP25: quantile(legSorted, 0.25),
    legP50,
    legP75: quantile(legSorted, 0.75),
    legP90: quantile(legSorted, 0.9),
    legP95: quantile(legSorted, 0.95),
    spanP50: quantile(spanSorted, 0.5),
    typicalRangePct: (barP50 / price) * 100,
    typicalLegPct: (legP50 / price) * 100,
    tailRatio: barP50 > 0 ? barP95 / barP50 : 0,
  };
}

const BAND_ORDER: MoveBand[] = ["quiet", "normal", "elevated", "extreme"];

const louder = (a: MoveBand, b: MoveBand): MoveBand => (BAND_ORDER.indexOf(a) >= BAND_ORDER.indexOf(b) ? a : b);

// The bands compare a value against this instrument's own quantile *values*,
// not against a rank.
//
// Ranks are unusable here. FX ranges sit on a discrete quote grid, so on EURUSD
// four bars in ten share the exact same range: a bar sitting precisely on its own
// median ranks in the bottom tenth purely because of how the ties fall. The
// quantile values do not move around like that. The small tolerance absorbs the
// grid itself, so a bar on its own median is never misread as an outlier.
const TOLERANCE = 0.95;

function bandFor(value: number, p25: number, p75: number, p95: number): MoveBand {
  if (p95 > 0 && value >= p95 * TOLERANCE) return "extreme";
  if (p75 > 0 && value >= p75 * TOLERANCE) return "elevated";
  if (p25 > 0 && value >= p25 * TOLERANCE) return "normal";
  return "quiet";
}

const BAND_LABEL: Record<MoveBand, string> = {
  quiet: "Quiet",
  normal: "Normal",
  elevated: "Elevated",
  extreme: "Extreme",
};

export function readMove(candles: Candle[], profile: MoveProfile | null, symbol = ""): MoveRead | null {
  // The current move is read off the last real bar. Reading the raw last entry
  // would mean that whenever a sync has just stamped its flat, still-forming bar
  // the engine would report a zero-range move on a market that is moving.
  const clean = candles.filter(isRealBar);
  if (!profile || clean.length < profile.legBars + 1) return null;

  const last = clean[clean.length - 1];
  const ref = clean[clean.length - 1 - profile.legBars];
  const price = last.c || 1;

  const barRange = last.h - last.l;
  const legMove = Math.abs(last.c - ref.c);

  const barBand = bandFor(barRange, profile.barP25, profile.barP75, profile.barP95);
  const legBand = bandFor(legMove, profile.legP25, profile.legP75, profile.legP95);
  // The louder of the two governs the headline: a single huge bar inside an
  // otherwise quiet leg is still a notable bar, and a slow grind that has
  // travelled far is still a big move.
  const band = louder(barBand, legBand);

  const barRatio = profile.barP50 > 0 ? barRange / profile.barP50 : 0;
  const legRatio = profile.legP50 > 0 ? legMove / profile.legP50 : 0;

  const direction: MoveRead["direction"] =
    legMove < profile.barP50 * 0.1 ? "flat" : last.c > ref.c ? "bullish" : "bearish";

  const where = symbol ? `${symbol}'s` : "this instrument's";
  const moveWord = direction === "flat" ? "Flat" : direction === "bullish" ? "Up" : "Down";
  const legWord = profile.legBars === 1 ? "bar" : `${profile.legBars}-bar`;

  return {
    band,
    barRange,
    barRatio: Math.round(barRatio * 100) / 100,
    barBand,
    legMove,
    legRatio: Math.round(legRatio * 100) / 100,
    legBand,
    barRangePct: Math.round((barRange / price) * 1000) / 10,
    legMovePct: Math.round((legMove / price) * 1000) / 10,
    direction,
    extremeAt: Math.round(profile.barP95 * 1e6) / 1e6,
    label: `${BAND_LABEL[band]} move — ${moveWord} ${legRatio.toFixed(1)}× ${where} typical ${legWord} travel`,
    detail:
      `${moveWord} ${legRatio.toFixed(1)}× the typical ${legWord} travel on this instrument, and the last bar is ` +
      `${barRatio.toFixed(1)}× its median range. Normal here is ${profile.typicalLegPct.toFixed(2)}% per ` +
      `${profile.legBars} bars and ${profile.typicalRangePct.toFixed(2)}% per bar; a bar becomes extreme for this ` +
      `instrument at ${profile.barP95.toFixed(6)} (${((profile.barP95 / price) * 100).toFixed(2)}% of price).`,
    typicalBarPct: Math.round(profile.typicalRangePct * 1000) / 1000,
    typicalLegPct: Math.round(profile.typicalLegPct * 1000) / 1000,
    legBars: profile.legBars,
    tailRatio: Math.round(profile.tailRatio * 100) / 100,
  };
}

// Expansion is a bar past this instrument's own extreme line — the boundary
// between "moving" and "notable", drawn per instrument rather than shared.
export const isExpansion = (move: MoveRead | null): boolean => Boolean(move && move.barBand === "extreme");

// A recent range is compressed when it spans less than this instrument normally
// spans over the same window.
export const isCompressed = (profile: MoveProfile | null, windowRange: number): boolean =>
  Boolean(profile && profile.spanP50 > 0 && windowRange > 0 && windowRange < profile.spanP50 * 0.7);