// The market layer — the shapes everything else speaks.
//
// Nothing in here knows which provider the data came from. A candle from the
// temporary provider and a candle from StarTrader are the same object, which is
// what lets the whole intelligence engine stay provider-independent.

export interface Candle {
  t: number; // bar open time, epoch ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null; // null when the source does not publish volume — never invented
}

export interface SeriesQuality {
  status: "ok" | "degraded" | "stale";
  score: number; // 0-100
  issues: string[];
  bars: number;
  missing: number;
  duplicates: number;
  invalid: number;
  ageMs: number;
}

export interface RawSeries {
  symbol: string; // internal symbol
  timeframe: string; // M1 M5 M15 M30 H1 H4 D1 W1
  candles: Candle[];
  source: string; // provider id
  sourceLabel: string; // what the UI shows
  delayed: boolean;
  fetchedAt: number;
}

export interface Series extends RawSeries {
  quality: SeriesQuality;
}

export interface Quote {
  symbol: string;
  price: number;
  bid: number | null;
  ask: number | null;
  time: number;
  source: string;
}

export type InstrumentClass = "fx" | "metal" | "index" | "crypto";

export interface Instrument {
  symbol: string;
  name: string;
  klass: InstrumentClass;
  digits: number;
  base: string; // currency on the left ("" for indices)
  quote: string; // currency on the right ("" for indices)
}

export interface ProviderCapabilities {
  bidAsk: boolean;
  spread: boolean;
  volume: boolean;
  tickVolume: boolean;
  realtime: boolean;
  delayed: boolean;
}

export interface MarketDataProvider {
  id: string;
  label: string;
  capabilities: ProviderCapabilities;
  supports(symbol: string, timeframe: string): boolean;
  fetchSeries(symbol: string, timeframe: string, limit?: number): Promise<RawSeries | null>;
  // Only the bars that opened at or after `sinceMs`. This is what makes a
  // refresh cost one small request instead of a full re-download. Optional: a
  // provider without it is asked for its full range instead.
  fetchSince?(symbol: string, timeframe: string, sinceMs: number, untilMs?: number): Promise<RawSeries | null>;
  fetchQuote?(symbol: string): Promise<Quote | null>;
  // Metadata only, and deliberately provider-owned: what this feed calls the
  // instrument, and what the series actually is at the source. The engine never
  // reads either to make a decision — they exist so the UI can be honest about
  // the difference between this feed and a broker's spot instrument.
  // A source that serves finished history only, never the live edge. The
  // scanner's warm refreshes must not spend its quota — the live quote feed
  // keeps those series current instead.
  backfillOnly?: boolean;
  symbolFor?(symbol: string): string | null;
  assetTypeFor?(symbol: string): string | null;
}