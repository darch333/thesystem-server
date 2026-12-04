// Multi-timeframe confluence engine.
//
// Not a pile of indicator points added together. Each piece of evidence carries
// a weight that the market regime re-scales — structure counts for more in a
// trend and less in a range, mean-reversion location the other way round — and
// evidence that argues the other way is kept as a conflict rather than quietly
// netted off.

import type { StructureRead } from "./structure.ts";
import type { RegimeRead } from "./regime.ts";
import type { MoveRead } from "./behaviour.ts";
import type { LiquidityLevel } from "./liquidity.ts";
import type { FVG } from "./fvg.ts";
import type { ChartPattern } from "./patterns.ts";
import type { SessionName } from "./sessions.ts";

export interface FrameRead {
  tf: string;
  bias: "bullish" | "bearish" | "range";
  structure: StructureRead;
  // How the current move compares with this instrument's own normal behaviour.
  // Descriptive only — it is deliberately not a confluence factor, carries no
  // weight, and never contributes to the score.
  move?: MoveRead | null;
  atr: number;
  rsi: number | null;
  macdHist: number | null;
  emaFast: number | null;
  emaSlow: number | null;
  momentum: number | null;
  fvgs: FVG[];
  levels: LiquidityLevel[];
  // Chart patterns read off this frame's swings — head and shoulders, and its
  // inverse. Only a shape whose neckline has been closed through carries
  // weight in the score.
  patterns: ChartPattern[];
}

export interface ConfluenceFactor {
  id: string;
  label: string;
  side: "bullish" | "bearish";
  weight: number;
  tf: string;
  detail: string;
  source?: "price" | "context";
}

export interface ConfluenceRead {
  direction: "buy" | "sell" | "neutral";
  score: number;
  bullWeight: number;
  bearWeight: number;
  factors: ConfluenceFactor[];
  conflicts: ConfluenceFactor[];
  // Supporting evidence from the cross-market layer. Shown with the rest of the
  // evidence, but excluded from the direction decision.
  context: ConfluenceFactor[];
  mtf: { tf: string; bias: string; note: string }[];
  alignment: number;
  htfBias: "bullish" | "bearish" | "range";
  entryTf: string;
  regime: RegimeRead;
}

// The base weight each kind of evidence carries, before the regime adjusts it.
const BASE = {
  htf: 10,
  structure: 8,
  bos: 6,
  choch: 7,
  mss: 8,
  sweep: 7,
  fvg: 6,
  level: 5,
  momentum: 4,
  session: 3,
  location: 5,
  volatility: 3,
  pattern: 8,
};

// How the regime re-scales those weights. This is the whole reason a
// trend-following setup does not score the same inside a compressed range.
function regimeWeights(regime: RegimeRead) {
  const w = { ...BASE };
  if (regime.trending) {
    w.structure *= 1.3;
    w.bos *= 1.25;
    w.momentum *= 1.2;
    w.location *= 0.7;
    // A reversal shape argues against the trend that is running, so it counts
    // for less while the market is genuinely trending.
    w.pattern *= 0.8;
  }
  if (regime.regime === "range" || regime.regime === "consolidation") {
    w.structure *= 0.7;
    w.bos *= 0.6;
    w.momentum *= 0.6;
    w.location *= 1.35;
    w.level *= 1.2;
    // A reversal pattern earns its keep in a range — the turn it calls is the
    // turn the range actually delivers.
    w.pattern *= 1.25;
  }
  if (regime.regime === "breakout") {
    w.momentum *= 1.3;
    w.structure *= 1.15;
  }
  if (regime.volatile) Object.keys(w).forEach((k) => (w[k] *= 0.85));
  if (regime.compressed) w.volatility *= 0.6;
  return w;
}

const GOOD_SESSIONS: SessionName[] = ["london", "overlap", "newyork"];

