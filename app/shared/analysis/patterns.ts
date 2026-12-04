// Chart-pattern engine: head and shoulders, and its inverse.
//
// The pattern is read off real swing points, never off a smoothed or averaged
// stand-in: three swing highs with the middle one standing clear above both
// shoulders of roughly the same height and span, and a neckline drawn through
// the swing lows between them. The mirror image on a bottom is the inverse
// pattern. The shape only counts as evidence once price has closed through the
// neckline — a pattern nobody acted on yet is a picture, not a confluence.

import type { Candle } from "../market/types.ts";
import type { Swing } from "./structure.ts";

export interface PatternPoint {
  index: number;
  price: number;
  kind: "left" | "head" | "right";
}

export interface ChartPattern {
  type: "head_shoulders" | "inverse_head_shoulders";
  direction: "bearish" | "bullish";
  // The bars that built the shape.
  leftIndex: number;
  headIndex: number;
  rightIndex: number;
  points: PatternPoint[];
  // The neckline: the line through the two troughs between the shoulders and
  // the head, extended to the right shoulder or to the bar that broke it.
  neckline: { index: number; price: number }[];
  // How closely the two shoulders match, 0-1 — 1 is perfectly symmetric.
  symmetry: number;
  // Set once a bar has closed through the neckline after the right shoulder.
  confirmed: boolean;
  confirmedIndex: number | null;
}

const CLEARANCE = 0.35; // head above each shoulder, in ATR
const MIN_AMPLITUDE = 0.5; // the weaker shoulder must still rise or drop this far, in ATR
const SYMMETRY = 0.55; // shoulders within this fraction of each other
const MIN_SPAN = 10; // the whole shape over at least this many bars
const MAX_SPAN = 160; // and no more — a sprawling shape is not one pattern
const MAX_PATTERNS = 4;

// The neckline value the pattern implies at bar i, extrapolated from its two troughs.
function necklineAt(neck: { index: number; price: number }[], i: number): number | null {
  const [a, b] = neck;
  if (!a || !b) return null;
  if (b.index === a.index) return b.price;
  const slope = (b.price - a.price) / (b.index - a.index);
  return a.price + slope * (i - a.index);
}

// How closely the two shoulders match, as a share of the weaker one.
function symmetryOf(leftAmp: number, rightAmp: number): number {
  const weaker = Math.min(leftAmp, rightAmp);
  if (weaker <= 0) return 0;
  return Math.max(0, 1 - Math.abs(leftAmp - rightAmp) / weaker);
}

// The deepest swing low (or highest swing high) strictly between two pivots —
// the trough each shoulder-to-head leg left behind, where the neckline anchors.
function troughBetween(swings: Swing[], kind: "low" | "high", from: number, to: number): Swing | null {
  let best: Swing | null = null;
  for (const s of swings) {
    if (s.kind !== kind || s.index <= from || s.index >= to) continue;
    if (!best || (kind === "low" ? s.price < best.price : s.price > best.price)) best = s;
  }
  return best;
}

export function detectChartPatterns(candles: Candle[], swings: Swing[], atrValue: number): ChartPattern[] {
  const atr = atrValue > 0 ? atrValue : 0;
  if (!candles.length || !swings.length || atr <= 0) return [];

  const patterns: ChartPattern[] = [];

  // `kind` is the pivot that builds the shoulders and the head: swing highs for
  // a top, swing lows for a bottom. Every consecutive triple of them is a
  // candidate shape.
  const scan = (kind: "high" | "low") => {
    const pivots = swings.filter((s) => s.kind === kind);
    const top = kind === "high";
    for (let i = 2; i < pivots.length; i += 1) {
      const a = pivots[i - 2];
      const b = pivots[i - 1];
      const c = pivots[i];
      const leftAmp = top ? b.price - a.price : a.price - b.price;
      const rightAmp = top ? b.price - c.price : c.price - b.price;
      // The head has to stand clear above both shoulders, and the weaker
      // shoulder still has to be a real swing — not a rounding of the chart.
      if (leftAmp < CLEARANCE * atr || rightAmp < CLEARANCE * atr) continue;
      if (Math.min(leftAmp, rightAmp) < MIN_AMPLITUDE * atr) continue;
      const sym = symmetryOf(leftAmp, rightAmp);
      if (sym < 1 - SYMMETRY) continue;
      const span = c.index - a.index;
      if (span < MIN_SPAN || span > MAX_SPAN) continue;

      const t1 = troughBetween(swings, top ? "low" : "high", a.index, b.index);
      const t2 = troughBetween(swings, top ? "low" : "high", b.index, c.index);
      if (!t1 || !t2) continue;

      // The neckline runs through the two troughs and is extended to the bar
      // the pattern ends on — the right shoulder, or the break if one came.
      const endBar = (() => {
        for (let j = c.index + 1; j < candles.length; j += 1) {
          const level = necklineAt([t1, t2], j);
          if (level == null) break;
          const through = top ? candles[j].c < level : candles[j].c > level;
          if (through) return { index: j, broken: true };
        }
        return { index: c.index, broken: false };
      })();
      const neck: { index: number; price: number }[] = [
        { index: t1.index, price: t1.price },
        { index: t2.index, price: t2.price },
      ];
      if (endBar.index > t2.index) {
        const level = necklineAt(neck, endBar.index);
        if (level != null) neck.push({ index: endBar.index, price: level });
      }

      patterns.push({
        type: top ? "head_shoulders" : "inverse_head_shoulders",
        direction: top ? "bearish" : "bullish",
        leftIndex: a.index,
        headIndex: b.index,
        rightIndex: c.index,
        points: [
          { index: a.index, price: a.price, kind: "left" },
          { index: b.index, price: b.price, kind: "head" },
          { index: c.index, price: c.price, kind: "right" },
        ],
        neckline: neck,
        symmetry: Math.round(sym * 100) / 100,
        confirmed: endBar.broken,
        confirmedIndex: endBar.broken ? endBar.index : null,
      });
    }
  };

  scan("high");
  scan("low");

  // The most recent reads only — the desk acts on what the market is doing now.
  return patterns.sort((x, y) => y.rightIndex - x.rightIndex).slice(0, MAX_PATTERNS);
}