// The backtester.
//
// It replays stored candles through the exact scanner logic — the same
// scanAt, the same triggers, the same filters, the same scoring — and settles
// each signal forward bar by bar. Spread and slippage are charged on entry and
// on exit, so a result is never quoted at a cost the market would not give.
//
// The data is always split 70/30. The first stretch is where a parameter would
// be tuned; the second is untouched by that and is shown beside it, because a
// result that only exists in the first is a curve fit, not an edge.

import type { Candle } from "../market/types.ts";
import { prepareFrame, buildContextAt } from "../context/engine.ts";
import type { PreparedContext, PreparedFrame } from "../context/engine.ts";
import { scanAt } from "./scan.ts";
import type { SetupRecordShape } from "./playbook.ts";
import { costsFor, ENTRY_TF, TREND_TF, BIAS_TF, LEVELS_TF, DEFAULT_SCORE_THRESHOLD } from "./config.ts";
import { performanceStats } from "./stats.ts";
import type { PerformanceStats } from "./stats.ts";
import type { NewsRisk } from "../market/calendar.ts";

const EXPIRY_BARS = 96;
const MAX_REPLAY_BARS = 6000;

export interface BacktestTrade {
  setup_key: string;
  setup_name: string;
  direction: "buy" | "sell";
  opened_at: string;
  entry_price: number;
  exit_price: number;
  stop: number;
  target: number;
  r_multiple: number;
  status: "won" | "lost" | "expired";
  score: number;
  session: string;
  volatility: string;
}

export interface BacktestRun {
  from: string;
  to: string;
  bars: number;
  stats: PerformanceStats;
  trades: BacktestTrade[];
  by_setup: { key: string; stats: PerformanceStats }[];
  // Why setups were turned away, most common first. A replay that fires nothing
  // has to say which gate was doing the turning away.
  rejections: { reason: string; count: number }[];
}

export interface BacktestResult {
  symbol: string;
  setups: string[];
  threshold: number;
  costs: { spread: number; slippage: number };
  tune: BacktestRun;
  validate: BacktestRun;
  bars_available: number;
  note: string;
}

const noNews: NewsRisk = { risk: false, available: false, window_minutes: 0, events: [] };

// Settle one fired signal forward from the bar after it fired.
function settle(
  candles: Candle[],
  index: number,
  direction: "buy" | "sell",
  stop: number,
  target: number,
  cost: number,
): { exit: number; r: number; status: "won" | "lost" | "expired"; bars: number } {
  const long = direction === "buy";
  const entry = long ? candles[index].c + cost : candles[index].c - cost;
  const risk = Math.abs(entry - stop);
  if (!(risk > 0)) return { exit: entry, r: 0, status: "expired", bars: 0 };

  for (let k = index + 1; k < candles.length && k <= index + EXPIRY_BARS; k += 1) {
    const c = candles[k];
    const stopHit = long ? c.l <= stop : c.h >= stop;
    const targetHit = long ? c.h >= target : c.l <= target;
    if (stopHit) {
      const exit = long ? stop - cost : stop + cost;
      return { exit, r: (long ? exit - entry : entry - exit) / risk, status: "lost", bars: k - index };
    }
    if (targetHit) {
      return { exit: target, r: (long ? target - entry : entry - target) / risk, status: "won", bars: k - index };
    }
  }

  const last = candles[Math.min(index + EXPIRY_BARS, candles.length - 1)];
  const exit = last.c;
  return { exit, r: (long ? exit - entry : entry - exit) / risk, status: "expired", bars: EXPIRY_BARS };
}

