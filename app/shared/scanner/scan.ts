// The scanner.
//
// It runs on candle close and never on a tick. For each symbol it evaluates
// every enabled setup against the current context, applies the filters that
// every signal must pass, and scores what survives. A setup fires only when all
// of its own conditions are true and every filter is satisfied.
//
// The same function drives the live scan and the backtest — the backtester calls
// it at an earlier bar index with the same prepared context, so a replayed
// signal is produced by exactly the code that produces a live one.

import {
  MAX_SPREAD_ATR_PCT,
  SCORE_WEIGHTS,
  THRESHOLD_BY_SYMBOL,
  costsFor,
  digitsFor,
  nameFor,
  DEFAULT_SCORE_THRESHOLD,
} from "./config.ts";
import { buildContextAt, levelsAhead } from "../context/engine.ts";
import type { MarketContext, PreparedContext, PreparedFrame } from "../context/engine.ts";
import { setupAppliesTo } from "./playbook.ts";
import type { SetupRecordShape } from "./playbook.ts";
import { averageRange } from "../analysis/indicators.ts";
import type { NewsRisk } from "../market/calendar.ts";

export interface SignalCandidate {
  signal_key: string;
  symbol: string;
  name: string;
  setup_key: string;
  setup_name: string;
  mode: "paper" | "live";
  direction: "buy" | "sell";
  entry_price: number;
  invalidation: number;
  targets: { label: string; price: number; rr: number }[];
  target_price: number;
  rr: number;
  risk_distance: number;
  atr: number;
  score: number;
  score_parts: Record<string, number>;
  reasons: string[];
  trigger_note: string;
  session: string;
  volatility: string;
  trend_bias: string;
  trend_filter: string;
  digits: number;
  context: MarketContext;
  fired_at: string;
}

export interface SetupVerdict {
  setup_key: string;
  name: string;
  passed: boolean;
  reject: string | null;
  reasons: string[];
}

export interface Evaluation {
  symbol: string;
  fired: SignalCandidate[];
  verdicts: SetupVerdict[];
  context: MarketContext | null;
}

interface TriggerResult {
  ok: boolean;
  note: string;
  invalidation: number;
  reasons: string[];
}

const fail = (note: string): TriggerResult => ({ ok: false, note, invalidation: 0, reasons: [] });

// ── Triggers ───────────────────────────────────────────────────────────────
// Each returns the invalidation point the stop is measured from: the level that
// would prove the setup wrong.

function pullbackTrigger(
  setup: SetupRecordShape,
  ctx: MarketContext,
  frame: PreparedFrame,
  index: number,
  direction: "buy" | "sell",
): TriggerResult {
  const t = setup.rules.trigger;
  const emaNow = frame.ema20[index];
  const rsiNow = frame.rsi[index];
  const rsiPrev = frame.rsi[index - 1];
  const bar = frame.candles[index];
  const prev = frame.candles[index - 1];
  if (emaNow == null || rsiNow == null || rsiPrev == null || !bar || !prev) return fail("Indicators still warming up");

  const reasons: string[] = [];
  if (direction === "buy") {
    const touched = bar.l <= emaNow || prev.l <= emaNow;
    const turned = rsiPrev < (t.rsi_long_below ?? 45) && rsiNow >= (t.rsi_long_below ?? 45);
    const reclaimed = bar.c > emaNow;
    if (!touched) return fail("Price has not pulled back to the EMA 20");
    if (!turned) return fail(`RSI has not turned back up through ${t.rsi_long_below ?? 45}`);
    if (!reclaimed) return fail("The candle did not close back above the EMA 20");
    reasons.push(`Price pulled back to the EMA 20 at ${emaNow.toFixed(digitsFor(ctx.symbol))}`);
    reasons.push(`RSI turned up through ${t.rsi_long_below ?? 45} (${rsiPrev.toFixed(1)} to ${rsiNow.toFixed(1)})`);
    reasons.push("The candle closed back above the EMA 20 in the trend direction");
    return { ok: true, note: "Pullback into the EMA 20 held and RSI turned back up", invalidation: Math.min(bar.l, prev.l), reasons };
  }

  const touched = bar.h >= emaNow || prev.h >= emaNow;
  const turned = rsiPrev > (t.rsi_short_above ?? 55) && rsiNow <= (t.rsi_short_above ?? 55);
  const rejected = bar.c < emaNow;
  if (!touched) return fail("Price has not pulled back up to the EMA 20");
  if (!turned) return fail(`RSI has not turned back down through ${t.rsi_short_above ?? 55}`);
  if (!rejected) return fail("The candle did not close back below the EMA 20");
  reasons.push(`Price pulled back to the EMA 20 at ${emaNow.toFixed(digitsFor(ctx.symbol))}`);
  reasons.push(`RSI turned down through ${t.rsi_short_above ?? 55} (${rsiPrev.toFixed(1)} to ${rsiNow.toFixed(1)})`);
  reasons.push("The candle closed back below the EMA 20 in the trend direction");
  return { ok: true, note: "Pullback into the EMA 20 held and RSI turned back down", invalidation: Math.max(bar.h, prev.h), reasons };
}

