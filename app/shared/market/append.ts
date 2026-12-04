// Append-window chunking, shared by the deep backfill and the on-demand
// older-history reads.
//
// Chunk keys are anchored by their first bar's open time, so a window appended
// at either end of a series is written as its own set of chunk records and
// only the anchor chunk at that edge is rewritten. (Re-chunking the whole
// series on every extension would shift every chunk key and duplicate the
// entire series in storage.)
import { keyOf } from "./feed.ts";
import { packBars, unpackBars } from "./store.ts";
import { isValidCandle } from "./quality.ts";
import { getBrokerClockOffset } from "../fxrelayer/clock.ts";

export interface AppendCandle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
}

const CHUNK_BARS = 200;
// A merged anchor chunk (the stored chunk at the window's edge plus the new
// bars) is only rewritten whole while it stays small; past this it is split
// back into 200-bar chunks, so one record never grows unbounded.
const MERGE_CAP = 500;

function makeRecord(
  symbol: string,
  timeframe: string,
  slice: AppendCandle[],
  metaInfo: { source: string; sourceLabel: string; failedOverFrom: string | null; assetType: string | null },
) {
  return {
    key: keyOf(symbol, timeframe, slice[0].t),
    symbol,
    timeframe,
    role: "tradeable",
    source: metaInfo.source,
    source_label: metaInfo.sourceLabel,
    failover_from: metaInfo.failedOverFrom,
    asset_type: metaInfo.assetType,
    bars: packBars(slice),
    bar_count: slice.length,
    first_time: new Date(slice[0].t).toISOString(),
    last_time: new Date(slice[slice.length - 1].t).toISOString(),
    last_bar_ms: slice[slice.length - 1].t,
  };
}

// THE RECENT EDGE — write only the bars that are NEWER than the series' newest
// stored bar, each block keyed by its own first new bar.
//
// The stale-edge refresh used to merge the whole fetched window into the newest
// chunk and rewrite all of it. That window's first bar moves every run, so every
// sweep invented a brand-new set of chunk keys for days of bars the store
// already held, and only the one chunk it replaced was removed: one busy
// instrument reached five thousand chunk rows, all covering the same few days.
// The backfill then died reading them (a killed worker, reported as a 500).
// Appending forward keeps the anchor stable — the next run starts exactly where
// this one finished — so a sweep adds a block and copies nothing.
export function appendNewer(
  symbol: string,
  timeframe: string,
  fetched: AppendCandle[],
  lastStoredMs: number,
  metaInfo: { source: string; sourceLabel: string; failedOverFrom: string | null; assetType: string | null },
): { records: any[] } {
  const fresh = (fetched || [])
    .filter((c) => Number.isFinite(c.t) && c.t > lastStoredMs)
    .sort((a, b) => a.t - b.t);
  const records: any[] = [];
  for (let i = 0; i < fresh.length; i += CHUNK_BARS) {
    records.push(makeRecord(symbol, timeframe, fresh.slice(i, i + CHUNK_BARS), metaInfo));
  }
  return { records };
}

export function appendRecords(
  symbol: string,
  timeframe: string,
  fetched: AppendCandle[],
  anchor: any | null,
  metaInfo: { source: string; sourceLabel: string; failedOverFrom: string | null; assetType: string | null },
): { records: any[]; deleteKeys: string[] } {
  const records: any[] = [];
  const deleteKeys: string[] = [];
  const toRecord = (slice: AppendCandle[]) => makeRecord(symbol, timeframe, slice, metaInfo);

  // Malformed bars fetched from a provider are rejected here, before they can
  // be packed into a chunk record — the store never receives one.
  // The grid guard: a bar whose true-UTC stamp is not exactly on the
  // timeframe's broker grid is never stored. A stamp the broker produced off
  // its own grid is a misaligned page, and storing it writes a shifted block
  // that duplicates candles the series already holds. Weekly and monthly
  // frames are calendar-anchored, not epoch-multiples, so they are exempt.
  const gridStepSec: Record<string, number> = { M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400 };
  const gridStepMs = (gridStepSec[timeframe] || 0) * 1000;
  const gridOffset = getBrokerClockOffset();
  if (gridStepMs && gridOffset != null) {
    const before = fetched.length;
    fetched = fetched.filter((c) => (Number(c.t) + gridOffset) % gridStepMs === 0);
    if (fetched.length < before) {
      console.log(`[append] grid guard: dropped ${before - fetched.length}/${before} off-grid bars for ${symbol}:${timeframe}`);
    }
  }
  // Definitions A and E, at the door: a bar whose high is below its low, whose
  // open or close sits outside its range, or whose numbers are not finite is
  // refused before it can be packed. (The grid test above already enforces A's
  // alignment on the calibrated clock; this is the rest of E.)
  const sane = (c: AppendCandle) => {
    const nums = [c.o, c.h, c.l, c.c].every((v) => Number.isFinite(v));
    if (!nums) return false;
    if (!(c.h >= c.l)) return false;
    if (c.o > c.h || c.o < c.l || c.c > c.h || c.c < c.l) return false;
    return true;
  };
  let extra = fetched.filter(isValidCandle);
  const saneCount = extra.length;
  extra = extra.filter(sane);
  if (extra.length < saneCount) {
    console.log(`[append] refused ${saneCount - extra.length}/${saneCount} impossible bars for ${symbol}:${timeframe}`);
  }
  if (anchor) {
    const anchorBars: AppendCandle[] = (() => {
      try { return unpackBars(anchor.bars); } catch { return []; }
    })();
    const byTime = new Map<number, AppendCandle>();
    anchorBars.forEach((c) => byTime.set(c.t, c));
    extra.forEach((c) => byTime.set(c.t, c));
    const merged = [...byTime.values()].sort((a, b) => a.t - b.t);
    if (merged.length <= MERGE_CAP) {
      const head = merged.slice(0, CHUNK_BARS);
      const record = toRecord(head);
      // An unchanged anchor is never rewritten.
      if (record.bars !== anchor.bars) records.push(record);
      for (let i = CHUNK_BARS; i < merged.length; i += CHUNK_BARS) {
        records.push(toRecord(merged.slice(i, i + CHUNK_BARS)));
      }
      if (record.key !== anchor.key) deleteKeys.push(anchor.key);
      return { records, deleteKeys };
    }
    extra = merged;
    deleteKeys.push(anchor.key);
  }
  for (let i = 0; i < extra.length; i += CHUNK_BARS) {
    records.push(toRecord(extra.slice(i, i + CHUNK_BARS)));
  }
  return { records, deleteKeys };
}