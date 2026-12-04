// Cross-market context registry.
//
// These instruments are not traded by the system and are never scanned for
// BUY/SELL setups. They describe the environment a trade happens in — the dollar,
// the cost of money, crude, and volatility — and they inform a setup's context
// without ever becoming a signal of their own.
//
// Everything downstream names them by the internal symbol below. The provider
// decides what it calls them, so the future StarTrader adapter changes only its own
// mapping and nothing in the intelligence engine.

export type ContextClass = "index" | "yield" | "commodity" | "volatility";

export interface ContextInstrument {
  symbol: string; // internal symbol — the key everything else uses
  name: string;
  klass: ContextClass;
  digits: number;
  // What the series actually is at the source. Never presented as something it
  // is not — a yield index is not a bond price, and a 13-week bill is not a
  // 2-year note.
  assetType: string;
  note?: string;
}

export const CONTEXT_INSTRUMENTS: ContextInstrument[] = [
  {
    symbol: "DXY",
    name: "US Dollar Index",
    klass: "index",
    digits: 3,
    assetType: "ICE US Dollar Index",
  },
  {
    symbol: "US10Y",
    name: "US 10-Year Treasury Yield",
    klass: "yield",
    digits: 3,
    assetType: "CBOE 10-Year Treasury Note Yield",
    note: "Quoted as the yield itself, in percent.",
  },
  {
    symbol: "US13W",
    name: "13-Week US Treasury Bill Yield",
    klass: "yield",
    digits: 3,
    assetType: "CBOE 13-Week Treasury Bill Yield",
    note: "Short-term rate proxy. This is the 13-week Treasury bill, not the 2-year note, and it is never labelled US2Y.",
  },
  {
    symbol: "OIL",
    name: "WTI Crude Oil",
    klass: "commodity",
    digits: 2,
    assetType: "NYMEX WTI Crude Oil Futures, front month",
  },
  {
    symbol: "VIX",
    name: "CBOE Volatility Index",
    klass: "volatility",
    digits: 2,
    assetType: "CBOE Volatility Index",
  },
];

const BY_SYMBOL: Record<string, ContextInstrument> = {};
CONTEXT_INSTRUMENTS.forEach((c) => {
  BY_SYMBOL[c.symbol] = c;
});

export const CONTEXT_SYMBOLS: string[] = CONTEXT_INSTRUMENTS.map((c) => c.symbol);

export const isContextSymbol = (symbol: string): boolean => Boolean(BY_SYMBOL[symbol]);

export const contextInstrument = (symbol: string): ContextInstrument | null => BY_SYMBOL[symbol] || null;