function sweepTrigger(
  setup: SetupRecordShape,
  ctx: MarketContext,
  frame: PreparedFrame,
  index: number,
  direction: "buy" | "sell",
): TriggerResult {
  const t = setup.rules.trigger;
  const within = t.sweep_within_candles ?? 3;
  const bar = frame.candles[index];
  const rsiNow = frame.rsi[index];
  if (!bar || rsiNow == null) return fail("Indicators still warming up");

  const levels = [
    { label: "previous day", price: ctx.levels.prev_day_high, kind: "high" as const },
    { label: "previous day", price: ctx.levels.prev_day_low, kind: "low" as const },
    { label: "session", price: ctx.levels.session_high, kind: "high" as const },
    { label: "session", price: ctx.levels.session_low, kind: "low" as const },
  ].filter((l) => l.price != null && Number.isFinite(l.price));

  if (!levels.length) return fail("No previous day or session level to sweep");

  if (direction === "buy") {
    let swept: (typeof levels)[number] | null = null;
    let extreme = Infinity;
    for (let k = Math.max(0, index - within); k <= index; k += 1) {
      const c = frame.candles[k];
      if (!c) continue;
      const hit = levels.find((l) => l.kind === "low" && c.l < (l.price as number));
      if (hit) {
        if (!swept) swept = hit;
        extreme = Math.min(extreme, c.l);
      }
    }
    if (!swept) return fail("No low has been taken inside the sweep window");
    if (!(bar.c > (swept.price as number))) return fail("Price has not closed back above the swept level");
    if (!(rsiNow <= (t.rsi_extreme_low ?? 35))) return fail(`RSI is not at an extreme low (${rsiNow.toFixed(1)})`);
    return {
      ok: true,
      note: `Swept the ${swept.label} low and closed back above it`,
      invalidation: extreme,
      reasons: [
        `Price took the ${swept.label} low at ${(swept.price as number).toFixed(digitsFor(ctx.symbol))}`,
        "The candle closed back above the swept level inside the window",
        `RSI at an extreme low (${rsiNow.toFixed(1)})`,
      ],
    };
  }

  let swept: (typeof levels)[number] | null = null;
  let extreme = -Infinity;
  for (let k = Math.max(0, index - within); k <= index; k += 1) {
    const c = frame.candles[k];
    if (!c) continue;
    const hit = levels.find((l) => l.kind === "high" && c.h > (l.price as number));
    if (hit) {
      if (!swept) swept = hit;
      extreme = Math.max(extreme, c.h);
    }
  }
  if (!swept) return fail("No high has been taken inside the sweep window");
  if (!(bar.c < (swept.price as number))) return fail("Price has not closed back below the swept level");
  if (!(rsiNow >= (t.rsi_extreme_high ?? 65))) return fail(`RSI is not at an extreme high (${rsiNow.toFixed(1)})`);
  return {
    ok: true,
    note: `Swept the ${swept.label} high and closed back below it`,
    invalidation: extreme,
    reasons: [
      `Price took the ${swept.label} high at ${(swept.price as number).toFixed(digitsFor(ctx.symbol))}`,
      "The candle closed back below the swept level inside the window",
      `RSI at an extreme high (${rsiNow.toFixed(1)})`,
    ],
  };
}

