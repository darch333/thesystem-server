// The orchestrator.
//
// One call takes the stored candles for an instrument and returns the system's
// whole read of it: indicators, structure, liquidity, gaps, sessions, regime,
// confluence, the signal verdict and the events worth knowing about.
//
// The pipeline is exactly the one in the spec —
//   data → structure → liquidity → gaps → sessions → volatility → regime →
//   multi-timeframe confluence → signal → events
// — and it is deterministic. There is no learning here and nothing claims to be.

import type { Candle, SeriesQuality } from "../market/types.ts";
import { instrument } from "../market/symbols.ts";
import { tfRank, framesAbove } from "../market/timeframes.ts";
import { findSwings, detectStructure, labelSwings } from "./structure.ts";
import type { StructureRead } from "./structure.ts";
import { detectLiquidity, liquidityTargets } from "./liquidity.ts";
import type { LiquidityLevel } from "./liquidity.ts";
import { detectFVGs, freshFVGs } from "./fvg.ts";
import type { FVG } from "./fvg.ts";
import { sessionOf, sessionLabel, sessionLevels, sessionRanges, sessionProfile } from "./sessions.ts";
import type { SessionName } from "./sessions.ts";
import { classifyRegime } from "./regime.ts";
import { buildConfluence } from "./confluence.ts";
import type { FrameRead, ConfluenceFactor } from "./confluence.ts";
import type { ContextFactor } from "./context.ts";
import { detectChartPatterns } from "./patterns.ts";
import type { ChartPattern } from "./patterns.ts";
import { buildSignal } from "./signal.ts";
import { averageRange, atr, closes, ema, lastVal, macd, momentum, percentileRank, rsi } from "./indicators.ts";
import { buildMoveProfile, readMove } from "./behaviour.ts";
import { staleAfter } from "../market/quality.ts";
import { STALE_PERIODS } from "../scanner/config.ts";

export interface FrameInput {
  tf: string;
  candles: Candle[];
  quality: SeriesQuality;
}

export interface MarketEvent {
  type: string;
  direction: "bullish" | "bearish";
  price: number;
  time: number;
  strength: number;
  evidence: string;
}

const MIN_BARS = 60;
const ENTRY_MIN_BARS = 120;

