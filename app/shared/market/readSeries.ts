// The stored candle read, shared by every server-side consumer — the stored
// series endpoint and the live feed's deep load.
//
// Chunk keys do not bound their content: fold chunks are keyed by their first
// bar, repair and backfill chunks by their last, and chunks written by an
// older, mis-calibrated writer can carry a key far below the bars they hold.
// A read that assumes chunks are forward-contiguous in key order — or that
// stops walking once some later bar has been seen — silently skips later-key
// chunks holding the only correct copy of an earlier bar and serves the
// garbage that sorted first. The read therefore walks EVERY chunk from a
// generous anchor and arbitrates per bar:
//
//   1. off-grid copies are dropped, tested against the record's own writer's
//      grid (providers stamp plain UTC, the broker stamps broker time);
//   2. a fold placeholder (no volume) never overwrites a real bar;
//   3. a later-key chunk's copy wins — a chunk keyed by its last bar (the
//      repair/backfill convention) therefore outranks every chunk carrying
//      the same bar under a lower key;
//   4. re-stamped copy blocks are collapsed on the way out, earliest kept.
//
// The walk ends at the store's own pagination, never at a coverage guess —
// the cost of one series read stays at a few pages, and correctness stops
// depending on how neatly the writers happened to lay their chunks down.

import type { Candle } from "./types.ts";
import { tfMs, isBarOnAnyGrid, isOnBrokerGrid, isOnGrid, isExcludedRecord } from "./timeframes.ts";
import { unpackBars, putBarPreferReal } from "./store.ts";
import { assessQuality } from "./quality.ts";
import { selectDailyGrid } from "./boardRead.ts";

const pad15 = (t: number) => String(t).padStart(15, "0");
// The plain epoch alignment — the other clock a broker series can legitimately
// be stamped on.
const isOnEpochGrid = (t: number, tf: string): boolean => {
  const ms = tfMs(tf);
  return !ms ? false : t % ms === 0;
};
const PAGE_MAX = 30;
// Chunk keys can sit well below their content, so the anchor that bounds the
// walk by key sits this far below the requested depth.
const KEY_MARGIN_MS = 14 * 24 * 3600 * 1000;

// The board's own polling shares this read budget, so a page read can be
// refused for a second or two. A short retry lets the read land.
async function retry<T>(run: () => Promise<T>): Promise<T> {
  let lastErr: any = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await run();
    } catch (err: any) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

// The tail record: the '#' record whose last bar is the newest. Sorted by the
// writer-maintained last_bar_ms when the store supports it, with the record's
// own bars settling the pick (and a key-ordered read as the fallback).
export async function pickFreshestRecord(base44: any, symbol: string, timeframe: string): Promise<any | null> {
  let items: any[] = [];
  try {
    const res = await base44.asServiceRole.entities.MarketCandle.filter(
      { symbol, timeframe },
      { sort: "-last_bar_ms", limit: 5, fields: ["key", "bars", "deep_done", "source"] },
    );
    // Provider-written H4/D1 records are never served — broker-sourced only
    // on those frames.
    items = ((res?.items ?? res ?? []) as any[]).filter((r) => String(r.key || "").includes("#") && !isExcludedRecord(timeframe, r.source, symbol));
  } catch {}
  if (!items.length) {
    try {
      const res = await base44.asServiceRole.entities.MarketCandle.filter(
        { symbol, timeframe },
        { sort: "-key", limit: 3, fields: ["key", "bars", "deep_done", "source"] },
      );
      items = ((res?.items ?? res ?? []) as any[]).filter((r) => String(r.key || "").includes("#") && !isExcludedRecord(timeframe, r.source, symbol));
    } catch {
      return null;
    }
  }
  let newest: any = null;
  let newestLast = -1;
  for (const r of items) {
    let last = -1;
    try {
      const bars = unpackBars(r.bars);
      last = bars.length ? bars[bars.length - 1].t : -1;
    } catch {}
    if (last > newestLast) {
      newestLast = last;
      newest = r;
    }
  }
  return newest;
}

export interface StoredSeriesRead {
  candles: Candle[];
  // Bars read before the requested-depth slice, for honest totals.
  total: number;
  deepDone: boolean;
}

