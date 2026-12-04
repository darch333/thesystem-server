// Cross-market context.
//
// Reads the environment instruments — the dollar, the two yields, crude and
// volatility — and works out what each one says about each tradeable instrument.
//
// Two rules govern everything here:
//   · the relationship is measured from stored price history, never assumed
//   · context is supporting evidence. It can tilt a score. It can never create a
//     signal on its own, and it never overrides the instrument's own structure.

import type { Candle, SeriesQuality } from "../market/types.ts";
import { contextInstrument } from "../market/context.ts";
import { atr, closes, lastVal, momentum, percentileRank, rsi } from "./indicators.ts";
import { buildMoveProfile, readMove } from "./behaviour.ts";
import { findSwings, detectStructure } from "./structure.ts";
import { classifyRegime } from "./regime.ts";
import type { CorrelationRead } from "./correlation.ts";

export interface ContextFactor {
  id: string;
  label: string;
  side: "bullish" | "bearish";
  weight: number;
  source: "context";
  detail: string;
}

export interface ContextRead {
  symbol: string;
  name: string;
  klass: string;
  asset_type: string;
  note: string | null;
  provider: string;
  provider_symbol: string | null;
  provider_label: string;
  data_status: string;
  delayed: boolean;
  digits: number;
  price: number;
  change_pct: number | null;
  direction: "rising" | "falling" | "ranging";
  trend: string;
  momentum: number | null;
  rsi: number | null;
  volatility: string;
  regime: string;
  regime_label: string;
  structure_shift: boolean;
  shift_note: string;
  timeframes: { tf: string; bias: string; bars: number; note: string }[];
  correlations: CorrelationRead[];
  bars: number;
  last_time: string | null;
  last_bar_ms: number;
  age_minutes: number;
  quality_status: string;
  quality_score: number;
}

const MIN_BARS = 30;

// A relationship weaker than this is not worth acting on, so it is measured and
// reported but never becomes a factor.
const MIN_STRENGTH = 0.35;
const MAX_WEIGHT = 4;

const round = (n: number | null, dp = 2): number | null => (n == null ? null : Math.round(n * 10 ** dp) / 10 ** dp);

export function readContext(args: {
  symbol: string;
  frames: { tf: string; candles: Candle[]; quality: SeriesQuality }[];
  providerId: string;
  providerLabel: string;
  providerSymbol: string | null;
  delayed: boolean;
  now: number;
  correlations: CorrelationRead[];
}): ContextRead | null {
  const { symbol, frames, providerId, providerLabel, providerSymbol, delayed, now, correlations } = args;
  const meta = contextInstrument(symbol);
  if (!meta) return null;

  const usable = frames.filter((f) => f.candles.length >= MIN_BARS);
  if (!usable.length) return null;

  // The daily series carries the context; the intraday one only sharpens timing.
  const daily = usable.find((f) => f.tf === "D1") || usable[usable.length - 1];
  const candles = daily.candles;

  const atrSeries = atr(candles);
  const atrValue = lastVal(atrSeries) || 0;
  // Context instruments get exactly the same instrument-relative treatment as
  // the tradeable board: their own behaviour profile, never a shared constant.
  const profile = buildMoveProfile(candles);
  const move = readMove(candles, profile, symbol);
  const structure = detectStructure(candles, findSwings(candles, 2), atrValue || 1e-6, 2, profile, move);
  const c = closes(candles);
  const regime = classifyRegime(candles, structure, move);

  const price = candles[candles.length - 1].c;
  const previous = candles.length > 1 ? candles[candles.length - 2].c : 0;
  const changePct = previous ? ((price - previous) / previous) * 100 : null;

  const direction: ContextRead["direction"] =
    structure.bias === "bullish" ? "rising" : structure.bias === "bearish" ? "falling" : "ranging";

  const trend =
    structure.bias === "range"
      ? "No clear daily trend"
      : `${structure.bias === "bullish" ? "Up" : "Down"}${structure.sequence ? ` — ${structure.sequence}` : ""}`;

  const atrPct = percentileRank(atrSeries, 200);
  const volatility = atrPct == null ? "Unknown" : atrPct > 0.8 ? "High" : atrPct < 0.2 ? "Low" : "Normal";

  const lastEvent = structure.events[structure.events.length - 1];
  const barsSinceEvent = lastEvent ? candles.length - 1 - lastEvent.index : Infinity;
  const recentEvent = barsSinceEvent <= 15 ? lastEvent : null;
  const structureShift = Boolean(recentEvent && recentEvent.type === "CHOCH");
  const shiftNote = recentEvent
    ? `${recentEvent.type} ${recentEvent.direction} on ${daily.tf}, ${barsSinceEvent} bar${barsSinceEvent === 1 ? "" : "s"} ago`
    : "No recent structural change";

  const lastBar = candles[candles.length - 1].t;

  const timeframes = [...usable]
    .sort((a, b) => a.tf.localeCompare(b.tf))
    .map((f) => {
      const a = lastVal(atr(f.candles)) || 1e-6;
      const p = buildMoveProfile(f.candles);
      const s = detectStructure(f.candles, findSwings(f.candles, 2), a, 2, p, readMove(f.candles, p, symbol));
      return { tf: f.tf, bias: s.bias, bars: f.candles.length, note: s.sequence || "No sequence" };
    });

  return {
    symbol,
    name: meta.name,
    klass: meta.klass,
    asset_type: meta.assetType,
    note: meta.note || null,
    provider: providerId,
    provider_symbol: providerSymbol,
    provider_label: providerLabel,
    data_status: delayed ? "delayed" : "live",
    delayed,
    digits: meta.digits,
    price: Number(price.toFixed(meta.digits)),
    change_pct: round(changePct),
    direction,
    trend,
    momentum: round(lastVal(momentum(c, 10)), 4),
    rsi: round(lastVal(rsi(c, 14)), 1),
    volatility,
    regime: regime.regime,
    regime_label: regime.label,
    structure_shift: structureShift,
    shift_note: shiftNote,
    timeframes,
    correlations,
    bars: candles.length,
    last_time: new Date(lastBar).toISOString(),
    last_bar_ms: lastBar,
    age_minutes: Math.max(0, Math.round((now - lastBar) / 60000)),
    quality_status: daily.quality.status,
    quality_score: daily.quality.score,
  };
}