function breakoutTrigger(
  setup: SetupRecordShape,
  ctx: MarketContext,
  frame: PreparedFrame,
  index: number,
  direction: "buy" | "sell",
): TriggerResult {
  const t = setup.rules.trigger;
  const lookback = t.breakout_lookback ?? 20;
  const atr = ctx.entry.atr;
  const bar = frame.candles[index];
  if (!bar || atr == null) return fail("Indicators still warming up");
  if (index < lookback + 2) return fail("Not enough history for the breakout range");

  const tolerance = (t.retest_tolerance_atr ?? 0.25) * atr;
  const normalRange = averageRange(frame.candles.slice(0, index), 20) || atr;
  const minExpansion = t.min_expansion ?? 1.2;

  for (let k = Math.max(lookback, index - 10); k <= index; k += 1) {
    const c = frame.candles[k];
    if (!c) continue;
    const prior = frame.candles.slice(k - lookback, k);
    if (!prior.length) continue;
    const rangeHigh = Math.max(...prior.map((x) => x.h));
    const rangeLow = Math.min(...prior.map((x) => x.l));
    const expansion = (c.h - c.l) / normalRange;

    if (direction === "buy" && c.c > rangeHigh && expansion >= minExpansion) {
      const after = frame.candles.slice(k, index + 1);
      const retest = after.filter((a) => a.l <= rangeHigh + tolerance);
      if (retest.length < 2) continue;
      if (!(bar.c > rangeHigh)) continue;
      return {
        ok: true,
        note: `Broke the ${lookback}-candle high, retested it and held`,
        invalidation: Math.min(...after.map((a) => a.l)),
        reasons: [
          `Broke the ${lookback}-candle high at ${rangeHigh.toFixed(digitsFor(ctx.symbol))} on a bar ${expansion.toFixed(1)}× normal range`,
          "Price retested the broken level and closed back above it",
        ],
      };
    }

    if (direction === "sell" && c.c < rangeLow && expansion >= minExpansion) {
      const after = frame.candles.slice(k, index + 1);
      const retest = after.filter((a) => a.h >= rangeLow - tolerance);
      if (retest.length < 2) continue;
      if (!(bar.c < rangeLow)) continue;
      return {
        ok: true,
        note: `Broke the ${lookback}-candle low, retested it and held`,
        invalidation: Math.max(...after.map((a) => a.h)),
        reasons: [
          `Broke the ${lookback}-candle low at ${rangeLow.toFixed(digitsFor(ctx.symbol))} on a bar ${expansion.toFixed(1)}× normal range`,
          "Price retested the broken level and closed back below it",
        ],
      };
    }
  }

  return fail("No break of the range has been retested and held");
}

function evaluateTrigger(
  setup: SetupRecordShape,
  ctx: MarketContext,
  frame: PreparedFrame,
  index: number,
  direction: "buy" | "sell",
): TriggerResult {
  const type = setup.rules.trigger.type;
  if (type === "pullback_ema") return pullbackTrigger(setup, ctx, frame, index, direction);
  if (type === "sweep_reversal") return sweepTrigger(setup, ctx, frame, index, direction);
  return breakoutTrigger(setup, ctx, frame, index, direction);
}

// ── Scoring ────────────────────────────────────────────────────────────────

