// The system's internal instrument registry.
//
// The rest of the engine only ever names an instrument by its internal symbol.
// A provider translates that into whatever it calls the instrument — which is
// why a broker writing "XAUUSD.sc" later changes nothing outside its adapter.

import type { Instrument } from "./types.ts";

// The board the engine scans. Three instruments, deliberately: gold, the
// Nasdaq and bitcoin are the ones the desk actually trades, and a short list is
// what keeps every pass fast enough to finish.
export const INSTRUMENTS: Instrument[] = [
  { symbol: "XAUUSD", name: "Gold", klass: "metal", digits: 2, base: "XAU", quote: "USD" },
  { symbol: "NAS100", name: "Nasdaq 100", klass: "index", digits: 1, base: "", quote: "USD" },
  { symbol: "BTCUSD", name: "Bitcoin", klass: "crypto", digits: 1, base: "BTC", quote: "USD" },
];

const BY_SYMBOL: Record<string, Instrument> = {};
INSTRUMENTS.forEach((i) => {
  BY_SYMBOL[i.symbol] = i;
});

export const instrument = (symbol: string): Instrument =>
  BY_SYMBOL[symbol] || { symbol, name: symbol, klass: "fx", digits: 5, base: "", quote: "" };

export const digitsFor = (symbol: string): number => instrument(symbol).digits;

export const symbols = (): string[] => INSTRUMENTS.map((i) => i.symbol);

// The default board — the full tradeable universe the engine scans. Adding an
// instrument to the registry above is all it takes to put it on the board.
export const DEFAULT_SYMBOLS = INSTRUMENTS.map((i) => i.symbol);