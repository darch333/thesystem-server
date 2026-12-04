// Signal engine.
//
// Turns confluence into one of four honest outputs: BUY SETUP, SELL SETUP,
// WATCH or NO TRADE. There is no rule anywhere in here of the form "RSI below
// 30 therefore buy" — the decision is the weight of the evidence, and the
// engine is required to explain itself in terms of what it actually found.
//
// A no-trade is a result, not a failure. So is "not enough data".

import type { ConfluenceRead } from "./confluence.ts";
import type { RegimeRead } from "./regime.ts";
import type { LiquidityLevel } from "./liquidity.ts";
import type { SeriesQuality } from "../market/types.ts";
import type { SessionName } from "./sessions.ts";
import type { MoveRead } from "./behaviour.ts";
import { liquidityTargets } from "./liquidity.ts";
import { sessionLabel } from "./sessions.ts";

export interface SignalRead {
  direction: "buy" | "sell" | "neutral";
  state: "BUY SETUP" | "SELL SETUP" | "WATCH" | "NO TRADE";
  grade: "A+" | "A" | "B" | "C" | "D" | "NO TRADE";
  score: number;
  confidence: "HIGH" | "MEDIUM" | "LOW" | "INSUFFICIENT DATA";
  reasons: string[];
  conflicts: string[];
  noTradeReasons: string[];
  invalidation: number | null;
  invalidationNote: string;
  targets: { label: string; price: number; source: string; rr: number }[];
  rr: number | null;
  riskDistance: number | null;
  explanation: string;
  dataQuality: string;
}

const GRADE_FOR = (score: number): SignalRead["grade"] => {
  if (score >= 85) return "A+";
  if (score >= 78) return "A";
  if (score >= 70) return "B";
  if (score >= 62) return "C";
  if (score >= 55) return "D";
  return "NO TRADE";
};

// How much slack the engine gives before it stands aside.
//
// A published setup has to be worth acting on. The bar now asks for a score of
// 62 rather than 55 — grade C, not grade D — for at least 1.5 reward to risk to
// the first target, with no target under 1R, and for the daily AND the 4-hour
// to both agree with the direction, both present and both fresh. One agreeing
// higher degree no longer carries a setup on its own.
//
// Gold keeps a softer score (58) because its intraday structure argues with its
// daily read more often than most. It keeps the same risk floor, the same
// two-degree agreement and every other gate — a longer leash, not a lower
// standard.
const BASE_BAR = { minAlignment: 0.4, minRR: 1.5, minScore: 62, minTpRR: 1 };
const INSTRUMENT_BAR: Record<string, Partial<typeof BASE_BAR>> = {
  XAUUSD: { minAlignment: 0.2, minScore: 58 },
};