function scoreSignal(
  ctx: MarketContext,
  direction: "buy" | "sell",
  rr: number,
  targetPrice: number,
  atr: number | null,
): { total: number; parts: Record<string, number> } {
  const parts: Record<string, number> = {};
  const long = direction === "buy";

  // Trend alignment: both higher timeframes agreeing is worth the full weight.
  const biasOk = long ? ctx.bias.state === "up" : ctx.bias.state === "down";
  const trendOk = long ? ctx.trend.state === "up" : ctx.trend.state === "down";
  parts.trend_alignment = biasOk && trendOk ? SCORE_WEIGHTS.trend_alignment : biasOk ? 15 : 5;

  // Level proximity: how close the next level is, in ATR.
  const distance = atr ? Math.abs(targetPrice - ctx.price) / atr : null;
  parts.level_proximity =
    distance == null ? 8 : distance <= 1 ? 20 : distance <= 2 ? 14 : distance <= 3 ? 8 : 4;

  // RSI position: an entry with room to run scores higher than one already stretched.
  const rsi = ctx.entry.rsi;
  if (rsi == null) parts.rsi_position = 7;
  else if (long) parts.rsi_position = rsi <= 60 ? 15 : rsi <= 70 ? 10 : 5;
  else parts.rsi_position = rsi >= 40 ? 15 : rsi >= 30 ? 10 : 5;

  // Volatility: a normal regime is the cleanest backdrop.
  parts.volatility = ctx.volatility.regime === "normal" ? 10 : ctx.volatility.regime === "expanded" ? 8 : 3;

  // Session: the overlap carries the most participation.
  const s = ctx.session.name;
  parts.session = s === "overlap" ? 10 : s === "london" || s === "newyork" ? 8 : s === "asia" ? 4 : 0;

  // Risk/reward: the further past the minimum, the better.
  parts.risk_reward = rr >= 3 ? 20 : rr >= 2.5 ? 16 : rr >= 2 ? 12 : 6;

  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return { total: Math.max(0, Math.min(100, Math.round(total))), parts };
}

// ── The scan ───────────────────────────────────────────────────────────────

export interface ScanOptions {
  threshold?: number;
  openSymbols?: Set<string>;
  atrMultipleOverride?: number;
}