export function analyseInstrument(args: {
  symbol: string;
  frames: FrameInput[];
  providerId: string;
  providerLabel: string;
  providerSymbol?: string | null;
  assetType?: string | null;
  delayed: boolean;
  now: number;
  // What the cross-market layer measured about this instrument. Optional: the
  // engine reads perfectly well without it, it just has less to say.
  context?: { factors: ContextFactor[]; correlations: any[] };
}) {
  const { symbol, frames, providerId, providerLabel, providerSymbol, assetType, delayed, now, context } = args;
  const meta = instrument(symbol);
  const digits = meta.digits;

  // Highest timeframe first — context before entry.
  const ordered = [...frames].sort((a, b) => tfRank(b.tf) - tfRank(a.tf)).filter((f) => f.candles.length >= MIN_BARS);
  if (!ordered.length) return null;

  const reads: FrameRead[] = ordered.map((f) => {
    const atrSeries = atr(f.candles);
    const atrValue = lastVal(atrSeries) || averageRange(f.candles);
    // This frame's own behaviour profile. Every move on this frame is measured
    // against it, so a "big" bar on gold and a "big" bar on EURUSD are each
    // judged by their own instrument's history rather than by one shared number.
    const profile = buildMoveProfile(f.candles);
    const move = readMove(f.candles, profile, symbol);
    const swings = findSwings(f.candles, 2);
    const structure = detectStructure(f.candles, swings, atrValue, 2, profile, move);
    const c = closes(f.candles);
    const fvgs = detectFVGs(f.candles, atrValue, digits);
    const levels = detectLiquidity(f.candles, swings, atrValue, digits, sessionLevels(f.candles));
    return {
      tf: f.tf,
      bias: structure.bias,
      structure,
      move,
      atr: atrValue,
      rsi: lastVal(rsi(c, 14)),
      macdHist: lastVal(macd(c).hist),
      emaFast: lastVal(ema(c, 20)),
      emaSlow: lastVal(ema(c, 50)),
      momentum: lastVal(momentum(c, 10)),
      fvgs,
      levels,
      patterns: detectChartPatterns(f.candles, swings, atrValue) as ChartPattern[],
    };
  });

  const byTf = Object.fromEntries(reads.map((r) => [r.tf, r]));
  const orderedCandles = Object.fromEntries(ordered.map((f) => [f.tf, f.candles]));

  // The entry frame is the lowest one with enough history to trust.
  const entryFrame =
    ordered.filter((f) => f.candles.length >= ENTRY_MIN_BARS).slice(-1)[0] || ordered[ordered.length - 1];
  const entryTf = entryFrame.tf;
  const entryCandles = entryFrame.candles;
  const entry = byTf[entryTf];

  const price = entryCandles[entryCandles.length - 1].c;
  const atrValue = entry.atr || averageRange(entryCandles);
  const barsAnalysed = entryCandles.length;

  // Regime is read on a mid timeframe where one exists — steadier than the
  // entry frame and more current than the daily.
  const regimeFrame = byTf.H1 || byTf.H4 || entry;
  const regime = classifyRegime(orderedCandles[regimeFrame.tf], regimeFrame.structure, regimeFrame.move);

  const session: SessionName = sessionOf(entryCandles[entryCandles.length - 1].t);
  const ranges = sessionRanges(entryCandles, 5);
  const profile = sessionProfile(ranges);

  // Context factors are tagged with a pseudo-timeframe so they carry through the
  // same shape as the price-action evidence, while staying separable from it.
  const contextFactors: ConfluenceFactor[] = (context?.factors || []).map((f) => ({ ...f, tf: "CTX" }));
  const confluence = buildConfluence(reads, regime, session, price, entryTf, digits, contextFactors);

  // The daily and the 4-hour are read for their bias AND their freshness: a
  // direction has to be agreed by both, and a stale series cannot agree to
  // anything.
  const htfRead = (tf: string) => {
    const frame = byTf[tf];
    const candles = orderedCandles[tf];
    if (!frame || !candles || !candles.length) return null;
    return {
      bias: frame.bias as string,
      fresh: !staleAfter(candles[candles.length - 1].t, tf, now, STALE_PERIODS),
    };
  };

  const signal = buildSignal({
    symbol,
    digits,
    price,
    confluence,
    regime,
    session,
    htf: { d1: htfRead("D1"), h4: htfRead("H4") },
    atr: atrValue,
    levels: entry.levels,
    entryStructure: {
      lastSwingHigh: entry.structure.lastSwingHigh,
      lastSwingLow: entry.structure.lastSwingLow,
      rangeHigh: entry.structure.rangeHigh,
      rangeLow: entry.structure.rangeLow,
    },
    quality: entryFrame.quality,
    barsAnalysed,
    move: entry.move,
  });

  // ── Events: the meaningful things that happened, for the scanner to react to.
  const events: MarketEvent[] = [];
  entry.structure.events.slice(-5).forEach((e) => {
    const sweptRecently = entry.levels.some((l) => l.sweptIndex != null && Math.abs(e.index - l.sweptIndex) <= 10);
    const type = e.type === "CHOCH" && sweptRecently ? "MSS" : e.type;
    events.push({
      type,
      direction: e.direction,
      price: e.level,
      time: e.time,
      strength: Number(e.displacement.toFixed(2)),
      evidence: `${type} on ${entryTf}: close ${e.displacement.toFixed(1)}× ATR beyond ${e.level.toFixed(digits)}${type === "MSS" ? ", within 10 bars of a liquidity sweep" : ""}`,
    });
  });

  entry.levels
    .filter((l) => l.swept && l.sweptIndex != null && l.sweptIndex >= entryCandles.length - 30)
    .slice(0, 4)
    .forEach((l) => {
      events.push({
        type: "LIQUIDITY_SWEEP",
        direction: l.kind === "high" ? "bearish" : "bullish",
        price: l.price,
        time: l.sweptTime || 0,
        strength: l.reaction,
        evidence: `${l.source} at ${l.price} swept${l.confirmed ? ", price closed back inside" : ", not yet confirmed"}`,
      });
    });

  freshFVGs(entry.fvgs, atrValue)
    .filter((g) => g.index >= entryCandles.length - 20)
    .slice(0, 4)
    .forEach((g) => {
      events.push({
        type: "FVG_FORMED",
        direction: g.type,
        price: (g.top + g.bottom) / 2,
        time: g.time,
        strength: g.sizeAtr,
        evidence: `${g.type === "bullish" ? "Bullish" : "Bearish"} gap ${g.sizeAtr}× ATR formed on ${entryTf}, ${g.mitigated} mitigation`,
      });
    });

  if (regime.regime === "breakout") {
    events.push({
      type: "BREAKOUT",
      direction: entryCandles[entryCandles.length - 1].c > price ? "bullish" : "bearish",
      price,
      time: entryCandles[entryCandles.length - 1].t,
      strength: 0,
      evidence: `Price closed outside the recent range on a bar that is extreme for this instrument`,
    });
  }
  if (entry.structure.expanding) {
    events.push({
      type: "VOLATILITY_EXPANSION",
      direction: entry.bias === "bearish" ? "bearish" : "bullish",
      price,
      time: entryCandles[entryCandles.length - 1].t,
      strength: entry.move ? entry.move.barRatio : 0,
      evidence: entry.move
        ? `Last bar range is ${entry.move.barRatio}× ${symbol}'s median ${entryTf} bar — past this instrument's own extreme line`
        : `Last bar range is unusually large for ${entryTf}`,
    });
  }

  const atrPct = percentileRank(atr(entryCandles), 200);
  const volatility = atrPct == null ? "Unknown" : atrPct > 0.8 ? "High" : atrPct < 0.2 ? "Low" : "Normal";

  const trend =
    confluence.htfBias === "range"
      ? "No clear higher-timeframe trend"
      : `${confluence.htfBias === "bullish" ? "Bullish" : "Bearish"} on ${framesAbove(entryTf).slice(0, 2).join(" and ") || entryTf}`;

  const { above, below } = liquidityTargets(entry.levels, price, 3);

  return {
    symbol,
    name: meta.name,
    klass: meta.klass,
    digits,
    provider: providerId,
    provider_label: providerLabel,
    provider_symbol: providerSymbol || null,
    asset_type: assetType || null,
    delayed,
    price: Number(price.toFixed(digits)),
    timeframe: entryTf,
    // The exact candle the read stands on. A signal caught here stores this, so
    // the chart can mark it on the bar it was caught on for ever after.
    candle_ms: entryCandles[entryCandles.length - 1].t,
    bars_analysed: barsAnalysed,
    frames_used: ordered.map((f) => `${f.tf}(${f.candles.length})`),

    data_quality: entryFrame.quality.status,
    quality_score: entryFrame.quality.score,
    quality_issues: entryFrame.quality.issues,

    regime: regime.regime,
    regime_label: regime.label,
    regime_confidence: regime.confidence,
    regime_notes: regime.notes,

    trend,
    htf_bias: confluence.htfBias,
    alignment: confluence.alignment,

    atr: Number(atrValue.toFixed(digits)),
    volatility,
    // How the current move compares with this instrument's own normal behaviour.
    // A separate measure from setup quality, and never added to it.
    move: entry.move || null,

    session,
    session_label: sessionLabel(session),

    direction: signal.direction,
    state: signal.state,
    grade: signal.grade,
    score: signal.score,
    confidence: signal.confidence,

    reasons: signal.reasons,
    conflicts: signal.conflicts,
    no_trade_reasons: signal.noTradeReasons,
    invalidation: signal.invalidation,
    invalidation_note: signal.invalidationNote,
    targets: signal.targets,
    rr: signal.rr,
    risk_distance: signal.riskDistance,
    explanation: signal.explanation,

    mtf: confluence.mtf,
    factors: confluence.factors.map((f) => ({ id: f.id, label: f.label, side: f.side, weight: f.weight, tf: f.tf, detail: f.detail })),
    // Supporting cross-market evidence, and the measured relationships behind it.
    context_factors: (context?.factors || []).map((f) => ({ id: f.id, label: f.label, side: f.side, weight: f.weight, detail: f.detail })),
    context: {
      measured: (context?.correlations || []).length,
      correlations: context?.correlations || [],
    },
    structure_sequence: entry.structure.sequence,
    levels: entry.levels.slice(0, 14).map((l) => ({ id: l.id, kind: l.kind, price: l.price, source: l.source, state: l.state, touches: l.touches })),
    fvgs: freshFVGs(entry.fvgs, atrValue).slice(0, 8).map((g: FVG) => ({ id: g.id, type: g.type, top: g.top, bottom: g.bottom, size_atr: g.sizeAtr, mitigated: g.mitigated })),
    sweeps: entry.levels.filter((l: LiquidityLevel) => l.swept).slice(0, 6).map((l) => ({ kind: l.kind, price: l.price, source: l.source, confirmed: l.confirmed, reaction: l.reaction })),
    liquidity_above: above.map((l) => ({ price: l.price, source: l.source })),
    liquidity_below: below.map((l) => ({ price: l.price, source: l.source })),
    session_profile: profile.map((p) => ({ session: p.session, label: p.label, avg_range: Number(p.avgRange.toFixed(digits)), samples: p.samples })),
    swing_labels: labelSwings(findSwings(entryCandles, 2)).slice(-6).map((s) => ({ label: s.label, price: Number(s.price.toFixed(digits)), time: s.time })),
    events: events.slice(0, 20),

    analysed_at: new Date(now).toISOString(),
  };
}