export function buildConfluence(
  frames: FrameRead[],
  regime: RegimeRead,
  session: SessionName,
  price: number,
  entryTf: string,
  digits: number,
  contextFactors: ConfluenceFactor[] = [],
): ConfluenceRead {
  const w = regimeWeights(regime);
  const byTf = Object.fromEntries(frames.map((f) => [f.tf, f]));
  const factors: ConfluenceFactor[] = [];
  // Held apart from the price-action factors so it can be treated differently:
  // context is evidence, never the reason.
  const context: ConfluenceFactor[] = contextFactors.map((f) => ({ ...f, source: "context" as const }));

  const htfFrames = frames.filter((f) => ["D1", "H4"].includes(f.tf));
  const htfBias: "bullish" | "bearish" | "range" = (() => {
    const bull = htfFrames.filter((f) => f.bias === "bullish").length;
    const bear = htfFrames.filter((f) => f.bias === "bearish").length;
    if (bull > bear) return "bullish";
    if (bear > bull) return "bearish";
    return "range";
  })();

  const mtf = frames.map((f) => ({
    tf: f.tf,
    bias: f.bias,
    note:
      f.bias === "range"
        ? `${f.tf} has no clear structure`
        : `${f.tf} structure is ${f.bias} (${f.structure.sequence || "no sequence"})`,
  }));

  if (htfBias !== "range") {
    const side = htfBias;
    factors.push({
      id: "htf",
      label: `${htfFrames.map((f) => f.tf).join(" and ")} ${side} structure`,
      side,
      weight: w.htf,
      tf: htfFrames.map((f) => f.tf).join("/"),
      detail: htfFrames.map((f) => `${f.tf}: ${f.bias}`).join(", "),
    });
  }

  const entry = byTf[entryTf] || frames[frames.length - 1];
  const lastIndex = entry ? entry.structure.events.length : 0;

  if (entry && entry.bias !== "range") {
    const side = entry.bias;
    factors.push({
      id: "structure",
      label: `${entry.tf} ${side} structure`,
      side,
      weight: w.structure,
      tf: entry.tf,
      detail: entry.structure.sequence ? `Sequence ${entry.structure.sequence}` : "Directional structure",
    });

    const evt = entry.structure.events[entry.structure.events.length - 1];
    if (evt && evt.direction === side) {
      const id = evt.type === "CHOCH" ? "choch" : "bos";
      factors.push({
        id,
        label: `${evt.type} on ${entry.tf}`,
        side,
        weight: id === "choch" ? w.choch : w.bos,
        tf: entry.tf,
        detail: `Price closed ${evt.displacement.toFixed(1)}× ATR beyond ${evt.level.toFixed(digits)}`,
      });
    }
  }

  // A sweep against the direction of the trade is the fuel for it: sell-side
  // liquidity taken below, then price turns up.
  const sweepSide: "bullish" | "bearish" = "bullish";
  ["bullish", "bearish"].forEach((side) => {
    const wantKind = side === "bullish" ? "low" : "high";
    const swept = (entry?.levels || []).filter((l) => l.state === "swept" && l.kind === wantKind && l.confirmed);
    if (swept.length) {
      const most = swept[0];
      factors.push({
        id: `sweep-${side}`,
        label: `${wantKind === "low" ? "Sell-side" : "Buy-side"} liquidity swept`,
        side: side as "bullish" | "bearish",
        weight: w.sweep,
        tf: entry?.tf || "",
        detail: `${most.source} at ${most.price}, price closed back inside`,
      });
      // A change of character straight after a sweep is a market structure shift.
      const choch = (entry?.structure.events || []).find(
        (e) => e.type === "CHOCH" && e.direction === side && most.sweptIndex != null && e.index - most.sweptIndex <= 10,
      );
      if (choch) {
        factors.push({
          id: "mss",
          label: "Market structure shift",
          side: side as "bullish" | "bearish",
          weight: w.mss,
          tf: entry?.tf || "",
          detail: `Change of character within 10 bars of the sweep`,
        });
      }
    }
  });

  // Head and shoulders — and its inverse — read off the entry frame's swings.
  // The shape only counts once the neckline has been closed through: a pattern
  // nobody acted on yet is a picture, not evidence.
  const pattern = (entry?.patterns || []).find((p) => p.confirmed);
  if (pattern && entry) {
    const top = pattern.type === "head_shoulders";
    factors.push({
      id: top ? "hns" : "inverse-hns",
      label: top ? "Head and shoulders top" : "Inverse head and shoulders",
      side: top ? "bearish" : "bullish",
      weight: w.pattern,
      tf: entry.tf,
      detail: `Neckline ${pattern.neckline[0].price.toFixed(digits)}–${pattern.neckline[1].price.toFixed(digits)} closed through, shoulders ${Math.round(pattern.symmetry * 100)}% matched`,
    });
  }

  // Is price sitting in a gap or at a level it can trade from?
  ["bullish", "bearish"].forEach((side) => {
    const wantType = side === "bullish" ? "bullish" : "bearish";
    const gap = (entry?.fvgs || []).find(
      (g) => g.type === wantType && g.mitigated !== "full" && price >= g.bottom - entry!.atr * 0.3 && price <= g.top + entry!.atr * 0.3,
    );
    if (gap) {
      factors.push({
        id: `fvg-${side}`,
        label: `${wantType === "bullish" ? "Bullish" : "Bearish"} fair value gap`,
        side: side as "bullish" | "bearish",
        weight: w.fvg,
        tf: entry?.tf || "",
        detail: `Price trading inside the gap (${gap.sizeAtr}× ATR, ${gap.mitigated} mitigation)`,
      });
    }
  });

  // Discount for a buy, premium for a sell — the entry refinement.
  if (entry && entry.structure.rangePosition != null && entry.structure.rangeHigh != null && entry.structure.rangeLow != null) {
    const pos = entry.structure.rangePosition;
    if (pos <= 0.4) {
      factors.push({
        id: "location-bull",
        label: "Discount pricing",
        side: "bullish",
        weight: w.location,
        tf: entry.tf,
        detail: `Price at ${Math.round(pos * 100)}% of the recent range`,
      });
    } else if (pos >= 0.6) {
      factors.push({
        id: "location-bear",
        label: "Premium pricing",
        side: "bearish",
        weight: w.location,
        tf: entry.tf,
        detail: `Price at ${Math.round(pos * 100)}% of the recent range`,
      });
    }
  }

  // Momentum, read on the entry frame and confirmed one frame up.
  if (entry && entry.rsi != null && entry.macdHist != null) {
    const up = entry.rsi > 50 && entry.macdHist > 0;
    const down = entry.rsi < 50 && entry.macdHist < 0;
    if (up || down) {
      factors.push({
        id: "momentum",
        label: `${up ? "Bullish" : "Bearish"} momentum`,
        side: up ? "bullish" : "bearish",
        weight: w.momentum,
        tf: entry.tf,
        detail: `RSI ${entry.rsi.toFixed(0)}, MACD histogram ${entry.macdHist > 0 ? "positive" : "negative"}`,
      });
    }
  }

  // Room to move: a setup in a dead, compressed market is a setup with nowhere
  // to go, and that is a real penalty rather than a bonus.
  if (regime.compressed) {
    factors.push({
      id: "volatility",
      label: "Compressed volatility",
      side: "bearish",
      weight: w.volatility,
      tf: entryTf,
      detail: "Range is narrow relative to this instrument's own history",
    });
  } else if (regime.volatile) {
    factors.push({
      id: "volatility-high",
      label: "Elevated volatility",
      side: "bearish",
      weight: w.volatility,
      tf: entryTf,
      detail: "Volatility is high — stops and slippage are wider than usual",
    });
  }

  if (GOOD_SESSIONS.includes(session)) {
    factors.push({
      id: "session",
      label: `${session === "overlap" ? "London / New York overlap" : session === "london" ? "London session" : "New York session"}`,
      side: htfBias === "bearish" ? "bearish" : "bullish",
      weight: w.session,
      tf: entryTf,
      detail: "This is a session when this instrument normally moves",
    });
  }

  const bullWeight = factors.filter((f) => f.side === "bullish").reduce((a, f) => a + f.weight, 0);
  const bearWeight = factors.filter((f) => f.side === "bearish").reduce((a, f) => a + f.weight, 0);
  const total = bullWeight + bearWeight;

  // The direction is what the instrument's own price action says. Cross-market
  // context is deliberately excluded from this decision: a falling dollar can
  // support a long euro, but a falling dollar on its own is not a reason to buy
  // anything, so it can never be the only voice. With no price-action evidence
  // the direction stays neutral and there is no trade for context to create.
  const direction: "buy" | "sell" | "neutral" = total === 0 ? "neutral" : bullWeight === bearWeight ? "neutral" : bullWeight > bearWeight ? "buy" : "sell";

  // Evidence on the winning side counts; evidence against it is a conflict and
  // costs the score rather than being averaged away.
  const winning = direction === "buy" ? bullWeight : direction === "sell" ? bearWeight : 0;
  const losing = direction === "buy" ? bearWeight : direction === "sell" ? bullWeight : 0;

  let score = total === 0 ? 0 : (winning / total) * 100;
  const conflicts = factors.filter((f) => (direction === "buy" ? f.side === "bearish" : f.side === "bullish") && f.weight >= 5);
  score -= conflicts.length * 6;

  // Context tilts the score, and only gently — it can nudge a borderline setup
  // either way but can never carry one on its own.
  if (direction !== "neutral" && context.length) {
    const want: "bullish" | "bearish" = direction === "buy" ? "bullish" : "bearish";
    const agree = context.filter((f) => f.side === want).reduce((a, f) => a + f.weight, 0);
    const against = context.filter((f) => f.side !== want).reduce((a, f) => a + f.weight, 0);
    score += (agree - against) * 1.2;
  }

  if (total < 20) score = Math.min(score, 55); // thin evidence cannot be a high score
  score = Math.max(0, Math.min(100, Math.round(score)));

  const agreeing = frames.filter((f) => (direction === "buy" ? f.bias === "bullish" : f.bias === "bearish")).length;
  const alignment = frames.length ? agreeing / frames.length : 0;

  return {
    direction,
    score,
    bullWeight: Math.round(bullWeight * 10) / 10,
    bearWeight: Math.round(bearWeight * 10) / 10,
    factors: factors.sort((a, b) => b.weight - a.weight),
    conflicts,
    context,
    mtf,
    alignment: Math.round(alignment * 100) / 100,
    htfBias,
    entryTf: entry?.tf || entryTf,
    regime,
  };
}