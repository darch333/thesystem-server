// Bars the market never traded, dropped on the read as well as the write.
//
// A bar stamped entirely inside a closed window was invented by an early
// quote fold (before the calendar gate existed) or copied by a
// mis-calibrated writer. It looks like a candle but no member could have
// traded it, and a stretch of them reads as a dead dotted line across the
// chart. A bar that straddles a reopen (shut at its open, trading by its
// close) keeps its seat: the session it contains is real. Daily and weekly
// bars are left alone — a Sunday daily bar legitimately holds the
// post-open session. Crypto never closes, so it is exempt.
//
// Shared by the live feed's write path and the stored read, so every
// consumer of the series sees the same bars.

import type { Candle } from "./types.ts";
import { tfMs } from "./timeframes.ts";
import { isCryptoSymbol, isMarketClosedAt } from "./hours.ts";

export function pruneClosedBars(symbol: string, candles: Candle[], tf: string): Candle[] {
  if (isCryptoSymbol(symbol) || tf === "D1" || tf === "W1") return candles;
  const ms = tfMs(tf);
  return candles.filter((c) => {
    const end = c.t + ms - 1;
    return !(isMarketClosedAt(symbol, c.t) && isMarketClosedAt(symbol, end));
  });
}