// The central market-data service.
//
// Nothing else in the system talks to a market-data source. Every candle the
// scanner reads comes through here, so failover, quality gating, source
// attribution and incremental refresh are implemented once rather than
// re-implemented by each caller.
//
// Storage: candles are held in fixed-size chunks rather than one record per
// series, because a single record cannot hold six months of 15-minute bars. A
// chunk is anchored by the open time of its first bar, so its contents never
// shift once written and a refresh only ever rewrites the tail.

import { resolveSymbol, loadUniverse, resolveBoardSession } from "../fxrelayer/universe.ts";
import { backfillSeries } from "../fxrelayer/bars.ts";
import { symbolConfig, HISTORY_DAYS, MAX_ATR_DISTANCE, STALE_PERIODS } from "../scanner/config.ts";
import { sanitizeBars, staleAfter, assessQuality } from "./quality.ts";
import { packBars, unpackBars, putBarPreferReal } from "./store.ts";
import { writeSeriesChunks } from "./writeChunks.ts";
import { readSeriesForScanner } from "./boardRead.ts";
import type { BoardSeries } from "./boardRead.ts";
import { tfMs } from "./timeframes.ts";
import { seedBrokerClockOffset, trueSecToBrokerSec, brokerSecToTrueMs } from "../fxrelayer/clock.ts";
import type { Candle, RawSeries } from "./types.ts";

const CHUNK_BARS = 200;
const READ_LIMIT = 500;
const CHUNK_MARK = "#";

// A chunk's key carries the open time of its first bar, zero-padded so the keys
// sort in time order as plain strings.
export const keyOf = (symbol: string, timeframe: string, firstT: number): string =>
  `${symbol}:${timeframe}${CHUNK_MARK}${String(firstT).padStart(15, "0")}`;

export interface Attempt {
  provider: string;
  ok: boolean;
  reason?: string;
}

export interface FeedResult {
  raw: RawSeries | null;
  failed_over: boolean;
  attempts: Attempt[];
}

// Ask each source in turn until one answers. A source that is unreachable, rate
// limited or simply has no bar for this instrument is recorded and the next one
// is tried; which source served the series is carried back with it.
// Ask the broker's own history endpoint for a window of bars. FXRelayer is
// the only market-data source: no failover chain, no third-party quota.
export async function fetchWithFailover(
  base44: any,
  symbol: string,
  timeframe: string,
  sinceMs: number,
  untilMs: number,
): Promise<FeedResult> {
  const attempts: Attempt[] = [];
  const universe = await loadUniverse(base44);
  const entry = resolveSymbol(universe, symbol) || { internal: symbol, broker: symbol, klass: "other", digits: 2 };
  const sessionId = await resolveBoardSession(base44);
  if (!sessionId) {
    attempts.push({ provider: "fxrelayer", ok: false, reason: "no approved FXRelayer session" });
    return { raw: null, failed_over: false, attempts };
  }
  // The broker's window bounds and bar stamps are in broker server time; the
  // calibrated offset (persisted on the quote cache) converts both to true UTC
  // at the pull boundary below.
  await seedBrokerClockOffset(base44);
  try {
    const res = await backfillSeries(sessionId, entry.broker, {
      timeframe,
      from: trueSecToBrokerSec(Math.floor(Math.max(sinceMs, untilMs - 366 * 86400000) / 1000)),
      to: trueSecToBrokerSec(Math.floor(untilMs / 1000)),
      max_pages: 8,
    });
    const candles: Candle[] = res.bars.map((b: number[]) => ({
      t: brokerSecToTrueMs(b[0]),
      o: Number(b[1]),
      h: Number(b[2]),
      l: Number(b[3]),
      c: Number(b[4]),
      v: Number(b[5]) >= 0 ? Number(b[5]) : null,
    }));
    if (candles.length) {
      attempts.push({ provider: "fxrelayer", ok: true });
      return {
        raw: { symbol, timeframe, candles, source: "fxrelayer", sourceLabel: `FXRelayer · ${entry.broker}`, delayed: false, fetchedAt: Date.now() },
        failed_over: false,
        attempts,
      };
    }
    attempts.push({ provider: "fxrelayer", ok: false, reason: "returned no candles" });
  } catch (error: any) {
    attempts.push({ provider: "fxrelayer", ok: false, reason: String(error?.message || error).slice(0, 120) });
  }
  return { raw: null, failed_over: false, attempts };
}