// The instrument's own directional lean, read on its daily series. Used only to
// describe whether the context agrees with the instrument — the side a context
// factor takes never depends on it.
export function dailyBias(candles: Candle[]): "bullish" | "bearish" | "range" {
  if (candles.length < MIN_BARS) return "range";
  const a = lastVal(atr(candles)) || 1e-6;
  const profile = buildMoveProfile(candles);
  return detectStructure(candles, findSwings(candles, 2), a, 2, profile, readMove(candles, profile)).bias;
}

// What the cross-market picture says about one tradeable instrument.
//
// The direction the relationship implies is read from the measured correlation,
// not assumed: if gold has in fact been moving with the dollar rather than
// against it, the engine follows the data and says so.
export function contextFactorsFor(
  symbol: string,
  bias: "bullish" | "bearish" | "range",
  reads: ContextRead[],
): { factors: ContextFactor[]; correlations: any[] } {
  const factors: ContextFactor[] = [];
  const correlations: any[] = [];

  reads.forEach((read) => {
    const rel = read.correlations.find((r) => r.partner === symbol);
    if (!rel) return;

    correlations.push({
      context: read.symbol,
      name: read.name,
      klass: read.klass,
      value: rel.value,
      recent: rel.recent,
      change: rel.change,
      direction: rel.direction,
      regime: rel.regime,
      bars: rel.bars,
      relative_strength: rel.relativeStrength,
      divergence: rel.divergence,
      note: rel.note,
    });

    if (rel.value == null || rel.strength < MIN_STRENGTH) return;
    if (read.direction === "ranging") return;

    const rising = read.direction === "rising";
    const positive = rel.value > 0;
    const side: "bullish" | "bearish" = rising === positive ? "bullish" : "bearish";
    const weight = Math.max(2, Math.min(MAX_WEIGHT, Math.round(2 + rel.strength * 2)));
    const agrees = bias !== "range" && bias === side;

    factors.push({
      id: `ctx-${read.symbol.toLowerCase()}`,
      label: `${read.name} ${rising ? "rising" : "falling"}`,
      side,
      weight,
      source: "context",
      detail: `${rel.direction === "inverse" ? "Inverse" : "Positive"} relationship (r ${rel.value.toFixed(2)}, ${rel.regime}) — ${agrees ? "agrees with" : "against"} this instrument's own structure`,
    });
  });

  return { factors, correlations };
}