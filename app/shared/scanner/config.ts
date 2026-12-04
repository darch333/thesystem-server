// The scanner's configuration, in one place.
//
// The board, the timeframes, the thresholds and the broker-cost assumptions all
// live here, so changing the instrument list is a config change and never a code
// change. Nothing downstream hard-codes an instrument or a number.

export type InstrumentClass = "metal" | "index" | "crypto";

export interface ScannerSymbol {
  symbol: string;
  name: string;
  digits: number;
  klass: InstrumentClass;
  assetType: string;
}

// The board. Edit this list to change what the scanner watches.
export const SCANNER_SYMBOLS: ScannerSymbol[] = [
  {
    symbol: "XAUUSD",
    name: "Gold",
    digits: 2,
    klass: "metal",
    assetType: "Gold spot (USD)",
  },
  {
    symbol: "NAS100",
    name: "Nasdaq 100",
    digits: 2,
    klass: "index",
    assetType: "Nasdaq 100 cash index",
  },
  {
    symbol: "BTCUSD",
    name: "Bitcoin",
    digits: 2,
    klass: "crypto",
    assetType: "Bitcoin spot (USD)",
  },
];

export const SYMBOLS: string[] = SCANNER_SYMBOLS.map((s) => s.symbol);

export const symbolConfig = (symbol: string): ScannerSymbol | null =>
  SCANNER_SYMBOLS.find((s) => s.symbol === symbol) || null;

export const digitsFor = (symbol: string): number => symbolConfig(symbol)?.digits ?? 2;

export const nameFor = (symbol: string): string => symbolConfig(symbol)?.name ?? symbol;

// ── Timeframes ─────────────────────────────────────────────────────────────
// Entry is where the setup triggers, trend is the filter it must agree with,
// bias is the higher timeframe it must sit inside, and levels is where the key
// levels come from.
export const ENTRY_TF = "M15";
export const TREND_TF = "H1";
export const BIAS_TF = "H4";
export const LEVELS_TF = "D1";

export const SCANNER_TIMEFRAMES: string[] = [LEVELS_TF, BIAS_TF, TREND_TF, ENTRY_TF];

// How far back each timeframe is backfilled on a cold start. The entry
// timeframe is capped by the free source at 60 days of 15-minute bars — no
// keyless feed publishes more — so that is what is asked for and what the Data
// Health page reports. The higher frames carry six months and more.
export const HISTORY_DAYS: Record<string, number> = { M15: 60, H1: 200, H4: 200, D1: 400 };

// ── Thresholds ─────────────────────────────────────────────────────────────
export const MIN_SCORE = 62; // a signal is published only at or above this
export const MIN_RR = 1.5; // minimum reward:risk to the next key level
// Gold's softer bar. It is the instrument members act on and its intraday
// structure argues with its daily read more often, so it is allowed to publish
// four points lower — never lower than this.
export const THRESHOLD_BY_SYMBOL: Record<string, number> = { XAUUSD: 58 };
export const MAX_SPREAD_ATR_PCT = 0.15; // spread must sit under 15% of ATR
export const STALE_PERIODS = 2; // bars old before a symbol is stale
export const MAX_ATR_DISTANCE = 5; // a bar this far from the prior close is rejected
export const NEWS_WINDOW_MIN = 30; // high-impact news within ±30 minutes

// ── Broker cost assumptions ────────────────────────────────────────────────
// The free feed publishes no bid or ask, so there is no live spread to read and
// none is invented. These are stated assumptions in price units, used by the
// spread filter and the backtester so costs are never treated as zero. The UI
// labels them as assumptions, never as market data.
export const COSTS: Record<string, { spread: number; slippage: number }> = {
  XAUUSD: { spread: 0.2, slippage: 0.05 },
  NAS100: { spread: 1.0, slippage: 0.5 },
  BTCUSD: { spread: 6.0, slippage: 2.0 },
};

export const costsFor = (symbol: string): { spread: number; slippage: number } =>
  COSTS[symbol] || { spread: 0, slippage: 0 };

// ── Scoring weights (these total 100) ──────────────────────────────────────
export const SCORE_WEIGHTS = {
  trend_alignment: 25,
  level_proximity: 20,
  rsi_position: 15,
  volatility: 10,
  session: 10,
  risk_reward: 20,
};

// The score a signal must reach before it is published. Configurable per run.
export const DEFAULT_SCORE_THRESHOLD = MIN_SCORE;