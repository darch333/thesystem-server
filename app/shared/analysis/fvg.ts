// Fair value gap / imbalance engine.
//
// A three-candle imbalance: the middle candle travelled so fast that the wicks
// either side never met. The gap is where price moved without trading, and the
// engine tracks whether it is still fresh, partly filled, or fully rebalanced.

import type { Candle } from "../market/types.ts";

export interface FVG {
  id: string;
  type: "bullish" | "bearish";
  top: number;
  bottom: number;
  size: number;
  sizeAtr: number;
  index: number;
  time: number;
  mitigated: "none" | "partial" | "full";
  mitigatedIndex: number | null;
  mitigatedTime: number | null;
  filledPercent: number;
  reaction: number; // move away from the gap after it was touched, in ATR
}

export function detectFVGs(candles: Candle[], atrValue: number, digits: number): FVG[] {
  const out: FVG[] = [];

  for (let i = 2; i < candles.length; i += 1) {
    const a = candles[i - 2];
    const c = candles[i];

    // Bullish: the older candle's high sits below the newest candle's low.
    if (a.h < c.l) {
      out.push(build("bullish", c.l, a.h, i, candles[i - 1].t, atrValue, digits));
    }
    // Bearish: the older candle's low sits above the newest candle's high.
    if (a.l > c.h) {
      out.push(build("bearish", a.l, c.h, i, candles[i - 1].t, atrValue, digits));
    }
  }

  // Track mitigation after formation — a gap price has traded back through is
  // no longer an entry, it is history.
  out.forEach((g) => {
    const start = g.index + 1;
    let deepest = 0;
    for (let i = start; i < candles.length; i += 1) {
      const c = candles[i];
      const reached = g.type === "bullish" ? c.l <= g.top : c.h >= g.bottom;
      if (!reached) continue;
      if (g.mitigatedIndex == null) {
        g.mitigatedIndex = i;
        g.mitigatedTime = c.t;
      }
      const depth = g.type === "bullish" ? (g.top - c.l) / g.size : (c.h - g.bottom) / g.size;
      deepest = Math.max(deepest, Math.min(1, depth));
      if (deepest >= 0.98) break;
    }
    g.filledPercent = Number((deepest * 100).toFixed(0));
    g.mitigated = deepest >= 0.98 ? "full" : deepest > 0.05 ? "partial" : "none";

    // How far price moved away once it had touched the gap — a gap that gets a
    // strong reaction is a gap the market respected.
    const from = g.mitigatedIndex ?? g.index;
    let reaction = 0;
    for (let i = from + 1; i < Math.min(candles.length, from + 10); i += 1) {
      reaction = Math.max(reaction, g.type === "bullish" ? candles[i].c - g.bottom : g.top - candles[i].c);
    }
    g.reaction = atrValue > 0 ? Number((reaction / atrValue).toFixed(2)) : 0;
  });

  return out;
}

function build(type: "bullish" | "bearish", top: number, bottom: number, index: number, time: number, atrValue: number, digits: number): FVG {
  const size = Math.abs(top - bottom);
  return {
    id: `fvg-${type}-${index}`,
    type,
    top: Number(top.toFixed(digits)),
    bottom: Number(bottom.toFixed(digits)),
    size: Number(size.toFixed(digits)),
    sizeAtr: atrValue > 0 ? Number((size / atrValue).toFixed(2)) : 0,
    index,
    time,
    mitigated: "none",
    mitigatedIndex: null,
    mitigatedTime: null,
    filledPercent: 0,
    reaction: 0,
  };
}

// Gaps worth showing: meaningful size, and not already rebalanced.
export function freshFVGs(fvgs: FVG[], atrValue: number): FVG[] {
  return fvgs
    .filter((g) => g.mitigated !== "full" && g.sizeAtr >= 0.15)
    .sort((a, b) => b.index - a.index)
    .slice(0, 12);
}