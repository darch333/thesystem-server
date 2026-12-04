// Market-structure engine.
//
// Swing points, the higher-high/higher-low sequence, and the structural events
// that actually mean something: a break of structure, a change of character.
// Nothing here labels a random candle — a break only counts when price closes
// beyond a swing that had genuinely been left standing.

import type { Candle } from "../market/types.ts";
import { isCompressed, isExpansion } from "./behaviour.ts";
import type { MoveProfile, MoveRead } from "./behaviour.ts";

export interface Swing {
  index: number;
  time: number;
  price: number;
  kind: "high" | "low";
}

export interface StructureEvent {
  type: "BOS" | "CHOCH" | "MSS";
  direction: "bullish" | "bearish";
  index: number;
  time: number;
  level: number;
  closePrice: number;
  displacement: number; // how far beyond the level price closed, in ATR
  valid: boolean;
}

export interface StructureRead {
  bias: "bullish" | "bearish" | "range";
  sequence: string; // e.g. "HH HL HH HL"
  events: StructureEvent[];
  lastSwingHigh: Swing | null;
  lastSwingLow: Swing | null;
  consolidation: boolean;
  expanding: boolean;
  rangeHigh: number | null;
  rangeLow: number | null;
  rangePosition: number | null; // 0 at the low of the recent range, 1 at the high
}

// A swing high is a bar whose high stands above every bar `lb` either side of
// it. It is only known once the bars to its right have printed, which is why a
// swing carries the index at which it became confirmed.
export function findSwings(candles: Candle[], lb = 2): Swing[] {
  const out: Swing[] = [];
  for (let i = lb; i < candles.length - lb; i += 1) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - lb; j <= i + lb; j += 1) {
      if (j === i) continue;
      if (candles[j].h >= candles[i].h) isHigh = false;
      if (candles[j].l <= candles[i].l) isLow = false;
    }
    if (isHigh) out.push({ index: i, time: candles[i].t, price: candles[i].h, kind: "high" });
    if (isLow) out.push({ index: i, time: candles[i].t, price: candles[i].l, kind: "low" });
  }
  return out.sort((a, b) => a.index - b.index);
}

// The sequence of swing labels a desk reads off a chart.
export function labelSwings(swings: Swing[]): (Swing & { label: string })[] {
  let lastHigh: number | null = null;
  let lastLow: number | null = null;
  return swings.map((s) => {
    let label = "";
    if (s.kind === "high") {
      label = lastHigh == null ? "H" : s.price > lastHigh ? "HH" : "LH";
      lastHigh = s.price;
    } else {
      label = lastLow == null ? "L" : s.price > lastLow ? "HL" : "LL";
      lastLow = s.price;
    }
    return { ...s, label };
  });
}

export function detectStructure(
  candles: Candle[],
  swings: Swing[],
  atrValue: number,
  lb = 2,
  // The instrument's own behaviour profile, and its read of the current move.
  // Optional so the function still works standalone, but when present
  // consolidation and expansion are judged against this instrument's history
  // rather than a fixed multiple of the average range.
  profile: MoveProfile | null = null,
  move: MoveRead | null = null,
): StructureRead {
  const events: StructureEvent[] = [];
  const broken = new Set<number>();
  const highs = swings.filter((s) => s.kind === "high");
  const lows = swings.filter((s) => s.kind === "low");
  let bias: "bullish" | "bearish" | "neutral" = "neutral";

  const strength = (distance: number) => (atrValue > 0 ? Math.abs(distance) / atrValue : 0);

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];

    for (const s of highs) {
      if (broken.has(s.index) || s.index + lb > i) continue;
      if (c.c > s.price) {
        broken.add(s.index);
        events.push({
          type: bias === "bearish" ? "CHOCH" : "BOS",
          direction: "bullish",
          index: i,
          time: c.t,
          level: s.price,
          closePrice: c.c,
          displacement: strength(c.c - s.price),
          valid: true,
        });
        bias = "bullish";
      }
    }

    for (const s of lows) {
      if (broken.has(s.index) || s.index + lb > i) continue;
      if (c.c < s.price) {
        broken.add(s.index);
        events.push({
          type: bias === "bullish" ? "CHOCH" : "BOS",
          direction: "bearish",
          index: i,
          time: c.t,
          level: s.price,
          closePrice: c.c,
          displacement: strength(s.price - c.c),
          valid: true,
        });
        bias = "bearish";
      }
    }
  }

  const labeled = labelSwings(swings);
  const sequence = labeled.slice(-6).map((s) => s.label).join(" ");

  // Consolidation and expansion are both questions about this instrument, not
  // about a number. Consolidation is the last 20 bars spanning less than this
  // instrument normally spans in 20 bars; expansion is the last bar landing in
  // the top tenth of its own range distribution. The fallbacks keep the function
  // usable without a profile, but the engine always supplies one.
  const recent = candles.slice(-20);
  const rangeHigh = recent.length ? Math.max(...recent.map((c) => c.h)) : null;
  const rangeLow = recent.length ? Math.min(...recent.map((c) => c.l)) : null;
  const rangeWidth = rangeHigh != null && rangeLow != null ? rangeHigh - rangeLow : 0;
  const consolidation = profile
    ? isCompressed(profile, rangeWidth)
    : atrValue > 0 && rangeWidth > 0 && rangeWidth < atrValue * 6;
  const lastBar = candles[candles.length - 1];
  const expanding = move ? isExpansion(move) : Boolean(lastBar && atrValue > 0 && lastBar.h - lastBar.l > atrValue * 1.8);

  const price = lastBar?.c ?? 0;
  const rangePosition =
    rangeHigh != null && rangeLow != null && rangeHigh > rangeLow ? (price - rangeLow) / (rangeHigh - rangeLow) : null;

  return {
    bias: bias === "neutral" ? "range" : bias,
    sequence,
    events: events.slice(-12),
    lastSwingHigh: highs.length ? highs[highs.length - 1] : null,
    lastSwingLow: lows.length ? lows[lows.length - 1] : null,
    consolidation,
    expanding,
    rangeHigh,
    rangeLow,
    rangePosition,
  };
}

// The most recent structural event on a given side, within `lookback` bars.
export function recentEvent(read: StructureRead, direction: "bullish" | "bearish", lastIndex: number, lookback: number): StructureEvent | null {
  for (let i = read.events.length - 1; i >= 0; i -= 1) {
    const e = read.events[i];
    if (e.direction === direction && e.index >= lastIndex - lookback) return e;
  }
  return null;
}