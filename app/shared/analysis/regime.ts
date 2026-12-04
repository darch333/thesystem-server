// Market-regime engine.
//
// What kind of market is this, right now. The same setup is not worth the same
// score in a compressed range as it is in a clean trend, so the regime is
// computed once and then used to weight the confluence model.

import type { Candle } from "../market/types.ts";
import type { StructureRead } from "./structure.ts";
import { isExpansion } from "./behaviour.ts";
import type { MoveRead } from "./behaviour.ts";
import { adx, atr, bollinger, ema, closes, lastVal, percentileRank } from "./indicators.ts";

export type Regime =
  | "strong_bull"
  | "strong_bear"
  | "weak_bull"
  | "weak_bear"
  | "range"
  | "consolidation"
  | "breakout"
  | "high_volatility"
  | "low_volatility"
  | "transitional"
  | "unclear";

export interface RegimeRead {
  regime: Regime;
  label: string;
  confidence: number; // 0-100
  trending: boolean;
  volatile: boolean;
  compressed: boolean;
  notes: string[];
}

const LABELS: Record<Regime, string> = {
  strong_bull: "Strong bullish trend",
  strong_bear: "Strong bearish trend",
  weak_bull: "Weak bullish trend",
  weak_bear: "Weak bearish trend",
  range: "Range",
  consolidation: "Consolidation",
  breakout: "Breakout",
  high_volatility: "High volatility",
  low_volatility: "Low volatility",
  transitional: "Transitional",
  unclear: "Unclear",
};

// `move` is this instrument's own read of how big the current bar is for it.
// When supplied, a breakout needs a bar that is genuinely extreme here rather
// than one past a fixed multiple of the average range.
export function classifyRegime(candles: Candle[], structure: StructureRead, move: MoveRead | null = null): RegimeRead {
  const notes: string[] = [];
  if (candles.length < 60) {
    return { regime: "unclear", label: LABELS.unclear, confidence: 0, trending: false, volatile: false, compressed: false, notes: ["Not enough bars to classify a regime"] };
  }

  const c = closes(candles);
  const adxLine = lastVal(adx(candles).adx);
  const ema20 = lastVal(ema(c, 20));
  const ema50 = lastVal(ema(c, 50));
  const ema200 = lastVal(ema(c, 200));
  const atrSeries = atr(candles);
  const atrNow = lastVal(atrSeries) || 0;
  const atrPct = percentileRank(atrSeries, 200);
  const bbWidth = lastVal(bollinger(c, 20, 2).width);
  const bbSeries = bollinger(c, 20, 2).width;
  const bbPct = percentileRank(bbSeries, 200);
  const lastBar = candles[candles.length - 1];
  const barRange = lastBar.h - lastBar.l;

  const rising = ema20 != null && ema50 != null && ema20 > ema50;
  const alignedUp = rising && ema200 != null && ema50! > ema200;
  const alignedDown = ema20 != null && ema50 != null && ema20 < ema50 && ema200 != null && ema50! < ema200;

  if (adxLine != null) notes.push(`ADX ${adxLine.toFixed(1)}`);
  if (atrPct != null) notes.push(`Volatility at the ${Math.round(atrPct * 100)}th percentile of its own history`);
  if (bbPct != null) notes.push(`Bands at the ${Math.round(bbPct * 100)}th percentile of their own width`);

  let regime: Regime = "transitional";
  let confidence = 45;

  // A breakout takes precedence: a bar travelling far beyond its own volatility
  // and closing outside the recent range is the market telling you something.
  const brokeUp = structure.rangeHigh != null && lastBar.c > structure.rangeHigh - 1e-9;
  const brokeDown = structure.rangeLow != null && lastBar.c < structure.rangeLow + 1e-9;
  const extremeBar = move ? isExpansion(move) : atrNow > 0 && barRange > atrNow * 2;
  if (extremeBar && (brokeUp || brokeDown)) {
    regime = "breakout";
    confidence = 70;
    notes.push(
      move
        ? `Last bar is ${move.barRatio}× this instrument's median bar range — past its own extreme line`
        : `Last bar is ${(barRange / atrNow).toFixed(1)}× the average range`,
    );
  } else if (structure.consolidation && bbPct != null && bbPct < 0.35) {
    regime = "consolidation";
    confidence = 68;
    notes.push("Recent range is narrow next to this instrument's own volatility");
  } else if (adxLine != null && adxLine >= 25 && (alignedUp || alignedDown)) {
    regime = alignedUp ? "strong_bull" : "strong_bear";
    confidence = Math.min(90, 55 + (adxLine - 25) * 2);
    notes.push("Averaged directional index and moving averages agree");
  } else if (adxLine != null && adxLine >= 18 && (rising || alignedDown)) {
    regime = rising ? "weak_bull" : "weak_bear";
    confidence = 58;
    notes.push("Directional bias present but not strongly trending");
  } else if (atrPct != null && atrPct > 0.85) {
    regime = "high_volatility";
    confidence = 62;
  } else if (atrPct != null && atrPct < 0.15) {
    regime = "low_volatility";
    confidence = 60;
  } else if (structure.bias === "range" || (adxLine != null && adxLine < 18)) {
    regime = "range";
    confidence = 55;
    notes.push("No directional structure — price is rotating");
  } else {
    regime = "transitional";
    confidence = 40;
    notes.push("Mixed evidence — the market is between states");
  }

  const trending = regime === "strong_bull" || regime === "strong_bear" || regime === "weak_bull" || regime === "weak_bear" || regime === "breakout";
  const volatile = (atrPct ?? 0.5) > 0.75 || regime === "high_volatility";
  const compressed = regime === "consolidation" || regime === "low_volatility";

  return { regime, label: LABELS[regime], confidence: Math.round(confidence), trending, volatile, compressed, notes };
}