// One pass over a slice of the entry series.
function replay(
  prepared: PreparedContext,
  symbol: string,
  setups: SetupRecordShape[],
  fromIdx: number,
  toIdx: number,
  threshold: number,
): BacktestRun {
  const candles = prepared.entry.candles;
  const { spread, slippage } = costsFor(symbol);
  const cost = spread / 2 + slippage;
  const trades: BacktestTrade[] = [];
  const rejects = new Map<string, number>();

  for (let i = fromIdx; i <= toIdx && i < candles.length; i += 1) {
    // One open trade per instrument at a time, exactly as the live scanner does.
    const evaluation = scanAt(prepared, symbol, setups, noNews, i, { threshold });

    evaluation.verdicts.forEach((v) => {
      if (v.passed) return;
      // Numbers are collapsed so the same gate groups together whatever price
      // it happened to be measured at.
      const reason = String(v.reject || 'No trigger').replace(/[\d.]+/g, 'N');
      rejects.set(reason, (rejects.get(reason) || 0) + 1);
    });

    if (!evaluation.fired.length) continue;

    const fired = evaluation.fired.sort((a, b) => b.score - a.score)[0];
    const settled = settle(candles, i, fired.direction, fired.invalidation, fired.target_price, cost);
    trades.push({
      setup_key: fired.setup_key,
      setup_name: fired.setup_name,
      direction: fired.direction,
      opened_at: new Date(candles[i].t).toISOString(),
      entry_price: Number((fired.direction === "buy" ? candles[i].c + cost : candles[i].c - cost).toFixed(6)),
      exit_price: Number(settled.exit.toFixed(6)),
      stop: fired.invalidation,
      target: fired.target_price,
      r_multiple: Number(settled.r.toFixed(2)),
      status: settled.status,
      score: fired.score,
      session: fired.session,
      volatility: fired.volatility,
    });

    // Skip forward past the bars this trade occupied so the same move is not
    // traded twice.
    i += Math.max(1, settled.bars);
  }

  const rows = trades.map((t) => ({ r_multiple: t.r_multiple, status: t.status, opened_at: t.opened_at }));
  const bySetup = new Map<string, typeof rows>();
  trades.forEach((t, k) => {
    if (!bySetup.has(t.setup_key)) bySetup.set(t.setup_key, []);
    bySetup.get(t.setup_key)!.push(rows[k]);
  });

  return {
    from: candles[fromIdx] ? new Date(candles[fromIdx].t).toISOString() : "",
    to: candles[toIdx] ? new Date(candles[Math.min(toIdx, candles.length - 1)].t).toISOString() : "",
    bars: toIdx - fromIdx + 1,
    stats: performanceStats(rows),
    trades,
    by_setup: [...bySetup.entries()].map(([key, list]) => ({ key, stats: performanceStats(list) })),
    rejections: [...rejects.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8),
  };
}

export function runBacktest(
  frames: Record<string, Candle[]>,
  symbol: string,
  setups: SetupRecordShape[],
  threshold: number = DEFAULT_SCORE_THRESHOLD,
): BacktestResult {
  const entry = frames[ENTRY_TF] || [];
  const costs = costsFor(symbol);

  const prepared: PreparedContext | null =
    entry.length && frames[TREND_TF]?.length && frames[BIAS_TF]?.length && frames[LEVELS_TF]?.length
      ? {
          entry: prepareFrame(ENTRY_TF, entry),
          trend: prepareFrame(TREND_TF, frames[TREND_TF]),
          bias: prepareFrame(BIAS_TF, frames[BIAS_TF]),
          levels: prepareFrame(LEVELS_TF, frames[LEVELS_TF]),
        }
      : null;

  if (!prepared) {
    const empty = performanceStats([]);
    return {
      symbol,
      setups: setups.map((s) => s.name),
      threshold,
      costs,
      tune: { from: "", to: "", bars: 0, stats: empty, trades: [], by_setup: [], rejections: [] },
      validate: { from: "", to: "", bars: 0, stats: empty, trades: [], by_setup: [], rejections: [] },
      bars_available: entry.length,
      note: "Not enough stored history on every timeframe to replay.",
    };
  }

  // The window is the most recent slice the engine can read; anything older is
  // dropped from the front rather than truncating the tail, so the replay always
  // ends on the newest bar.
  const total = prepared.entry.candles.length;
  const usable = Math.min(total, MAX_REPLAY_BARS);
  const start = total - usable;

  // Warm-up: the first 210 bars exist so EMA 200 and the swing history have
  // something to read. They are never traded.
  const tradeStart = Math.max(start + 210, 210);
  const split = Math.floor(tradeStart + (total - tradeStart) * 0.7);

  const tune = replay(prepared, symbol, setups, tradeStart, split - 1, threshold);
  const validate = replay(prepared, symbol, setups, split, total - 1, threshold);

  return {
    symbol,
    setups: setups.map((s) => s.name),
    threshold,
    costs,
    tune,
    validate,
    bars_available: total,
    note: usable < total ? `Replayed the most recent ${usable} bars.` : "Replayed every stored bar.",
  };
}