// Evaluate the whole playbook at one bar of the entry timeframe.
export function scanAt(
  prepared: PreparedContext,
  symbol: string,
  setups: SetupRecordShape[],
  news: NewsRisk,
  index: number,
  opts: ScanOptions = {},
): Evaluation {
  // A per-instrument bar where one exists (gold publishes from 58), the common
  // bar of 62 everywhere else, and an explicit override when a caller asks.
  const threshold = opts.threshold ?? THRESHOLD_BY_SYMBOL[symbol] ?? DEFAULT_SCORE_THRESHOLD;
  const ctx = buildContextAt(prepared, symbol, index, news);
  const verdicts: SetupVerdict[] = [];
  const fired: SignalCandidate[] = [];

  if (!ctx) return { symbol, fired, verdicts, context: null };

  const entryCandles = prepared.entry.candles;
  const bar = entryCandles[index];
  const digits = digitsFor(symbol);
  const atr = ctx.entry.atr;
  const spread = costsFor(symbol).spread;

  for (const setup of setups) {
    const reasons: string[] = [];
    const reject = (why: string) => verdicts.push({ setup_key: setup.setup_key, name: setup.name, passed: false, reject: why, reasons });

    if (!setupAppliesTo(setup, symbol)) {
      reject("Disabled for this instrument");
      continue;
    }

    // ── Filters every signal must pass ──
    if (ctx.news.risk) {
      reject("High-impact news inside the window");
      continue;
    }
    if (opts.openSymbols?.has(symbol)) {
      reject("A signal on this instrument is already open");
      continue;
    }
    if (atr == null) {
      reject("ATR is unavailable");
      continue;
    }
    if (spread > atr * MAX_SPREAD_ATR_PCT) {
      reject(`Spread is above ${(MAX_SPREAD_ATR_PCT * 100).toFixed(0)}% of ATR`);
      continue;
    }
    if (!setup.rules.sessions.includes(ctx.session.name)) {
      reject(`${ctx.session.label} is not a session this setup trades`);
      continue;
    }
    if (!setup.rules.volatility.includes(ctx.volatility.regime)) {
      reject(`Volatility is ${ctx.volatility.regime}, which this setup does not take`);
      continue;
    }

    // ── Which directions the context permits ──
    const directions: ("buy" | "sell")[] = [];
    if (setup.rules.direction !== "short" && ctx.bias.state === "up") directions.push("buy");
    if (setup.rules.direction !== "long" && ctx.bias.state === "down") directions.push("sell");

    if (!directions.length) {
      reject("The higher-timeframe trend does not agree with this setup");
      continue;
    }

    let produced: SignalCandidate | null = null;
    let lastReject = "No trigger on this candle";

    for (const direction of directions) {
      if (setup.rules.require_htf_alignment) {
        const trendOk = direction === "buy" ? ctx.trend.state === "up" : ctx.trend.state === "down";
        if (!trendOk) {
          lastReject = "The 1-hour trend does not agree";
          continue;
        }
      }

      const trigger = evaluateTrigger(setup, ctx, prepared.entry, index, direction);
      if (!trigger.ok) {
        lastReject = trigger.note;
        continue;
      }

      // ── Stop and target ──
      const multiple = opts.atrMultipleOverride ?? setup.rules.stop.atr_multiple ?? 1.5;
      const stop = direction === "buy" ? trigger.invalidation - multiple * atr : trigger.invalidation + multiple * atr;
      const entryPrice = bar.c;
      const risk = Math.abs(entryPrice - stop);
      if (!(risk > 0)) {
        lastReject = "The invalidation point is too close to price";
        continue;
      }

      const ahead = levelsAhead(ctx, direction);
      if (!ahead.length) {
        lastReject = "There is no key level ahead to target";
        continue;
      }

      // The target is the nearest key level that can actually pay for the risk.
      // A level sitting closer than the minimum reward-to-risk is not a target —
      // the setup is rejected only when nothing ahead can reach the minimum.
      const needed = risk * setup.min_rr;
      const targetPrice = ahead.find((p) => Math.abs(p - entryPrice) >= needed) ?? null;
      if (targetPrice == null) {
        lastReject = `No key level ahead reaches the ${setup.min_rr}R minimum`;
        continue;
      }

      const reward = Math.abs(targetPrice - entryPrice);
      const rr = Number((reward / risk).toFixed(2));

      const scored = scoreSignal(ctx, direction, rr, targetPrice, atr);
      const signalReasons = [...trigger.reasons, `${ctx.bias.timeframe} bias is ${ctx.bias.state}, ${ctx.trend.timeframe} trend is ${ctx.trend.state}`];

      produced = {
        signal_key: `${symbol}:${setup.setup_key}:${direction}:${bar.t}`,
        symbol,
        name: nameFor(symbol),
        setup_key: setup.setup_key,
        setup_name: setup.name,
        mode: setup.mode,
        direction,
        entry_price: Number(entryPrice.toFixed(digits)),
        invalidation: Number(stop.toFixed(digits)),
        targets: [{ label: "Next key level", price: Number(targetPrice.toFixed(digits)), rr }],
        target_price: Number(targetPrice.toFixed(digits)),
        rr,
        risk_distance: Number(risk.toFixed(digits)),
        atr: Number(atr.toFixed(digits)),
        score: scored.total,
        score_parts: scored.parts,
        reasons: signalReasons,
        trigger_note: trigger.note,
        session: ctx.session.name,
        volatility: ctx.volatility.regime,
        trend_bias: ctx.bias.state,
        trend_filter: ctx.trend.state,
        digits,
        context: ctx,
        fired_at: new Date(bar.t).toISOString(),
      };
      break;
    }

    if (!produced) {
      reject(lastReject);
      continue;
    }

    if (produced.score < threshold) {
      verdicts.push({
        setup_key: setup.setup_key,
        name: setup.name,
        passed: false,
        reject: `Scored ${produced.score}, below the ${threshold} threshold`,
        reasons: produced.reasons,
      });
      continue;
    }

    verdicts.push({ setup_key: setup.setup_key, name: setup.name, passed: true, reject: null, reasons: produced.reasons });
    fired.push(produced);
  }

  return { symbol, fired, verdicts, context: ctx };
}

// The live scan: evaluate at the most recent closed bar.
export function scanSymbol(
  prepared: PreparedContext,
  symbol: string,
  setups: SetupRecordShape[],
  news: NewsRisk,
  opts: ScanOptions = {},
): Evaluation {
  return scanAt(prepared, symbol, setups, news, prepared.entry.candles.length - 1, opts);
}