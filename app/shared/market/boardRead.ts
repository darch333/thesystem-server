// Reading a series for the scanner.
//
// The playbook scanner used to ask the store for ONE unordered page of chunks
// per instrument and sort it by timeframe afterwards. On a series holding a
// thousand chunks that page is an arbitrary slice of the store: whole
// timeframes came back empty (gold with no daily candles, Nasdaq with no daily
// or 4-hour ones) and the scan skipped the instrument on every pass.
//
// A read here is per instrument AND per timeframe: that timeframe only, newest
// chunks first, walked page by page until the series holds enough bars for its
// calculations or the store runs out. What the scanner reads therefore no longer
// depends on which chunks happened to land in a single page.

import type { Candle } from "./types.ts";
import { isBarReadable, isExcludedRecord, isOnBrokerGrid } from "./timeframes.ts";
import { unpackBars, putBarPreferReal } from "./store.ts";
import { dropOtherClockCopies, dropRestampedCopies } from "./copyBlocks.ts";
import { pruneClosedBars } from "./prune.ts";

const PAGE = 200;
const PAGE_MAX = 12;

// Bars each timeframe needs for the calculations the playbook runs — a 200-period
// average plus every lookback above it.
export const SCANNER_BARS: Record<string, number> = {
  D1: 260,
  H4: 400,
  H1: 600,
  M30: 700,
  M15: 900,
  M5: 1200,
  M1: 1500,
};

export const barsNeeded = (tf: string): number => SCANNER_BARS[tf] || 600;

// The broker stamps its daily bucket at its own midnight, which is 21:00 UTC
// under +3h and 22:00 UTC under +2h. A plain-UTC (00:00) daily stamp is the copy
// an older writer left behind. The rule lives in one place — the shared reader
// guard — so the board and the chart can never disagree about a daily bar.
//
// Both broker offsets count as the broker grid here, exactly as the chart
// reader's fallback does: a daily series written under the broker's summer
// clock is still the broker's own grid, and testing only today's offset would
// hand the whole series to the plain-UTC branch below.
const DAY_MS = 86_400_000;

export const onBrokerDailyGrid = (t: number): boolean => isOnBrokerGrid(t, "D1");
const onUtcDailyGrid = (t: number): boolean => t % DAY_MS === 0;

export type DailyGrid = "broker_21utc" | "utc_00";

export interface DailyGridPick {
  candles: Candle[];
  grid: DailyGrid | null;
  dropped: number;
}

// One daily candle per day, on ONE grid.
//
// The broker's own daily boundary is its server midnight (21:00 UTC) and that is
// the grid the broker writes; the plain-UTC stamps beside it are copies from an
// older, mis-calibrated writer. So the broker grid is kept where the series has
// it, and a series with no broker-grid daily at all keeps its UTC grid rather
// than serving nothing. Nothing is deleted: the other grid is simply not read.
export function selectDailyGrid(candles: Candle[]): DailyGridPick {
  if (!candles.length) return { candles: [], grid: null, dropped: 0 };
  const broker = candles.filter((c) => onBrokerDailyGrid(c.t));
  if (broker.length) {
    return { candles: broker, grid: "broker_21utc", dropped: candles.length - broker.length };
  }
  const utc = candles.filter((c) => onUtcDailyGrid(c.t));
  return { candles: utc, grid: "utc_00", dropped: candles.length - utc.length };
}

export interface BoardSeries {
  symbol: string;
  timeframe: string;
  candles: Candle[];
  chunks: number;
  pages: number;
  bars: number;
  newest: number | null;
  oldest: number | null;
  daily_grid: DailyGrid | null;
  daily_dropped: number;
  wanted: number;
}

// One series, read the way the scanner needs it: newest chunks first, page by
// page, until this timeframe has the bars its calculations need.
export async function readSeriesForScanner(
  base44: any,
  symbol: string,
  timeframe: string,
  opts: { bars?: number; trace?: boolean } = {},
): Promise<BoardSeries> {
  const wanted = opts.bars ?? barsNeeded(timeframe);
  const byTime = new Map<number, Candle>();
  let cursor: string | undefined;
  let pages = 0;
  let chunks = 0;

  for (;;) {
    const res = await base44.asServiceRole.entities.MarketCandle.filter(
      { symbol, timeframe },
      { limit: PAGE, sort: "-key", cursor, fields: ["key", "bars", "source"] },
    ).catch(() => null);
    const items: any[] = (res?.items ?? res ?? []) as any[];
    if (!items.length) break;
    pages += 1;

    for (const rec of items) {
      chunks += 1;
      // A provider-written 4-hour or daily record is never served: those frames
      // are broker-sourced only.
      if (isExcludedRecord(timeframe, rec.source, symbol)) continue;
      let bars: Candle[] = [];
      try {
        bars = unpackBars(rec.bars);
      } catch {
        continue;
      }
      for (const b of bars) {
        // The shared read guard: the current clock's grid, with the broker's
        // other summer-time grid as the fallback. A bar off every broker clock
        // is a copy an older writer left behind and is never served.
        if (!isBarReadable(b.t, timeframe, rec.source, symbol)) continue;
        putBarPreferReal(byTime, b);
      }
    }

    cursor = (res as any)?.next_cursor;
    // Enough bars in hand: the calculations have their history.
    if (byTime.size >= wanted) break;
    if (!cursor || pages >= PAGE_MAX) break;
  }

  const all = [...byTime.values()].sort((a, b) => a.t - b.t);
  // One candle per slot across the broker's two clocks, then the same clean-up
  // every other reader applies: re-stamped copy blocks collapsed, and bars the
  // market never traded dropped.
  const clean = pruneClosedBars(symbol, dropRestampedCopies(dropOtherClockCopies(all, timeframe)), timeframe);
  const picked = timeframe === "D1" ? selectDailyGrid(clean) : { candles: clean, grid: null as DailyGrid | null, dropped: 0 };

  return {
    symbol,
    timeframe,
    candles: picked.candles,
    chunks,
    pages,
    bars: picked.candles.length,
    newest: picked.candles.length ? picked.candles[picked.candles.length - 1].t : null,
    oldest: picked.candles.length ? picked.candles[0].t : null,
    daily_grid: picked.grid,
    daily_dropped: picked.dropped,
    wanted,
  };
}