// Merge two bar arrays without a length cap: the chunking above is what keeps
// each stored record small, so nothing has to be thrown away here.
function mergeAll(existing: Candle[], incoming: Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  existing.forEach((c) => byTime.set(c.t, c));
  incoming.forEach((c) => byTime.set(c.t, c));
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

// Every stored chunk for one series, stitched back into a single series.
export async function loadStored(base44: any, symbol: string, timeframe: string): Promise<Candle[]> {
  const res = await base44.asServiceRole.entities.MarketCandle.filter(
    { symbol, timeframe },
    { limit: READ_LIMIT, fields: ["key", "bars"] },
  );
  return stitch((res?.items || []).filter((r: any) => String(r.key || "").includes(CHUNK_MARK)));
}

function stitch(records: any[]): Candle[] {
  // Chunks are walked oldest-anchor first, so a newer copy of a bar wins —
  // and a fold placeholder never overwrites a real broker bar either way.
  const byTime = new Map<number, Candle>();
  const ordered = [...records].sort((a: any, b: any) => String(a.key).localeCompare(String(b.key)));
  ordered.forEach((r: any) => unpackBars(r.bars).forEach((c: Candle) => putBarPreferReal(byTime, c)));
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

// The whole board in one pass — one query per instrument rather than one per
// series, because the entity API is rate limited.
// The scanner's board read.
//
// One read per instrument AND timeframe — that timeframe only, newest chunks
// first, page by page until the series holds the bars its calculations need.
// The single unordered page this used to take missed whole timeframes on the
// big series and silently skipped instruments; nothing about the scan depends
// on which chunks happen to share a page any more.
export async function loadBoard(
  base44: any,
  symbols: string[],
  timeframes: string[],
  opts: { onSeries?: (s: BoardSeries) => void } = {},
): Promise<Record<string, Candle[]>> {
  const out: Record<string, Candle[]> = {};
  for (const symbol of symbols) {
    for (const tf of timeframes) {
      const read = await readSeriesForScanner(base44, symbol, tf);
      out[`${symbol}:${tf}`] = read.candles;
      if (opts.onSeries) opts.onSeries(read);
    }
  }
  return out;
}

// Split a series into chunk records. Only the chunks whose packed bars differ
// from what is stored are returned, so a warm refresh writes one record per
// series instead of rewriting its whole history.
export function chunkRecords(
  symbol: string,
  timeframe: string,
  candles: Candle[],
  meta: { source: string; sourceLabel: string; failedOverFrom: string | null; assetType: string | null },
  storedByKey: Map<string, string>,
): any[] {
  const records: any[] = [];
  // A chunk key must never shift: a key that slides with every appended bar
  // rewrites its chunk under a new key on each sync and leaves the old copy
  // behind as a duplicate the stored read has to wade through. Slices keep
  // their front anchor — the front only moves when deep history is appended —
  // and the newest slice, the one every writer actually changes, is anchored
  // to a fixed grid of CHUNK_BARS bar slots instead, so its key is stable and
  // the store stops growing a fresh rolling copy per sync.
  const gridMs = CHUNK_BARS * tfMs(timeframe);
  const lastAnchor = candles.length ? Math.floor(candles[candles.length - 1].t / gridMs) * gridMs : 0;
  const tail: Candle[] = [];
  for (let i = candles.length - 1; i >= 0; i -= 1) {
    if (candles[i].t < lastAnchor) break;
    tail.unshift(candles[i]);
  }
  const head = candles.slice(0, candles.length - tail.length);
  for (let i = 0; i < head.length; i += CHUNK_BARS) {
    const slice = head.slice(i, i + CHUNK_BARS);
    const key = keyOf(symbol, timeframe, slice[0].t);
    const bars = packBars(slice);
    if (storedByKey.get(key) === bars) continue;
    records.push({
      key,
      symbol,
      timeframe,
      role: "tradeable",
      source: meta.source,
      source_label: meta.sourceLabel,
      failover_from: meta.failedOverFrom,
      asset_type: meta.assetType,
      bars,
      bar_count: slice.length,
      first_time: new Date(slice[0].t).toISOString(),
      last_time: new Date(slice[slice.length - 1].t).toISOString(),
      last_bar_ms: slice[slice.length - 1].t,
    });
  }
  // The newest slice, on its stable grid anchor. A slice longer than the grid
  // (a bucket can only hold CHUNK_BARS bar slots, but a merged tail written by
  // an older writer can straddle) is trimmed from its oldest end, the way the
  // pack always protects the newest bars.
  if (tail.length) {
    const slice = tail.slice(-CHUNK_BARS);
    const key = keyOf(symbol, timeframe, lastAnchor);
    const bars = packBars(slice);
    if (storedByKey.get(key) !== bars) {
      records.push({
        key,
        symbol,
        timeframe,
        role: "tradeable",
        source: meta.source,
        source_label: meta.sourceLabel,
        failover_from: meta.failedOverFrom,
        asset_type: meta.assetType,
        bars,
        bar_count: slice.length,
        first_time: new Date(slice[0].t).toISOString(),
        last_time: new Date(slice[slice.length - 1].t).toISOString(),
        last_bar_ms: slice[slice.length - 1].t,
      });
    }
  }
  return records;
}

export interface SeriesSync {
  symbol: string;
  timeframe: string;
  status: "stored" | "unchanged" | "no_data" | "error";
  source: string | null;
  source_label: string | null;
  failed_over: boolean;
  attempts: Attempt[];
  added: number;
  bars: number;
  last_time: string | null;
  stale: boolean;
  quality: { status: string; score: number; issues: string[] } | null;
  rejected: number;
}

export interface SyncOptions {
  backfill?: boolean;
  // An explicit window start, in epoch ms. A caller that needs only a bounded
  // stretch of history (never the whole configured window) sets this; every
  // other caller is unaffected and keeps the per-timeframe window above.
  sinceMs?: number;
  // An explicit window end, in epoch ms. A caller pulling only OLDER history
  // ends the pull just before its oldest stored bar, so no bar already stored —
  // including the still-forming newest one — can be replaced by the fetch.
  untilMs?: number;
}

// One series: ask the feed for what is missing, gate it, and write only what
// changed. On a warm series that is a request for the last bar or two.
export async function syncSeries(
  base44: any,
  symbol: string,
  timeframe: string,
  opts: SyncOptions = {},
  cache?: { stored: Map<string, Candle[]>; packed: Map<string, string> },
): Promise<SeriesSync> {
  const now = Date.now();
  const base: SeriesSync = {
    symbol,
    timeframe,
    status: "no_data",
    source: null,
    source_label: null,
    failed_over: false,
    attempts: [],
    added: 0,
    bars: 0,
    last_time: null,
    stale: true,
    quality: null,
    rejected: 0,
  };

  const stored = cache?.stored.get(`${symbol}:${timeframe}`) || (await loadStored(base44, symbol, timeframe));
  const lastBar = stored.length ? stored[stored.length - 1].t : 0;

  // A cold series asks for its whole window. A warm one asks from its last bar
  // backwards by one period, so the still-forming candle is refreshed and
  // nothing else is re-downloaded.
  const windowMs = (HISTORY_DAYS[timeframe] ?? 60) * 86400000;
  const since = opts.sinceMs
    ? Math.min(opts.sinceMs, now)
    : opts.backfill || !lastBar
      ? now - windowMs
      : lastBar - tfMs(timeframe);

  const until = opts.untilMs ? Math.min(opts.untilMs, now) : now;
  const { raw, failed_over, attempts } = await fetchWithFailover(base44, symbol, timeframe, since, until);
  base.attempts = attempts;
  base.failed_over = failed_over;

  if (!raw || !raw.candles.length) {
    base.status = "no_data";
    base.bars = stored.length;
    base.last_time = stored.length ? new Date(lastBar).toISOString() : null;
    base.stale = staleAfter(lastBar, timeframe, now, STALE_PERIODS);
    return base;
  }

  base.source = raw.source;
  base.source_label = raw.sourceLabel;

  // Gate the incoming bars before they are stored: degenerate bars and prints
  // more than five average true ranges from the prior close are dropped.
  const { candles: clean, rejected } = sanitizeBars(raw.candles, MAX_ATR_DISTANCE);
  base.rejected = rejected;

  const merged = mergeAll(stored, clean);
  base.added = merged.length - stored.length;
  base.bars = merged.length;
  base.last_time = merged.length ? new Date(merged[merged.length - 1].t).toISOString() : null;
  base.stale = staleAfter(merged.length ? merged[merged.length - 1].t : 0, timeframe, now, STALE_PERIODS);

  const quality = assessQuality(merged, timeframe, now);
  base.quality = { status: quality.status, score: quality.score, issues: quality.issues };

  const records = chunkRecords(
    symbol,
    timeframe,
    merged,
    {
      source: raw.source,
      sourceLabel: raw.sourceLabel,
      failedOverFrom: failed_over ? attempts[0]?.provider || null : null,
      assetType: symbolConfig(symbol)?.assetType || null,
    },
    cache?.packed || new Map(),
  );

  if (records.length) {
    await writeSeriesChunks(base44, records);
    base.status = "stored";
  } else {
    base.status = "unchanged";
  }

  return base;
}

// The stored chunk fingerprints, so a refresh can tell a changed chunk from an
// unchanged one without writing anything.
export async function loadChunkFingerprints(
  base44: any,
  symbols: string[],
): Promise<{ packed: Map<string, string>; stored: Map<string, Candle[]> }> {
  const packed = new Map<string, string>();
  const stored = new Map<string, Candle[]>();
  for (const symbol of symbols) {
    const res = await base44.asServiceRole.entities.MarketCandle.filter(
      { symbol },
      { limit: READ_LIMIT, fields: ["key", "timeframe", "bars"] },
    );
    const items = (res?.items || []).filter((r: any) => String(r.key || "").includes(CHUNK_MARK));
    items.forEach((r: any) => {
      packed.set(r.key, r.bars);
      const k = `${r.symbol}:${r.timeframe}`;
      if (!stored.has(k)) stored.set(k, []);
      stored.get(k)!.push(...unpackBars(r.bars));
    });
    stored.forEach((list, k) => {
      const byTime = new Map<number, Candle>();
      list.forEach((c) => byTime.set(c.t, c));
      stored.set(k, [...byTime.values()].sort((a, b) => a.t - b.t));
    });
  }
  return { packed, stored };
}

// The whole board: fetch, gate and store every series, then report on each one.
export async function syncBoard(
  base44: any,
  symbols: string[],
  timeframes: string[],
  opts: SyncOptions = {},
): Promise<{ series: SeriesSync[]; stored: number; failed: number; sources: Record<string, number> }> {
  const cache = await loadChunkFingerprints(base44, symbols);
  const series: SeriesSync[] = [];

  for (const symbol of symbols) {
    for (const timeframe of timeframes) {
      try {
        series.push(await syncSeries(base44, symbol, timeframe, opts, cache));
      } catch (error: any) {
        series.push({
          symbol,
          timeframe,
          status: "error",
          source: null,
          source_label: null,
          failed_over: false,
          attempts: [{ provider: "all", ok: false, reason: String(error?.message || error).slice(0, 120) }],
          added: 0,
          bars: 0,
          last_time: null,
          stale: true,
          quality: null,
          rejected: 0,
        });
      }
    }
  }

  const sources: Record<string, number> = {};
  series.forEach((s) => {
    if (s.source) sources[s.source] = (sources[s.source] || 0) + 1;
  });

  return {
    series,
    stored: series.filter((s) => s.status === "stored").length,
    failed: series.filter((s) => s.status === "no_data" || s.status === "error").length,
    sources,
  };
}

// What the Data Health page reads: the source that served each series, when it
// last updated, whether it failed over, and whether it is stale enough that the
// scanner is blocking on it.
export async function boardHealth(
  base44: any,
  symbols: string[],
  timeframes: string[],
): Promise<any[]> {
  const now = Date.now();
  const rows: any[] = [];

  for (const symbol of symbols) {
    const res = await base44.asServiceRole.entities.MarketCandle.filter(
      { symbol },
      { limit: READ_LIMIT },
    );
    const items = (res?.items || []).filter((r: any) => String(r.key || "").includes(CHUNK_MARK));

    timeframes.forEach((tf) => {
      const mine = items.filter((r: any) => r.timeframe === tf);
      if (!mine.length) {
        rows.push({
          symbol,
          timeframe: tf,
          source: null,
          source_label: null,
          failover_from: null,
          bars: 0,
          chunks: 0,
          last_time: null,
          age_minutes: null,
          stale: true,
          gaps: null,
          quality_status: "missing",
          quality_score: 0,
          issues: ["No candles stored for this series yet"],
        });
        return;
      }
      const candles = stitch(mine);
      const lastBar = candles.length ? candles[candles.length - 1].t : 0;
      const quality = assessQuality(candles, tf, now);
      const newest = mine.reduce((a: any, b: any) => (Number(b.last_bar_ms) > Number(a.last_bar_ms) ? b : a), mine[0]);
      rows.push({
        symbol,
        timeframe: tf,
        source: newest.source,
        source_label: newest.source_label,
        failover_from: newest.failover_from || null,
        bars: candles.length,
        chunks: mine.length,
        last_time: lastBar ? new Date(lastBar).toISOString() : null,
        age_minutes: lastBar ? Math.round((now - lastBar) / 60000) : null,
        stale: staleAfter(lastBar, tf, now, STALE_PERIODS),
        gaps: quality.missing,
        quality_status: quality.status,
        quality_score: quality.score,
        issues: quality.issues,
      });
    });
  }

  return rows;
}