export function buildSignal(args: {
  symbol: string;
  digits: number;
  price: number;
  confluence: ConfluenceRead;
  regime: RegimeRead;
  session: SessionName;
  atr: number;
  levels: LiquidityLevel[];
  entryStructure: { lastSwingHigh: { price: number } | null; lastSwingLow: { price: number } | null; rangeHigh: number | null; rangeLow: number | null };
  quality: SeriesQuality;
  barsAnalysed: number;
  // How big the current move is for this instrument. Reported, never scored.
  move?: MoveRead | null;
  // The daily and 4-hour reads, with their freshness. The direction has to be
  // agreed by BOTH higher degrees, not by whichever one happens to vote.
  htf?: { d1: { bias: string; fresh: boolean } | null; h4: { bias: string; fresh: boolean } | null };
}): SignalRead {
  const { symbol, digits, price, confluence, regime, session, atr, levels, entryStructure, quality, barsAnalysed, move, htf } = args;
  const fmt = (n: number) => n.toFixed(digits);
  const direction = confluence.direction;
  const noTradeReasons: string[] = [];
  const tune = { ...BASE_BAR, ...(INSTRUMENT_BAR[symbol] || {}) };

  const reasons = confluence.factors.filter((f) => (direction === "buy" ? f.side === "bullish" : f.side === "bearish")).map((f) => `${f.label} (${f.tf}) — ${f.detail}`);
  const conflicts = confluence.conflicts.map((f) => `${f.label} (${f.tf}) — argues against`);

  // ── Gates. Any of these means the engine is not allowed to call a setup.
  if (quality.status === "stale" || quality.score < 55) {
    noTradeReasons.push(`Data quality is ${quality.status} (${quality.score}/100): ${quality.issues.join("; ")}`);
  }
  if (barsAnalysed < 120) {
    noTradeReasons.push(`Only ${barsAnalysed} bars of history — not enough to establish structure`);
  }
  if (direction === "neutral") {
    noTradeReasons.push("Evidence is balanced in both directions — no side has the weight");
  }
  if (confluence.alignment < tune.minAlignment && confluence.mtf.length > 1) {
    noTradeReasons.push(`Timeframes disagree — only ${Math.round(confluence.alignment * 100)}% line up with the ${direction} case`);
  }
  if (confluence.htfBias !== "range" && direction !== "neutral" && confluence.htfBias !== (direction === "buy" ? "bullish" : "bearish")) {
    noTradeReasons.push(`Higher-timeframe bias is ${confluence.htfBias}, against the ${direction} case`);
  }
  if (regime.regime === "high_volatility") {
    noTradeReasons.push("Volatility is in its top decile — stops and slippage are unreliable here");
  }

  // ── Both higher degrees, present and fresh, must agree with the direction.
  if (direction !== "neutral") {
    const want = direction === "buy" ? "bullish" : "bearish";
    if (!htf?.d1 || !htf?.h4) {
      noTradeReasons.push(
        `The ${!htf?.d1 ? "daily" : "4-hour"} series has no read, so both higher degrees cannot confirm the ${direction}`,
      );
    } else if (!htf.d1.fresh || !htf.h4.fresh) {
      noTradeReasons.push(`The ${!htf.d1.fresh ? "daily" : "4-hour"} series is stale — its bias cannot be trusted`);
    } else if (htf.d1.bias !== want || htf.h4.bias !== want) {
      noTradeReasons.push(`Daily and 4-hour must both agree with a ${direction}: daily is ${htf.d1.bias}, 4-hour is ${htf.h4.bias}`);
    }
    // ── The entry timeframe itself must not be arguing against the trade.
    const entryAgainst = confluence.conflicts.filter((f) => f.tf === confluence.entryTf);
    if (entryAgainst.length) {
      noTradeReasons.push(`${confluence.entryTf} itself argues against the ${direction}: ${entryAgainst[0].label}`);
    }
  }

  // ── Risk: the stop sits beyond the structure that would prove the idea wrong.
  const buy = direction === "buy";
  let invalidation: number | null = null;
  let invalidationNote = "No structural level to invalidate against";
  if (direction !== "neutral") {
    if (buy) {
      const candidates = [entryStructure.lastSwingLow?.price, entryStructure.rangeLow].filter((n): n is number => n != null && n < price);
      if (candidates.length) {
        invalidation = Math.min(...candidates) - atr * 0.35;
        invalidationNote = `Below the last structural low at ${fmt(Math.min(...candidates))}, with a volatility buffer`;
      }
    } else {
      const candidates = [entryStructure.lastSwingHigh?.price, entryStructure.rangeHigh].filter((n): n is number => n != null && n > price);
      if (candidates.length) {
        invalidation = Math.max(...candidates) + atr * 0.35;
        invalidationNote = `Above the last structural high at ${fmt(Math.max(...candidates))}, with a volatility buffer`;
      }
    }
  }

  const riskDistance = invalidation != null ? Math.abs(price - invalidation) : null;

  // ── Targets: untouched liquidity in the direction of the trade, nearest first.
  const targets: SignalRead["targets"] = [];
  if (direction !== "neutral" && riskDistance) {
    const { above, below } = liquidityTargets(levels, price, 4);
    const pool = buy ? above : below;
    // A level too close to pay for the risk is not a target, so it is dropped
    // before numbering — otherwise the ladder would read TP2, TP4 and look broken.
    pool
      .map((l) => ({
        price: l.price,
        source: l.source,
        rr: Math.round((Math.abs(l.price - price) / riskDistance) * 100) / 100,
      }))
      .filter((t) => t.rr >= tune.minTpRR)
      .forEach((t, i) => targets.push({ label: `TP${i + 1}`, ...t }));
  }

  const firstTarget = targets[0] || null;
  const rr = firstTarget ? firstTarget.rr : null;

  if (direction !== "neutral" && rr != null && rr < tune.minTpRR) {
    noTradeReasons.push(`The first target is only ${rr.toFixed(2)}R away — under the ${tune.minTpRR}R floor`);
  }
  if (direction !== "neutral" && rr != null && rr < tune.minRR) {
    noTradeReasons.push(`Nearest liquidity is only ${rr.toFixed(2)}R away — under the ${tune.minRR}R minimum`);
  }
  if (direction !== "neutral" && !targets.length) {
    noTradeReasons.push("No untouched liquidity ahead to target");
  }

  // ── The verdict.
  let state: SignalRead["state"];
  let grade: SignalRead["grade"];

  if (noTradeReasons.length) {
    state = "NO TRADE";
    grade = "NO TRADE";
  } else if (confluence.score >= tune.minScore) {
    state = buy ? "BUY SETUP" : "SELL SETUP";
    // A published setup is never graded "NO TRADE" — the scale bottoms out at D.
    grade = GRADE_FOR(confluence.score) === "NO TRADE" ? "D" : GRADE_FOR(confluence.score);
  } else {
    state = "WATCH";
    grade = "NO TRADE";
  }

  const confidence: SignalRead["confidence"] =
    barsAnalysed < 120 || quality.status === "stale"
      ? "INSUFFICIENT DATA"
      : confluence.score >= 78 && quality.status === "ok" && confluence.alignment >= 0.75
        ? "HIGH"
        : confluence.score >= 62 && quality.score >= 70
          ? "MEDIUM"
          : "LOW";

  // ── Explainability. Built only from what was actually detected.
  const lines: string[] = [];
  lines.push(`${symbol} — ${state}${state.includes("SETUP") ? ` (${grade}, ${confluence.score}/100)` : ""}`);
  lines.push(`Data: ${quality.bars} bars, quality ${quality.status} (${quality.score}/100), ${barsAnalysed} analysed`);
  lines.push(`Regime: ${regime.label} (${regime.confidence}% confidence)`);
  lines.push(`Session: ${sessionLabel(session)}`);
  // Move size gets its own line, in its own terms. It describes the market; it
  // is not a mark out of ten, and it is never folded into the setup score.
  if (move) lines.push(`Move: ${move.label}`);
  if (reasons.length) {
    lines.push("");
    lines.push("Reasons:");
    reasons.slice(0, 8).forEach((r) => lines.push(`  • ${r}`));
  }
  if (conflicts.length) {
    lines.push("");
    lines.push("Conflicts:");
    conflicts.slice(0, 5).forEach((c) => lines.push(`  ⚠ ${c}`));
  }
  if (noTradeReasons.length) {
    lines.push("");
    lines.push("Why no trade:");
    noTradeReasons.forEach((r) => lines.push(`  ✕ ${r}`));
  }
  if (invalidation != null) {
    lines.push("");
    lines.push(`Invalidation: ${fmt(invalidation)} — ${invalidationNote}`);
  }
  if (targets.length) {
    lines.push(`Targets: ${targets.map((t) => `${t.label} ${fmt(t.price)} (${t.rr}R, ${t.source})`).join(", ")}`);
    lines.push(`Risk/reward to first target: ${rr}R`);
  }
  lines.push("");
  lines.push("This is a measure of setup quality, not a probability of profit. Historical performance does not guarantee future results.");

  return {
    direction,
    state,
    grade,
    score: confluence.score,
    confidence,
    reasons,
    conflicts,
    noTradeReasons,
    invalidation: invalidation != null ? Number(fmt(invalidation)) : null,
    invalidationNote,
    targets: targets.map((t) => ({ ...t, price: Number(fmt(t.price)) })),
    rr,
    riskDistance: riskDistance != null ? Number(fmt(riskDistance)) : null,
    explanation: lines.join("\n"),
    dataQuality: `${quality.status} (${quality.score}/100)`,
  };
}