// The setup playbook.
//
// Every setup the scanner can fire is a database record. The rules live in the
// record, not in this file — this file holds the shape of a rule, the seed used
// to create the first three, and the loader that reads them back.
//
// A setup also carries its own mode. A PAPER setup is evaluated and tracked but
// never published to members; only a setup promoted to LIVE can produce a
// signal anyone sees.

import { MIN_RR } from "./config.ts";

export type TriggerType = "pullback_ema" | "sweep_reversal" | "breakout_retest";
export type SetupMode = "paper" | "live";

export interface SetupTrigger {
  type: TriggerType;
  ema?: number;
  rsi?: number;
  // Pullback: RSI must have been below/above this and be turning back.
  rsi_long_below?: number;
  rsi_short_above?: number;
  // Sweep: how many candles price may spend beyond the level before closing back.
  sweep_within_candles?: number;
  // Sweep: how extreme RSI must be at the reversal.
  rsi_extreme_high?: number;
  rsi_extreme_low?: number;
  // Breakout: how many candles make the range that gets broken.
  breakout_lookback?: number;
  // Breakout: how close a retest must come to the broken level, in ATR.
  retest_tolerance_atr?: number;
  // Breakout: the bar that breaks must be this much of the instrument's normal range.
  min_expansion?: number;
}

export interface SetupRules {
  direction: "both" | "long" | "short";
  require_htf_alignment: boolean;
  sessions: string[];
  volatility: string[];
  level_proximity_atr: number;
  trigger: SetupTrigger;
  stop: { method: "atr"; atr_multiple: number };
  target: { method: "next_level" };
}

export interface SetupRecordShape {
  setup_key: string;
  name: string;
  description: string;
  enabled: boolean;
  mode: SetupMode;
  min_rr: number;
  rules: SetupRules;
  disabled_symbols?: string[];
  protection_note?: string;
}

// The three seeded setups, exactly as specified. They are created on first run
// and are editable from the Playbook page afterwards — nothing here is consulted
// again once the records exist.
export const SEED_SETUPS: SetupRecordShape[] = [
  {
    setup_key: "trend_pullback",
    name: "Trend pullback",
    description:
      "Trend aligned on the 4-hour and 1-hour, price pulls back to the 15-minute EMA 20, and RSI 14 turns back from oversold (below 45) for longs or overbought (above 55) for shorts. Enter on the next candle close in the trend direction.",
    enabled: true,
    mode: "paper",
    min_rr: MIN_RR,
    rules: {
      direction: "both",
      require_htf_alignment: true,
      sessions: ["london", "overlap", "newyork"],
      volatility: ["normal", "expanded"],
      level_proximity_atr: 1.5,
      trigger: { type: "pullback_ema", ema: 20, rsi: 14, rsi_long_below: 45, rsi_short_above: 55 },
      stop: { method: "atr", atr_multiple: 1.5 },
      target: { method: "next_level" },
    },
  },
  {
    setup_key: "liquidity_sweep",
    name: "Liquidity sweep reversal",
    description:
      "Price takes the previous day's or the running session's high or low, closes back inside within three candles, and RSI sits at an extreme (above 65 or below 35). Enter on the reversal candle close.",
    enabled: true,
    mode: "paper",
    min_rr: MIN_RR,
    rules: {
      direction: "both",
      require_htf_alignment: true,
      sessions: ["london", "overlap", "newyork"],
      volatility: ["normal", "expanded"],
      level_proximity_atr: 2,
      trigger: {
        type: "sweep_reversal",
        sweep_within_candles: 3,
        rsi: 14,
        rsi_extreme_high: 65,
        rsi_extreme_low: 35,
      },
      stop: { method: "atr", atr_multiple: 1.5 },
      target: { method: "next_level" },
    },
  },
  {
    setup_key: "breakout_retest",
    name: "Breakout and retest",
    description:
      "A break of the 20-candle high or low on expanded volatility, then a retest of the broken level that holds. Enter on the candle that closes back in the breakout direction.",
    enabled: true,
    mode: "paper",
    min_rr: MIN_RR,
    rules: {
      direction: "both",
      require_htf_alignment: true,
      sessions: ["london", "overlap", "newyork"],
      volatility: ["expanded"],
      level_proximity_atr: 1,
      trigger: {
        type: "breakout_retest",
        breakout_lookback: 20,
        retest_tolerance_atr: 0.25,
        min_expansion: 1.2,
      },
      stop: { method: "atr", atr_multiple: 1.5 },
      target: { method: "next_level" },
    },
  },
];

export function normaliseSetup(row: any): SetupRecordShape {
  const rules = (row?.rules || {}) as SetupRules;
  return {
    setup_key: row.setup_key,
    name: row.name,
    description: row.description || "",
    enabled: row.enabled !== false,
    mode: row.mode === "live" ? "live" : "paper",
    min_rr: Number(row.min_rr) || MIN_RR,
    disabled_symbols: Array.isArray(row.disabled_symbols) ? row.disabled_symbols : [],
    protection_note: row.protection_note || "",
    rules: {
      direction: rules.direction || "both",
      require_htf_alignment: Boolean(rules.require_htf_alignment),
      sessions: Array.isArray(rules.sessions) && rules.sessions.length ? rules.sessions : ["london", "overlap", "newyork"],
      volatility: Array.isArray(rules.volatility) && rules.volatility.length ? rules.volatility : ["normal", "expanded"],
      level_proximity_atr: Number(rules.level_proximity_atr) || 1.5,
      trigger: rules.trigger || { type: "pullback_ema" },
      stop: rules.stop || { method: "atr", atr_multiple: 1.5 },
      target: rules.target || { method: "next_level" },
    },
  };
}

// Reads the playbook, creating the three seeded setups the first time it is
// asked. A setup disabled for a symbol by the auto-protection keeps its record
// and its history — it is filtered at scan time, never deleted.
//
// Callers that must not write anything (the scanner's dry run) pass
// { seed: false }: an empty playbook is then read as the three defaults without
// a single record being created, so the decision is the same while the store is
// left untouched. The default is unchanged, so every existing caller seeds
// exactly as it did before.
export async function loadSetups(
  base44: any,
  opts: { seed?: boolean } = {},
): Promise<SetupRecordShape[]> {
  const res = await base44.asServiceRole.entities.Setup.list({ limit: 100 });
  const items: any[] = res?.items || [];
  if (items.length) {
    return items
      .map(normaliseSetup)
      .filter((s) => s.setup_key)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  if (opts.seed === false) {
    return SEED_SETUPS.map(normaliseSetup).sort((a, b) => a.name.localeCompare(b.name));
  }

  await base44.asServiceRole.entities.Setup.bulkCreate(SEED_SETUPS);
  return SEED_SETUPS.map(normaliseSetup).sort((a, b) => a.name.localeCompare(b.name));
}

// A setup may fire on an instrument only when it is enabled, in a mode that
// permits firing, and not disabled for that instrument by auto-protection.
export function setupAppliesTo(setup: SetupRecordShape, symbol: string): boolean {
  if (!setup.enabled) return false;
  return !(setup.disabled_symbols || []).includes(symbol);
}