// The full stored read for one series: the freshest tail first, then the walk
// over every chunk from the anchor — later-key chunks win, placeholders never
// overwrite real bars, off-grid copies and re-stamped blocks are dropped.
export async function readStoredSeries(
  base44: any,
  symbol: string,
  timeframe: string,
  opts: { limitBars?: number; beforeMs?: number } = {},
): Promise<StoredSeriesRead> {
  const limitBars = Math.min(Math.max(Number(opts.limitBars) || 1000, 50), 5000);
  const byTime = new Map<number, Candle>();
  let deepDone = false;
  // Bars the grid guard refused. A few broker series — GBPJPY's 4-hour and
  // NZDUSD's daily among them — are stamped on the pure epoch rather than the
  // broker's own +3h boundary, so the strict guard threw away a complete,
  // current series and the chart drew an empty panel while the store held it.
  // They are kept aside and used only when the strict pass found nothing at
  // all, so a healthy series is arbitrated exactly as before.
  const gridRejected: Candle[] = [];

  // Pass 1 — the freshest copy of the live edge. The fold appends into a
  // rolling copy whose anchor key can sit below the newest chunk's key, so a
  // key-ordered walk alone could serve a stale edge while the live bar sat
  // unread. The record with the newest last bar is read first. A scroll-back
  // read (anchored below the live edge) never touches it: its slice is cut off
  // before the live edge anyway, and the freshest records are the heaviest.
  const beforeMs = Number.isFinite(opts.beforeMs) ? Number(opts.beforeMs) : null;
  if (!beforeMs) try {
    const newest = await pickFreshestRecord(base44, symbol, timeframe);
    if (newest) {
      if (newest.deep_done === true) deepDone = true;
      for (const b of unpackBars(newest.bars)) {
        // An off-grid timestamp is either a copy an older, mis-calibrated writer
        // stamped, or this series' own clock. It is held aside and judged
        // below: kept only where no on-grid bar already covers that stretch.
        if (!isBarOnAnyGrid(b.t, timeframe, newest.source, symbol)) {
          if (isOnEpochGrid(b.t, timeframe) || isOnBrokerGrid(b.t, timeframe)) gridRejected.push(b);
          continue;
        }
        // A bar stamped on the broker's OTHER summer-time grid is real history,
        // not a bad copy: it is held aside so it can never draw a second candle
        // beside the copy the current clock already covers, and served where no
        // such bar exists (the arbitration below).
        if (!isOnGrid(b.t, timeframe) && isOnBrokerGrid(b.t, timeframe)) {
          gridRejected.push(b);
          continue;
        }
        putBarPreferReal(byTime, b);
      }
    }
  } catch {
    // The walk below still serves what it can.
  }

  // Pass 2 — the full walk. No coverage stop: a chunk's key does not bound
  // its content, so the only safe stop is the store's own pagination end.
  // A scroll-back read anchors at the member's position instead of now, so the
  // walk covers exactly the chunks that can hold bars below it.
  const anchorMs = beforeMs
    ? beforeMs - KEY_MARGIN_MS
    : Date.now() - limitBars * tfMs(timeframe) * 1.6 - KEY_MARGIN_MS;
  const anchorKey = `${symbol}:${timeframe}#${pad15(Math.max(anchorMs, 0))}`;
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const res = await retry(() =>
      base44.asServiceRole.entities.MarketCandle.filter(
        { symbol, timeframe, key: { $gte: anchorKey } },
        { limit: 200, sort: "key", cursor, fields: ["key", "bars", "deep_done", "source"] },
      ),
    );
    const items = (res?.items ?? res ?? []) as any[];
    if (!items.length) break;
    pages += 1;
    for (const rec of items) {
      // Provider-written H4/D1 records are never served on the walk either.
      if (isExcludedRecord(timeframe, rec.source, symbol)) continue;
      if (rec.deep_done === true) deepDone = true;
      let bars: Candle[] = [];
      try {
        bars = unpackBars(rec.bars);
      } catch {
        continue;
      }
      for (const b of bars) {
        // Off-grid copies an older writer stamped are held aside, and a
        // placeholder (no volume) never overwrites a real bar already held.
        if (!isBarOnAnyGrid(b.t, timeframe, rec.source, symbol)) {
          if (isOnEpochGrid(b.t, timeframe) || isOnBrokerGrid(b.t, timeframe)) gridRejected.push(b);
          continue;
        }
        // The same preference as the live-edge pass: the current clock's copy
        // wins, the other summer-time copy is held aside.
        if (!isOnGrid(b.t, timeframe) && isOnBrokerGrid(b.t, timeframe)) {
          gridRejected.push(b);
          continue;
        }
        putBarPreferReal(byTime, b);
      }
    }
    cursor = res?.next_cursor;
    if (!cursor || pages >= PAGE_MAX) break;
  }

  // The off-grid bars, judged against what the on-grid pass already covers.
  // A series stamped wholly on the plain epoch (GBPJPY's 4-hour, NZDUSD's and
  // AUDUSD's daily) has no on-grid copy of anything, so every one of its bars
  // is served. A stretch the on-grid pass already holds is left alone, so the
  // 1-hour-shifted duplicate copies an old mis-calibrated writer left beside a
  // healthy series never reach the chart — that interleaving drew 3-hour gaps
  // between 4-hour candles. A missing tail (bars appended later on the other
  // clock) has nothing covering it and is served, which is what keeps a series'
  // newest candles on screen instead of ending three days back.
  if (!byTime.size) {
    for (const b of gridRejected) putBarPreferReal(byTime, b);
  } else if (gridRejected.length) {
    const accepted = [...byTime.keys()].sort((a, b) => a - b);
    const half = Math.max(1, Math.floor((tfMs(timeframe) || 0) / 2));
    const lowerBound = (t: number) => {
      let lo = 0;
      let hi = accepted.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (accepted[mid] < t) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    for (const b of gridRejected.sort((x, y) => x.t - y.t)) {
      const at = lowerBound(b.t);
      const prevGap = at > 0 ? b.t - accepted[at - 1] : Infinity;
      const nextGap = at < accepted.length ? accepted[at] - b.t : Infinity;
      // Half a candle away is still a copy, not a neighbour: a real bar sits a
      // whole candle from the next one, so a bar exactly half a step away can
      // only be the same market stretch stamped on another clock. It is dropped
      // with the closer ones — this is the copy that drew a second 4-hour candle
      // two hours beside the first.
      if (Math.min(prevGap, nextGap) <= half) continue;
      putBarPreferReal(byTime, b);
      accepted.splice(at, 0, b.t);
    }
  }

  // THE READ NEVER DROPS A STORED BAR.
  //
  // Two filters used to remove bars here, and between them they were the whole
  // cause of the holes members saw: a bar the store held, missing on the chart.
  //
  //   • dropRestampedCopies dropped any run of three or more bars whose content
  //     matched a run up to 600 bars earlier. A re-stamped block is real data
  //     written under a shifted clock, but a quiet stretch of a real series
  //     matches itself just as exactly, and every block it dropped left a hole
  //     of exactly its own length — one hour on M5, at a different clock time
  //     each day.
  //   • pruneClosedBars dropped bars whose slot the session pattern called
  //     shut. That pattern is a heuristic, and it called open afternoons closed.
  //
  // Neither is needed to draw a closure: the chart already draws closures and
  // No data stretches as strips from the session pattern. So every bar that
  // sits on the timeframe's grid slot is now served, always. Duplicates of one
  // slot are already resolved above (a placeholder never beats a real bar, and
  // the newest chunk wins between two real ones); re-stamped copies are put
  // right in the store by the repair, never thrown away on the way out.
  const all = [...byTime.values()].sort((a: Candle, b: Candle) => a.t - b.t);
  // A scroll-back read serves only the bars below the member's position.
  const cut = beforeMs ? all.filter((c: Candle) => c.t < beforeMs) : all;
  // What the guard held aside and judged: bars not stamped on the current
  // clock's grid. Reported so a series still mixing the broker's two clocks is
  // visible from the read itself instead of guessed at.
  const heldServed = gridRejected.filter((b) => byTime.has(b.t)).length;
  return {
    candles: cut.slice(-limitBars),
    total: cut.length,
    deepDone,
    offGrid: {
      held: gridRejected.length,
      served: heldServed,
      dropped: gridRejected.length - heldServed,
    },
  };
}

// The engine-ready read for one instrument: every requested timeframe off the
// chunked store through readStoredSeries, in the shape the analysis engine
// consumes, with the feed's own quality gate stamped on each frame. The
// engine's structure and lookbacks live in the recent past, so the read is
// bounded to a recent window rather than every stored bar.
export async function loadInstrumentFramesStored(
  base44: any,
  symbol: string,
  timeframes: string[],
  opts: { limitBars?: number; now?: number } = {},
): Promise<{ tf: string; candles: Candle[]; quality: any }[]> {
  const now = Number(opts.now) || Date.now();
  const out: { tf: string; candles: Candle[]; quality: any }[] = [];
  for (const tf of timeframes) {
    const read = await readStoredSeries(base44, symbol, tf, { limitBars: opts.limitBars ?? 2000 });
    if (!read.candles.length) continue;
    // One daily candle per day: the daily series is served on the broker's own
    // boundary grid only, so the stray off-grid copies beside it can never make
    // the bias read two bars for one session.
    const candles = tf === "D1" ? selectDailyGrid(read.candles).candles : read.candles;
    if (!candles.length) continue;
    out.push({
      tf,
      candles,
      quality: { ...assessQuality(candles, tf, now), bars: candles.length },
    });
  }
  return out;
}