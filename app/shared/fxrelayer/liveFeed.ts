// The live edge of the scanner board.
//
// FXRelayer publishes the broker's live bid/ask for each instrument. This
// module polls those quotes and folds them into the stored candle series —
// updating the still-forming candle as the price moves and opening the next
// bar when the timeframe bucket rolls over.
//
// Past bars come from the stored FXRelayer history (the scheduled backfill).
// Every bar at or after the last stored bar belongs to this feed, so the seam
// between stored history and the live feed is one clean handover at a bucket
// boundary: no duplicated bar, no gap, and no tick the chart shows that the
// broker did not print.
//
// Quotes are cached for a couple of seconds and shared, so every member's
// poll together costs a small number of upstream requests. Instruments are
// resolved through the stored broker symbol list (universe.ts) — no symbol is
// hardcoded.

import { fxSessionFetch } from "./fxFetch.ts";
import { tfMs, isOnGrid, isBarOnAnyGrid, isBarReadable, isExcludedRecord, isUtcSessionSymbol } from "../market/timeframes.ts";
import { isCryptoSymbol, isMarketClosedAt } from "../market/hours.ts";
import { chunkRecords } from "../market/feed.ts";
import { MAX_FIELD_CHARS, unpackBars } from "../market/store.ts";
import { writeSeriesChunks } from "../market/writeChunks.ts";
import { readStoredSeries } from "../market/readSeries.ts";
import { SCANNER_TIMEFRAMES, symbolConfig } from "../scanner/config.ts";
import { loadUniverse, resolveSymbol, ensureAnySession, CORE_BOARD, CHART_SET, markRequested, requestedSymbols, hydrateRequested, resolveBoardSession, invalidateBoardSession, type UniverseEntry } from "./universe.ts";
import { backfillSeries } from "./bars.ts";
import { entryVerdict } from "../signals/zone.ts";
import { REENTRY_WINDOW_MS } from "../signals/reentry.ts";
import { setBrokerClockOffset, getBrokerClockOffset, seedBrokerClockOffset, trueSecToBrokerSec, brokerSecToTrueMs, isBarOnGrid } from "./clock.ts";
import { readStreamHealth, readQuoteRows, streamRowFresh, quoteFromRow, noteQuoteSource, recordRestQuoteCall, publishQuoteSources } from "./quoteSource.ts";
import type { Candle } from "../market/types.ts";

const CHUNK_MARK = "#";

// The chart set lives in universe.ts, shared with the backfill — the scheduled
// feed rotates through it, so opening a chart on any of these instruments starts
// from a price that is at most a few runs old. (The broker lists 1,269
// instruments; the relay admits 8 symbols per stream subscription, so the whole
// catalogue cannot be held live at once — this is the list the desk charts, and
// the rotation is sized to it.)
const ROTATION_SLICE = 12;

// The rotation pool: EVERY OFFERED INSTRUMENT, not the old fixed chart list.
// The stored availability verdict is the authority for what is offered, so an
// instrument the broker has just started serving is quoted without a code
// change. Crypto and the busiest instruments sit at the head of the pool, so
// they are refreshed on every run; the rest follow in rotation.
const OFFERED_TTL_MS = 5 * 60 * 1000;
let offeredPoolCache: { at: number; pool: string[] } = { at: 0, pool: [] };
async function offeredPool(base44: any): Promise<string[]> {
  if (Date.now() - offeredPoolCache.at < OFFERED_TTL_MS && offeredPoolCache.pool.length) {
    return offeredPoolCache.pool;
  }
  try {
    const res = await base44.asServiceRole.entities.ChartAvailability.filter(
      { chart_ok: true },
      { limit: 500, fields: ["key", "klass"] },
    );
    const rows = (res?.items ?? res ?? []) as any[];
    const busy = ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "NAS100", "US30", "BTCUSD", "ETHUSD"];
    const pool = rows
      .map((r) => ({ key: String(r.key || ""), klass: String(r.klass || "") }))
      .filter((r) => r.key)
      .sort((a, b) => {
        const c = (k: string, klass: string) => (klass === "crypto" ? 0 : busy.indexOf(k) >= 0 ? 1 : 2);
        return c(a.key, a.klass) - c(b.key, b.klass) || a.key.localeCompare(b.key);
      })
      .map((r) => r.key);
    if (pool.length) offeredPoolCache = { at: Date.now(), pool };
    return pool.length ? pool : CHART_SET;
  } catch {
    // A refused read keeps the last pool: the rotation never stops on it.
    return offeredPoolCache.pool.length ? offeredPoolCache.pool : CHART_SET;
  }
}

// A rotating slice of the offered set, one step per two-minute window — every
// instrument is reached within a few runs, and the crypto/busiest head of the
// pool is at the start of every slice.
function chartRotation(pool: string[], at: number = Date.now()): string[] {
  if (!pool.length) return [];
  const slot = Math.floor(at / (2 * 60 * 1000));
  const out: string[] = [];
  for (let i = 0; i < ROTATION_SLICE; i += 1) {
    out.push(pool[(slot * ROTATION_SLICE + i) % pool.length]);
  }
  return out;
}
const QUOTE_FRESH_MS = 3 * 60 * 1000; // a quote older than this means the market is shut
const QUOTE_CACHE_TTL_MS = 2500;
const SHARED_QUOTE_TTL_MS = 1000; // the shared cache refreshes a symbol at most once a second
const SHUT_REFRESH_MS = 30 * 1000; // a shut market's quote is refreshed at most every 30 seconds
const TAIL_BARS = 4;

// The stored universe, refreshed by the loader's own TTL and kept in a module
// ref so quote reads never have to wait on a database read.
let UNIVERSE: Awaited<ReturnType<typeof loadUniverse>> | null = null;
async function universeFor(base44: any) {
  UNIVERSE = await loadUniverse(base44);
  return UNIVERSE;
}
// What the stored universe says a broker name resolves back to.
function internalForBroker(brokerSymbol: string): string {
  return UNIVERSE?.byBroker.get(brokerSymbol)?.internal || brokerSymbol;
}

export interface LiveQuote {
  symbol: string;
  broker_symbol: string;
  bid: number;
  ask: number;
  mid: number;
  ts: number;
  market_open: boolean;
}

// FXRelayer (an MT5 bridge) stamps its quotes in broker server time, which for
// this broker runs a fixed amount ahead of UTC. The offset is calibrated from
// any live quote — a just-read stamp should be "now" — and applied to every
// stamp afterwards, so live bars land on the same clock the stored history
// uses. Without this, the live edge sits hours in the future and the seam to
// history shows as a hole in the chart. The calibration lives in clock.ts,
// shared with the bars pulls, which need the same offset to convert the
// broker's bar stamps and window bounds.

const quoteCache = new Map<string, { at: number; quote: LiveQuote }>();
const inflight = new Map<string, Promise<{ quote: LiveQuote | null; deadSession: boolean }>>();

// A stored FXRelayer session idles out. When a read against it fails with
// "unknown session", the board re-opens one from the newest stored (encrypted)
// MT5 credentials — the desk's records first, then any linked account — and
// carries on. The members never see it happen.
async function renewBoardSession(base44: any): Promise<string | null> {
  const ensured = await ensureAnySession(base44);
  quoteCache.clear();
  invalidateBoardSession();
  if (!ensured.ok) {
    console.log(`renew session: ${ensured.error}`);
    return null;
  }
  return ensured.sessionId || null;
}

// Rejects when the wrapped broker work outlives its cap: a run never waits on
// it past the cap — whatever it is still doing finishes behind the scenes, but
// the poll carries on (or reports and stops) instead of hanging to the gateway
// wall. This is the last unbounded window in the run: session resolve and
// re-open walk stored credentials serially against a degraded bridge.
function withDeadlineReject(p: Promise<any>, capMs: number, label: string): Promise<any> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} outlived its ${Math.round(capMs / 1000)}s budget`)), capMs);
  });
  // Clear the timer as soon as either side settles — a live timer that later
  // rejects with no handler crashes the worker with an unhandled rejection.
  return Promise.race([p, cap]).finally(() => clearTimeout(timer));
}

// A race that resolves with a fallback instead of throwing. A quote fan-out
// that outlives its cap answers with the quotes it already has, and the losing
// promise keeps its own failure handler attached — an abandoned read can never
// surface later as an unhandled rejection.
function capRace<T>(p: Promise<T>, capMs: number, fallback: any): Promise<T | any> {
  const settled = p.catch((e: any) => {
    console.log(`[quoteCache] read failed: ${String(e?.message || e).slice(0, 160)}`);
    return fallback;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), capMs);
  });
  return Promise.race([settled, cap]).finally(() => clearTimeout(timer));
}

// One upstream quote read, shared through a short cache so overlapping polls
// from many members cost one request rather than one per member. `deadSession`
// flags a read that failed because the session behind it no longer exists.
async function fetchBrokerQuote(
  base44: any,
  sessionId: string,
  brokerSymbol: string,
  minFreshMs: number = QUOTE_CACHE_TTL_MS,
): Promise<{ quote: LiveQuote | null; deadSession: boolean }> {
  const cached = quoteCache.get(brokerSymbol);
  if (cached && Date.now() - cached.at < minFreshMs) return { quote: cached.quote, deadSession: false };
  const running = inflight.get(brokerSymbol);
  if (running) return running;

  const task = (async () => {
    // The one funnel every REST quote read passes through: counted here, so
    // the desk's gauge reports the truth about what still goes to the broker.
    await recordRestQuoteCall(base44);
    let data: any = null;
    try {
      data = await fxSessionFetch(sessionId, `quote/${encodeURIComponent(brokerSymbol)}`, {
        retries: 0, // a quote must never wait on a retry — the next poll re-reads
        timeoutMs: 8000,
      });
    } catch (error: any) {
      // The shared client already logged the exact status and error code. A
      // 429 leaves the symbol's read on a short cooldown, so later polls skip
      // it briefly instead of deepening the rate limit.
      if (error?.status === 404) return { quote: null, deadSession: true };
      console.log(`quote ${brokerSymbol}: skipped (${error?.status ?? "error"}${error?.code ? ` ${error.code}` : ""})`);
      return { quote: null, deadSession: false };
    }
    if (!data?.ok || !data?.data) {
      console.log(`quote ${brokerSymbol}: ok=${data?.ok} has_data=${Boolean(data?.data)}`);
      return { quote: null, deadSession: false };
    }
    const bid = Number(data.data.bid);
    const ask = Number(data.data.ask);
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) {
      return { quote: null, deadSession: false };
    }
    const raw = Number(data.data.bid_time_msc) || Number(data.data.ask_time_msc) || Date.now();
    const skew = raw - Date.now();
    // Calibration only while THIS instrument's market is open. A quote from a
    // closed market is stale by definition — its stamp is hours old, and
    // reading that staleness as a clock offset is what poisoned stored
    // conversions with multi-hour errors. The last good offset is kept until
    // a fresh open-market quote arrives.
    if (
      Math.abs(skew) > 2 * 60 * 1000 && Math.abs(skew) < 24 * 60 * 60 * 1000 &&
      !isMarketClosedAt(internalForBroker(brokerSymbol), Date.now())
    ) {
      // A quote read this second must be stamped "now"; a larger, stable
      // offset is broker server time. Rounded to the minute so connection
      // latency can never flip a bar boundary.
      setBrokerClockOffset(skew);
    }
    const offset = getBrokerClockOffset();
    const rawTs = offset ? raw - offset : raw;
    // A stamp in the future is never a trade that happened: it is the broker
    // clock calibration being momentarily wrong (an offset learned, dropped or
    // re-seeded mid-run), and folding a bar on it is what wrote XAUUSD's newest
    // candle ten minutes ahead of the market at a three-hour-old price. A quote
    // read this second is stamped now.
    const ahead = rawTs - Date.now();
    const ts = ahead > 2 * 60 * 1000 ? Date.now() : rawTs;
    const quote: LiveQuote = {
      symbol: internalForBroker(brokerSymbol),
      broker_symbol: brokerSymbol,
      bid,
      ask,
      mid: (bid + ask) / 2,
      ts,
      // Open means the stamp is fresh AND the trading calendar agrees: a
      // broker's clock keeps ticking through a weekend shutdown, and a feed
      // that trusts the stamp alone invents flat bars across the close.
      market_open: Date.now() - ts < QUOTE_FRESH_MS && !isMarketClosedAt(internalForBroker(brokerSymbol), Date.now()),
    };
    quoteCache.set(brokerSymbol, { at: Date.now(), quote });
    return { quote, deadSession: false };
  })();

  inflight.set(brokerSymbol, task);
  const out = await task;
  inflight.delete(brokerSymbol);
  return out;
}

// The bucket a quote belongs to on the grid its series is actually stamped on.
//
// The broker stamps its bars in its own server time (UTC+3), so a plain
// epoch-multiple bucket is only the same grid for the minute, M30 and H1 steps
// (the offset is a whole number of those). On H4 and D1 it lands three hours
// off the broker's own bars, and the chart then draws two interleaved candles
// for one stretch of the market — which is exactly what it was doing. The
// series' own newest bar carries its writer's grid; a series with nothing
// stored yet falls back to the broker's calibrated offset.
export function gridBucket(ts: number, ms: number, anchorT?: number | null, fallbackOffsetMs?: number | null): number {
  const res = anchorT
    ? ((anchorT % ms) + ms) % ms
    : ((((fallbackOffsetMs ?? getBrokerClockOffset() ?? 3 * 60 * 60 * 1000) * -1) % ms) + ms) % ms;
  return Math.floor((ts - res) / ms) * ms + res;
}

// Fold one quote into a series. The bar the quote belongs to is the bucket its
// own timestamp sits in: an existing bar in that bucket is extended (high, low,
// close), anything after the last stored bar opens a new bar at the live price.
// A quote from before the last stored bar is history's business, never ours.
function foldQuote(candles: Candle[], tf: string, quote: LiveQuote): Candle[] {
  const ms = tfMs(tf);
  const bucket = gridBucket(quote.ts, ms, candles.length ? candles[candles.length - 1].t : null);
  // A quote stamped inside a closed window is a clock artifact, never a trade:
  // the fold must not build bars for a market that was shut.
  if (isMarketClosedAt(quote.symbol, quote.ts)) return candles;
  // Candles are quoted in bid — the stored history is broker bars, which MT5
  // builds from the bid side — so the fold must extend on the bid too. Folding
  // on the mid would make the live edge disagree with every bar around it, and
  // snap back to the bid the moment the broker's own bar replaced it.
  const price = Number.isFinite(quote.bid) ? quote.bid : quote.mid;
  const out = candles.slice();
  const last = out[out.length - 1];
  if (last && last.t === bucket) {
    out[out.length - 1] = {
      ...last,
      h: Math.max(last.h, price),
      l: Math.min(last.l, price),
      c: price,
    };
    return out;
  }
  if (last && last.t > bucket) return out;
  // No bar is ever fabricated between buckets: a quote opens only the bar of
  // the bucket it belongs to — the next one after the last stored bar — and it
  // continues from that bar's close so the live edge never jumps. Skipped
  // buckets stay the hole they are until the broker's own bars fill them.
  const open = Number.isFinite(last?.c) && last.c > 0 ? last.c : price;
  out.push({ t: bucket, o: open, h: Math.max(open, price), l: Math.min(open, price), c: price, v: null });
  return out;
}

// The most recent chunk of a stored series — the only part a live quote can
// ever change. Cached in memory for the length of a poll cycle: the board's
// clients poll every couple of seconds, and a fresh read per poll on top of
// everything else the app does trips the entity rate limit — after which the
// charts silently lose their history and render only quote-built bars.
const tailCache = new Map<string, { at: number; tail: any; otherTimes: Set<number> }>();
const TAIL_CACHE_TTL_MS = 2500;

async function loadTailChunk(
  base44: any,
  symbol: string,
  timeframe: string,
): Promise<{ tail: any; otherTimes: Set<number>; failed?: boolean }> {
  const cacheKey = `${symbol}:${timeframe}`;
  const cached = tailCache.get(cacheKey);
  if (cached && Date.now() - cached.at < TAIL_CACHE_TTL_MS) return cached;
  // A read that was refused is NOT an empty series. The two must never be
  // confused: an empty series earns a catch-up pull and a write, while a
  // refused read must leave the stored bars exactly as they are and try again
  // on the next run. `failed` carries that difference to the caller.
  let failed = false;
  try {
    // The fold only ever touches the newest chunk — newest by last bar, not by
    // key: the fold appends into a rolling copy whose anchor key can sit below
    // the newest chunk's key, and a key-ordered pick would fold onto a stale
    // edge while the live bar sat unread. Reading a handful of records costs
    // kilobytes — reading every stored chunk (limit 500) used to pull a
    // series' whole deep history on every poll and was tripping the entity
    // read budget, which then throttled the charts and the cross-market panel
    // for everyone.
    let items: any[] = [];
    try {
      // Provider-written H4/D1 records are never served: broker-sourced only
      // on those frames, so the fold never folds onto a provider edge.
      const res = await base44.asServiceRole.entities.MarketCandle.filter(
        { symbol, timeframe },
        { sort: "-last_bar_ms", limit: 5, fields: ["key", "bars", "source"] },
      );
      items = (res?.items || []).filter((r: any) => String(r.key || "").includes(CHUNK_MARK) && !isExcludedRecord(timeframe, r.source, symbol));
    } catch {
      failed = true;
    }
    if (!items.length && !failed) {
      try {
        const res = await base44.asServiceRole.entities.MarketCandle.filter(
          { symbol, timeframe },
          { sort: "-key", limit: 3, fields: ["key", "bars", "source"] },
        );
        items = (res?.items || []).filter((r: any) => String(r.key || "").includes(CHUNK_MARK) && !isExcludedRecord(timeframe, r.source, symbol));
      } catch {
        failed = true;
      }
    }
    // The tail is the '#' record whose last bar is the newest, settled from the
    // records' own bars — and only from the bars the read itself would serve.
    // A copy stamped off the series' grid (an older writer's H4/D1 buckets sat
    // three hours off the broker's) is never adopted as the live edge: doing
    // that put the chart's last candle on a timestamp the broker never printed
    // and left the real edge unread.
    let tail: any = null;
    let tailLast = -1;
    let tailBars: Candle[] = [];
    items.forEach((r: any) => {
      let bars: Candle[] = [];
      try {
        bars = unpackBars(r.bars).filter((c: Candle) => isBarReadable(c.t, timeframe, r.source, symbol));
      } catch {}
      const last = bars.length ? bars[bars.length - 1].t : -1;
      if (last > tailLast) { tailLast = last; tail = r; tailBars = bars; }
    });
    // The series' other most-recent chunks are the write guard's memory: a bar
    // already present in any of them is a duplicate the feed must never append
    // again, even when the tail chunk it folds onto has rolled past them.
    const otherTimes = new Set<number>();
    items.filter((r: any) => r !== tail).forEach((r: any) => {
      try {
        unpackBars(r.bars)
          .filter((c: Candle) => isBarReadable(c.t, timeframe, r.source, symbol))
          .forEach((c: Candle) => otherTimes.add(c.t));
      } catch {}
    });
    const result = { tail, tailBars, otherTimes, failed };
    // A failed read is never cached — the next run must ask the store again.
    if (!failed) tailCache.set(cacheKey, { at: Date.now(), ...result });
    return result;
  } catch (error: any) {
    // A rate-limited read must not blank the series: serve the last known tail,
    // marked failed so nothing is pulled or written on the strength of it.
    if (cached) return { ...cached, failed: true };
    throw error;
  }
}

// The deep load, cached briefly. A fresh page load asks for full history; the
// first answer is shared with anyone who asks within the next few seconds, and
// a rate-limited read falls back to the last answer instead of an empty chart.
const deepCache = new Map<string, { at: number; readBars: number; candles: Candle[] }>();
const DEEP_CACHE_TTL_MS = 8000;

async function loadStoredCached(base44: any, symbol: string, timeframe: string, limitBars: number): Promise<Candle[]> {
  const cacheKey = `${symbol}:${timeframe}`;
  const cached = deepCache.get(cacheKey);
  if (cached && Date.now() - cached.at < DEEP_CACHE_TTL_MS && cached.readBars >= limitBars) return cached.candles;
  try {
    // The SAME read the stored series serves — the full chunk walk with grid
    // guards, placeholder arbitration and copy collapse, at the requested
    // depth. The deep load can then never serve a bar the stored read would
    // suppress: both stages arbitrate identically, and a chunk sampled out of
    // a short window can never put a shifted copy over the truth again.
    const { candles } = await readStoredSeries(base44, symbol, timeframe, { limitBars });
    deepCache.set(cacheKey, { at: Date.now(), readBars: limitBars, candles });
    return candles;
  } catch (error: any) {
    if (cached) return cached.candles;
    throw error;
  }
}

// Gap healing, straight from the broker: a stretch of buckets the quote fold
// cannot bridge — or a series a member just opened that has no stored history
// at all — is pulled as real bars from FXRelayer's own history endpoint, the
// same source the scheduled backfill uses. Per-series backoffs keep a
// struggling series from being hammered on every poll, and the pull is bounded
// so live traffic is never starved.
const gapBackoff = new Map<string, number>();
const GAP_RETRY_MS = 2 * 60 * 1000;
// The live-edge audit: the placeholder rule leaves a just-closed slot empty in
// the store until the broker's real bar is pulled — but the gap-heal trigger
// only measures the trail BEHIND the last stored bar. Once the fold has opened
// the next forming bar, a missing (or tick-built) closed slot behind it is
// invisible to both trigger conditions, and that hole can persist for good.
// The audit closes that gap: on every run the board instruments' short frames
// re-check their last six closed slots and pull any missing or placeholder bar
// straight from the broker, inside the run's own pull budget.
const TAIL_AUDIT_SYMBOLS = new Set(["BTCUSD", "XAUUSD", "NAS100"]);
const TAIL_AUDIT_TFS = new Set(["M1", "M5", "M15"]);
const TAIL_AUDIT_SLOTS = 6;
const TAIL_AUDIT_BARS = 40;
const tailAuditBackoff = new Map<string, number>();
const TAIL_AUDIT_RETRY_MS = 60 * 1000;
const catchupBackoff = new Map<string, number>();
const CATCHUP_RETRY_MS = 3 * 60 * 1000;
const CATCHUP_BARS = 2000;
const SPAN_CAP_SECONDS = 360 * 24 * 3600; // the API's own window cap, with margin

async function pullBars(
  sessionId: string,
  entry: UniverseEntry,
  tf: string,
  existing: Candle[],
  toSec: number,
  deadline?: number,
  bars = CATCHUP_BARS,
): Promise<Candle[] | null> {
  const ms = tfMs(tf);
  const fromSec = Math.max(toSec - (bars + 10) * (ms / 1000), toSec - SPAN_CAP_SECONDS);
  // The bars API reads both window edges in broker server time and stamps
  // every bar's open_time the same way — both are converted here, at the pull
  // boundary, so the series and everything the chart draws stay on true UTC.
  // The offset is the calibrated one (live quote stamps, persisted on the
  // quote cache), never a hardcoded number, so daylight-saving changes are
  // picked up automatically.
  const res = await backfillSeries(sessionId, entry.broker, {
    timeframe: tf,
    from: trueSecToBrokerSec(Math.floor(fromSec)),
    to: trueSecToBrokerSec(Math.floor(toSec)),
    max_pages: Math.ceil(bars / 1000),
    // A pull must never outlive its slice of the run: the page walk stops when
    // its deadline passes, and each page is fetched on a 15-second clock so
    // one stuck page can never hold the whole run hostage.
    deadline,
    page_timeout_ms: 15000,
  });
  if (!res.bars.length) return null;
  const byTime = new Map<number, Candle>();
  existing.forEach((c: Candle) => byTime.set(c.t, c));
  const fromMs = fromSec * 1000;
  const toMs = toSec * 1000;
  let dropped = 0;
  res.bars.forEach((b: number[]) => {
    const t = brokerSecToTrueMs(b[0]);
    if (!t) return;
    // A pulled bar is stored only when it sits on its timeframe's grid and
    // inside the exact window this pull asked for; anything else is dropped
    // and logged, never written.
    if (t < fromMs || t > toMs || (ms <= 86400000 && !isBarOnGrid(t, ms) && !(isUtcSessionSymbol(entry.internal) && t % ms === 0))) {
      dropped += 1;
      return;
    }
    byTime.set(t, { t, o: Number(b[1]), h: Number(b[2]), l: Number(b[3]), c: Number(b[4]), v: Number(b[5]) >= 0 ? Number(b[5]) : null });
  });
  if (dropped) console.log(`[liveFeed] ${entry.internal} ${tf}: dropped ${dropped} pulled bar(s) — off-grid or outside the requested window`);
  return [...byTime.values()].sort((a: Candle, b: Candle) => a.t - b.t);
}

export { pruneClosedBars } from "../market/prune.ts";
import { pruneClosedBars } from "../market/prune.ts";

// A member's read persists nothing by default — but the short frames are
// otherwise built from one snapshot per five minutes, so while someone is
// watching them the feed writes the folding bar at most once a minute.
const lastLiveWrite = new Map<string, number>();
const MAINTAINED_TFS = new Set(["M1", "M5", "M15", "M30"]);
const LIVE_WRITE_MIN_MS = 60 * 1000;

export interface PollOptions {
  symbols?: string[];
  timeframes?: string[] | Record<string, string[]>;
  includeHistory?: boolean;
  persist?: boolean;
  limit?: number;
}

export interface PollResult {
  connected: boolean;
  error: string | null;
  quotes: Record<string, LiveQuote>;
  series: Record<string, Candle[]>;
  missing: string[];
}

// Poll the broker's live quotes, fold them into the stored series and return
// the freshest state. A market that is shut gets no invented bars: its series
// simply keeps its last real bar until trading resumes.
export async function pollLiveFeed(base44: any, opts: PollOptions = {}): Promise<PollResult> {
  // The gateway kills a run at roughly five and a half minutes — every run
  // that dies at that wall has been one whose work outgrew the window. The
  // whole poll now runs against a three-minute budget measured from its very
  // first line: pulls start only while the two-minute pull budget holds, and
  // the fold stops outright at the three-minute mark. Work that didn't fit
  // carries over to the next run through the per-series backoffs.
  const runStartedAt = Date.now();
  const PULL_BUDGET_MS = 2 * 60 * 1000;
  const RUN_BUDGET_MS = 3 * 60 * 1000;
  // A member's chart marks the instrument it is showing, so the scheduled
  // poll keeps it warm even after the member closes the tab.
  (opts.symbols || []).forEach((s: string) => markRequested(s));
  let wanted: string[];
  if (Array.isArray(opts.symbols) && opts.symbols.length) {
    // A member's read names exactly what it needs — every one of them.
    wanted = Array.from(new Set(opts.symbols)).slice(0, 80);
  } else {
    // The scheduled run: the board, every instrument a member has opened a chart
    // on (persisted, so it survives the instance that saw it), and a rotating
    // slice of the whole chartable set — so a pair nobody is watching is never
    // more than a few runs old when someone opens it.
    await hydrateRequested(base44);
    // FAIR START. A run is budget-bounded, so the instruments at the HEAD of the
    // list are the only ones that actually get serviced — and that head was the
    // same handful every run. That is how XAGUSD's M5 edge came to be two days
    // old (and why opening it showed a Friday chart) while the core board stayed
    // perfect. The rotating slice is therefore rotated again by the run's own
    // two-minute slot, so consecutive runs begin at different instruments and
    // every one of them is reached in turn.
    const pool = await offeredPool(base44);
    const slice = chartRotation(pool);
    const at = Math.floor(Date.now() / (2 * 60 * 1000)) % Math.max(slice.length, 1);
    const spun = [...slice.slice(at), ...slice.slice(0, at)];
    // A live signal's pair is always quoted: the board's cards depend on it and
    // the scheduled run is what keeps its cached row warm between reads.
    const signalPairs = await activeSignalPairs(base44);
    wanted = Array.from(
      new Set([...CORE_BOARD, ...requestedSymbols(), ...signalPairs.slice(0, 20), ...spun]),
    ).slice(0, 64);
  }
  const u = await universeFor(base44);
  const resolved = new Map<string, UniverseEntry>();
  wanted.forEach((s: string) => {
    const entry = resolveSymbol(u, s) || { internal: String(s), broker: String(s), klass: "other", digits: 2 };
    resolved.set(entry.internal, entry);
  });
  // A scheduled poll (no explicit symbols) must not work through shut markets:
  // every closed symbol's series looks gapped at the weekend, so the poll
  // would fire hundreds of serial history pulls into a market that cannot
  // trade them back — the run outgrows the gateway timeout, dies at 504 and
  // the whole feed stops writing, open markets included. The backfill schedule
  // maintains a closed market's history; the poll only serves live ones. A
  // member's own chart request is never filtered — it names exactly what it
  // wants, closed or not.
  const scheduledPoll = !(Array.isArray(opts.symbols) && opts.symbols.length > 0);
  const symbols = [...resolved.keys()].filter((s) => (scheduledPoll ? !isMarketClosedAt(s, Date.now()) : true));

  const out: PollResult = { connected: false, error: null, quotes: {}, series: {}, missing: [] };
  if (!symbols.length) return out;

  // Session resolve and re-open are broker work — the exact thing that
  // degrades during an outage — so they run on their own budgets before the
  // fold. A budget stop reports and returns: the keepalive step that follows
  // this one on the schedule still runs and re-opens the sessions.
  let sessionId: string | null = null;
  try {
    sessionId = await withDeadlineReject(resolveBoardSession(base44), 30 * 1000, "Board session resolve");
    if (!sessionId) {
      // The stored session id is dead and the board's candidates probe failed —
      // the same situation a dead-session read below recovers from. Re-open the
      // feed's session from the stored credentials here too, so a board read
      // never reports "no session" while a working one could have been opened.
      const renewed = await withDeadlineReject(renewBoardSession(base44), 60 * 1000, "Board session re-open");
      if (!renewed) {
        out.error = "No approved FXRelayer session available to quote through";
        return out;
      }
      sessionId = renewed;
    }
  } catch (e: any) {
    out.error = `Session work stopped early: ${String(e?.message || e).slice(0, 200)}`;
    return out;
  }
  out.connected = true;
  console.log(`[liveFeed] run start: ${symbols.length} symbol(s)`);
  // The history pulls need the calibrated broker clock even when no quote read
  // succeeded this cycle (a paused feed, a shut market): pick it up from the
  // persisted quote cache before any window is converted.
  await seedBrokerClockOffset(base44);

  const readQuotes = async (sid: string, list: string[]) => {
    const settled = await Promise.allSettled(list.map((s) => fetchBrokerQuote(base44, sid, resolved.get(s)!.broker)));
    const quotes: Record<string, LiveQuote> = {};
    let deadSession = false;
    list.forEach((s, i) => {
      const step = settled[i] as PromiseSettledResult<{ quote: LiveQuote | null; deadSession: boolean }>;
      const value = step.status === "fulfilled" ? step.value : null;
      if (value?.deadSession) deadSession = true;
      if (value?.quote) quotes[s] = value.quote;
    });
    return { quotes, deadSession };
  };

  // The quote-source rule: while the relay's stream is healthy, every
  // instrument it covers is read from the shared cache and no REST quote call
  // is made for it. Only a symbol the stream does not cover — or whose row has
  // gone stale — is fetched, and only for itself. The two never run together
  // for the same symbol.
  const health = await readStreamHealth(base44);
  let restSymbols = symbols.slice();
  const cachedQuotes: Record<string, LiveQuote> = {};
  if (health.healthy) {
    const rows = await readQuoteRows(base44, symbols);
    restSymbols = [];
    symbols.forEach((s) => {
      const row = rows.get(s);
      if (streamRowFresh(row)) {
        cachedQuotes[s] = quoteFromRow(s, row) as LiveQuote;
        noteQuoteSource(s, "stream");
      } else {
        restSymbols.push(s);
      }
    });
  }

  // The quote poll runs first, on a wall-clock cap of its own. The per-session
  // bridge answers one request at a time, so a degraded bridge can stretch the
  // serial quote reads far past any budget — the exact hang that 504'd whole
  // runs at the gateway wall. When the cap passes, the run proceeds with
  // whatever quotes landed; the history pulls below run either way.
  const QUOTE_BUDGET_MS = 45 * 1000;
  const withCap = (p: Promise<any>, capMs: number, fallback: any) =>
    Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(fallback), capMs))]);
  const quotes: Record<string, LiveQuote> = { ...cachedQuotes };
  let deadSession = false;
  if (restSymbols.length) {
    const rest = await withCap(
      readQuotes(sessionId, restSymbols), QUOTE_BUDGET_MS, { quotes: {}, deadSession: false },
    );
    Object.assign(quotes, rest.quotes);
    deadSession = rest.deadSession;
    restSymbols.forEach((s) => noteQuoteSource(s, rest.quotes[s] ? "rest" : "none"));
  }
  if (deadSession) {
    // The stored session has idled out — re-open it from the stored MT5
    // credentials and try the quotes once more against the fresh session.
    const renewed = await withDeadlineReject(renewBoardSession(base44), 60 * 1000, "Session re-open").catch(() => null);
    if (!renewed) {
      // Renewal failed: stop and report this poll — no retry loop, and the
      // dead session is never handed to the bar pulls below. The re-open is
      // capped: it must never hang the run.
      out.error = "Live feed session expired and renewal failed — stopping this poll";
      return out;
    }
    sessionId = renewed;
    const retry = await withCap(readQuotes(renewed, restSymbols), 15 * 1000, { quotes: {}, deadSession: false });
    Object.assign(quotes, retry.quotes);
    restSymbols.forEach((s) => noteQuoteSource(s, retry.quotes[s] ? "rest" : "none"));
  }
  symbols.forEach((s) => {
    if (!quotes[s]) out.missing.push(s);
  });
  out.quotes = quotes;

  // The housekeeping below — the REST-quote gauge and the warmth write that
  // keeps an active signal's shared row fresh — is the scheduled feed's work,
  // not a member's. Run on every chart poll it added several entity reads to
  // each one, on the same shared budget the chart's own history reads draw
  // from; spending that budget is what stopped charts loading at all. So a
  // member's read (persist === false) returns its quotes and leaves it to the
  // schedule, which refreshes every few minutes regardless.
  if (opts.persist !== false) {
    await publishQuoteSources(base44);
    // EVERY QUOTE THIS RUN FETCHED IS WRITTEN TO THE SHARED CACHE.
    //
    // This is the bug behind the three-hour-old prices. The scheduled poll
    // fetched a rotating slice of instruments every five minutes and then wrote
    // only the pairs that had an ACTIVE SIGNAL — so every other instrument's
    // cached row was written by nobody but a member's own 8-per-read refresh,
    // and sat at whatever age it was last touched. The rotation was running and
    // its quotes were being thrown away.
    const fetched = Object.values(quotes).filter(Boolean) as LiveQuote[];
    if (fetched.length) await persistQuotesToCache(base44, fetched);
  }

  // Which timeframes each symbol folds its quote into. The feed maintains every
  // timeframe the charts offer — the scanner's four frames plus the two short
  // frames members chart directly. M1 and M5 are not scanner frames, and because
  // of that they used to be maintained by nobody: the scheduled poll never
  // touched them and member reads persist nothing, so those charts only ever
  // showed the handful of bars folded by one-off diagnostic calls.
  // SHORT FRAMES FIRST. A run is budget-bounded and this list is the order a
  // symbol's frames are refreshed in, so with M1/M5 last an instrument reached
  // late in the run had its daily and 4-hour bars updated while its M5 edge —
  // the frame a chart is usually on — stayed hours old. The frames that go
  // stale fastest now come first: a run that runs out of time loses the long
  // frames, whose staleness costs nothing.
  const LIVE_FEED_TIMEFRAMES: string[] = ["M1", "M5", "M15", "H1", "H4", "D1", "M30"];
  const perSymbol: Record<string, string[]> = {};
  if (Array.isArray(opts.timeframes)) {
    symbols.forEach((s) => (perSymbol[s] = opts.timeframes as string[]));
  } else if (opts.timeframes && typeof opts.timeframes === "object") {
    symbols.forEach((s) => (perSymbol[s] = opts.timeframes[s] || LIVE_FEED_TIMEFRAMES));
  } else {
    symbols.forEach((s) => (perSymbol[s] = LIVE_FEED_TIMEFRAMES));
  }

  const meta = {
    source: "fxrelayer",
    sourceLabel: "FXRelayer · StarTrader MT5",
    failedOverFrom: null as string | null,
    assetType: null as string | null,
  };

  for (const symbol of symbols) {
    // The run must always answer inside the gateway window: once the total
    // budget is gone, the fold stops where it stands and returns what it has.
    if (Date.now() - runStartedAt >= RUN_BUDGET_MS) break;
    const entry = resolved.get(symbol)!;
    const quote = quotes[symbol];
    // The bars source is independent of the quotes. A symbol whose quote read
    // failed, or whose quote stamp has gone stale because its feed paused, can
    // still hold real history at the broker — so the catch-up and gap-heal
    // pulls below run either way, and a chart fills with real bars even when
    // no live price is available. Only the live fold needs a live quote.
    const foldable = Boolean(quote && quote.market_open);

    const symbolStartedAt = Date.now();
    for (const tf of perSymbol[symbol]) {
      // A symbol's own timeframe chain must also respect the run budget: seven
      // serial pulls and writes can outlive the window even when each one is
      // individually bounded — the run has to be able to stop between them.
      if (Date.now() - runStartedAt >= RUN_BUDGET_MS) break;
      try {
        const tfStartedAt = Date.now();
        const loaded = await loadTailChunk(base44, symbol, tf);
        // A refused read is not an empty series: no pull, no write, no fold.
        // The series keeps the bars it already holds and the next run asks
        // again — so a spent read budget can never be stored as an empty or
        // partial series.
        if (loaded.failed) {
          console.log(`[liveFeed] ${symbol}:${tf}: stored read refused — series left untouched this run`);
          continue;
        }
        const tail = loaded.tail;
        // The live edge is the last bar of the series as the read serves it —
        // off-grid copies dropped — so the folded candle always continues from
        // the newest real bar instead of jumping onto a phantom one.
        const existing: Candle[] = tail ? (loaded.tailBars ?? unpackBars(tail.bars)) : [];
        const ms = tfMs(tf);
        const bucket = foldable ? Math.floor(quote.ts / ms) * ms : Date.now();
        const lastBar = existing[existing.length - 1] || null;
        const writeKey = `${symbol}:${tf}`;
        // A series with no stored history yet is caught up immediately — real
        // bars pulled straight from the broker, ahead of the slow background
        // run. A short stretch of missing buckets between the last stored bar
        // and now is healed the same way. Both are throttled per series.
        let healed: Candle[] | null = null;
        let catchup = false;
        // A member's read (persist === false) never pulls bars from the broker: the broker answers one request at a
        // time, so a board of members' reads queued behind each other for minutes. Their reads serve the stored
        // series and the stream's quotes; the scheduled refresh and the stream keep the stored series current.
        const pullsAllowed = opts.persist !== false && Date.now() - runStartedAt < PULL_BUDGET_MS;
        const pullDeadline = Math.min(Date.now() + 60 * 1000, runStartedAt + RUN_BUDGET_MS);
        // How many whole slots the broker bar trail is behind the live quote.
        // A hole of a handful of slots is healed with a small recent pull;
        // only an outage-sized hole earns the full catch-up depth — a 2000-bar
        // pull per series on every poll is what outgrew the run window and
        // 504'd the whole schedule.
        const gapSlots = lastBar ? Math.floor((bucket - lastBar.t) / ms) : Infinity;
        // The live-edge audit (board instruments, short frames): the last six
        // closed slots are re-checked on every run. A slot with no stored bar —
        // or one still holding a tick-built placeholder — is pulled from the
        // broker inside this run, with real volume. The legacy trigger below
        // cannot see a missing slot behind the forming bar; this one exists so
        // that hole can never survive a run.
        let audited = false;
        if (
          TAIL_AUDIT_SYMBOLS.has(symbol) && TAIL_AUDIT_TFS.has(tf) &&
          pullsAllowed && existing.length &&
          Date.now() - (tailAuditBackoff.get(writeKey) || 0) >= TAIL_AUDIT_RETRY_MS
        ) {
          const auditBucket = Math.floor(Date.now() / ms) * ms;
          const holes: number[] = [];
          for (let k = 1; k <= TAIL_AUDIT_SLOTS; k += 1) {
            const slot = auditBucket - k * ms;
            if (isMarketClosedAt(symbol, slot)) continue; // a shut slot is legitimately empty
            const bar = existing.find((c) => c.t === slot);
            const knownElsewhere = loaded.otherTimes.has(slot);
            if ((!bar && !knownElsewhere) || (bar && (bar.v == null || bar.v < 0))) holes.push(slot);
          }
          if (holes.length) {
            tailAuditBackoff.set(writeKey, Date.now());
            audited = true;
            try {
              healed = await pullBars(sessionId, entry, tf, existing, Date.now() / 1000, pullDeadline, TAIL_AUDIT_BARS);
              if (healed) {
                console.log(`[liveFeed] ${symbol}:${tf}: edge audit pulled real bars for ${holes.map((t) => new Date(t).toISOString().slice(11, 16)).join(", ")}`);
              }
            } catch (e: any) {
              console.log(`edgeaudit ${symbol}:${tf}: ${String(e?.message || e).slice(0, 160)}`);
            }
          }
        }
        if (!existing.length && pullsAllowed && Date.now() - (catchupBackoff.get(writeKey) || 0) >= CATCHUP_RETRY_MS) {
          catchupBackoff.set(writeKey, Date.now());
          try {
            const pulled = await pullBars(sessionId, entry, tf, [], Date.now() / 1000, pullDeadline);
            if (pulled?.length) {
              healed = pulled;
              catchup = true;
            }
          } catch (e: any) {
            console.log(`catchup ${symbol}:${tf}: ${String(e?.message || e).slice(0, 160)}`);
          }
        } else if (
          !healed &&
          pullsAllowed &&
          existing.length &&
          ((lastBar && bucket - lastBar.t >= ms) ||
            // A closed slot holding a tick-built bar (folded from quotes, no
            // volume) is a stand-in, not history: once the broker's own M5 bar
            // exists for that closed slot, the pull below overwrites the
            // placeholder — its range and its volume included.
            existing.some((c) => c.v == null && c.t <= bucket - ms)) &&
          Date.now() - (gapBackoff.get(writeKey) || 0) >= GAP_RETRY_MS
        ) {
          gapBackoff.set(writeKey, Date.now());
          try {
            healed = await pullBars(
              sessionId, entry, tf, existing, Date.now() / 1000, pullDeadline,
              gapSlots > 24 ? CATCHUP_BARS : 120,
            );
          } catch (e: any) {
            console.log(`gapheal ${symbol}:${tf}: ${String(e?.message || e).slice(0, 160)}`);
          }
        }
        if (healed) console.log(`[liveFeed] ${symbol}:${tf}: pull ${healed.length} bars in ${Date.now() - tfStartedAt}ms`);
        // Nothing a quote fold or a backfill produced may reintroduce a bar
        // the market never traded: the write path prunes closed-window bars.
        // Without a foldable quote the stored tail is already clean — it went
        // through this prune on the write that stored it — so it is served
        // untouched rather than re-pruned on every poll.
        const merged = foldable
          ? pruneClosedBars(symbol, foldQuote(healed || existing, tf, quote), tf)
          : healed
            ? pruneClosedBars(symbol, healed, tf)
            : existing;

        // The write guard: appended bars must sit on the timeframe's grid,
        // inside a short recent window, and must not already exist in the
        // neighbouring chunks of the series — so the feed can never append a
        // duplicate or a shifted copy of a bar it already holds. A cold
        // series' initial catch-up keeps the broker-pull path's own window and
        // grid guards instead (there is nothing stored yet to duplicate).
        const nowMs = Date.now();
        const recentWindowMs = Math.max(6 * 60 * 60 * 1000, 6 * ms);
        const tailTimes = new Set(existing.map((c) => c.t));
        const minuteBased = ms % 60000 === 0;
        const guarded = existing.length
          ? merged.filter((c) => {
              // A bar ahead of its own timeframe's current slot cannot exist:
              // it is a fold built on a stamp from the future. It is never
              // written, and never served to a chart.
              if (c.t > nowMs + ms) return false;
              if (tailTimes.has(c.t)) return true; // the tail chunk's own content
              if (minuteBased && !isBarOnGrid(c.t, ms)) return false; // shifted copy
              if (c.t < nowMs - recentWindowMs) return false; // stale copy
              if (loaded.otherTimes.has(c.t)) return false; // duplicate of a neighbouring chunk
              return true;
            })
          : merged;
        // Only a quote that actually moved the bar is worth a write.
        const before = existing[existing.length - 1];
        const after = guarded[guarded.length - 1];
        const changed =
          !before ||
          !after ||
          guarded.length !== existing.length ||
          before.h !== after.h ||
          before.l !== after.l ||
          before.c !== after.c ||
          // A placeholder upgraded to the broker's real bar can change nothing
          // but its volume — that alone is worth the write.
          before.v !== after.v;

        // The scheduled poll persists every changed bar. A member's read
        // persists only when a bar rolled over, an immediate catch-up just
        // landed — or, for the short frames, at most once a minute — so live
        // charting still writes real ticks into the store without spending a
        // write on every poll.
        const rolled = guarded.length > existing.length;
        // A closed slot must never hold a tick-built bar in the store: the
        // fold's just-closed stand-ins (no volume) at the live edge are not
        // persisted — the slot stays empty until the pull lands the broker's
        // real bar, and the next run retries until it does. Older placeholders
        // further back are left for the heal pull to replace.
        // THE STORED BAR IS THE BROKER'S OWN BAR. A quote fold carries no
        // volume, and folding during feed quiet writes bars that never moved —
        // the zero-range flat runs found in EURUSD, GBPUSD and USDJPY M1.
        // Nothing quote-built is persisted any more: the forming bar is folded
        // live on the client, and the store only ever receives bars the broker
        // produced. A slot the pull has not landed yet stays empty for one run
        // and is filled by the next, which is what the tail audit is for.
        const persisted = guarded.filter((c) => c.v != null && c.v >= 0);
        const pLast = persisted[persisted.length - 1];
        const eLast = existing[existing.length - 1];
        const persistedChanged =
          !persisted.length || !existing.length
            ? true
            : persisted.length !== existing.length ||
              persisted[0].t !== existing[0].t ||
              pLast.t !== eLast.t ||
              pLast.c !== eLast.c ||
              pLast.v !== eLast.v;
        const writable =
          changed &&
          persistedChanged &&
          // Persisting past the run budget is how a backlog run died at the
          // gateway wall: once the budget is gone the fold answers from what
          // it has and the writes carry over to the next run.
          Date.now() - runStartedAt < RUN_BUDGET_MS &&
          (opts.persist !== false ||
            rolled ||
            catchup ||
            audited ||
            (MAINTAINED_TFS.has(tf) &&
              Date.now() - (lastLiveWrite.get(writeKey) || 0) >= LIVE_WRITE_MIN_MS));

        if (writable) {
          if (opts.persist === false && !rolled && !catchup) lastLiveWrite.set(writeKey, Date.now());
          const symbolMeta = { ...meta, assetType: symbolConfig(symbol)?.assetType || null };
          const fingerprints = new Map<string, string>(tail ? [[tail.key, tail.bars]] : []);
          const records = persistedChanged ? chunkRecords(symbol, tf, persisted, symbolMeta, fingerprints) : [];
          if (records.length) {
            const writeStartedAt = Date.now();
            // One guarded write: oversized records are split before they are
            // submitted, and a genuinely rejected write is logged loudly —
            // never retried silently, never left thinner than reported.
            await writeSeriesChunks(base44, records);
            console.log(`[liveFeed] ${symbol}:${tf}: wrote ${records.length} chunk(s) in ${Date.now() - writeStartedAt}ms`);
            // A backfill that moved bars ahead of the old chunk's anchor
            // rewrote the tail under a new key — the stale chunk has to go, or
            // its duplicate bars linger in the series forever. But the delete
            // only ever runs after the replacement is confirmed on the store:
            // the new record is re-read and its last bar checked against the
            // content that was written. A write that was skipped or lost must
            // never strand the series' newest bars behind a delete — the
            // ordering failure that wiped BTCUSD M1's live edge.
            if (tail && !records.some((r: any) => r.key === tail.key)) {
              const tailRecord = records[records.length - 1];
              let confirmed = false;
              try {
                const check = await base44.asServiceRole.entities.MarketCandle.filter(
                  { key: tailRecord.key },
                  { limit: 1, fields: ["bars"] },
                );
                const row = ((check?.items ?? check ?? []) as any[])[0];
                if (row) {
                  const written = unpackBars(row.bars);
                  const lastWritten = written[written.length - 1];
                  const lastOld = tail ? unpackBars(tail.bars).slice(-1)[0] : null;
                  confirmed = written.length > 0 && !!lastWritten && (!lastOld || lastWritten.t >= lastOld.t);
                }
              } catch {}
              if (confirmed) {
                // By record id: the tail key is a chunk key, and delete() takes
                // an id — the old call matched nothing, so the superseded tail
                // chunk stayed behind as a second copy of its bars.
                await base44.asServiceRole.entities.MarketCandle.deleteMany({ key: tail.key }).catch(() => null);
              } else {
                console.log(`[liveFeed] ${symbol}:${tf}: tail replacement not confirmed — old chunk ${tail.key} kept`);
              }
            }
          }
        }

        let barsForClient = merged;
        if (opts.includeHistory) {
          // The deep load reads the whole stored series and folds the freshest
          // quote onto it, so a chart opened right now carries the live edge
          // without waiting for the next poll. Held briefly in memory so
          // overlapping deep loads share one read, and served from memory when
          // the read is rate-limited — a chart must never open without its
          // history just because the store was busy. A symbol with no live
          // quote gets its stored history unfolded: a stale quote must never
          // invent a bar on the edge.
          const stored = await loadStoredCached(base44, symbol, tf, Math.min(Math.max(opts.limit || 2000, 50), 5000));
          const folded = foldable ? foldQuote(stored, tf, quote) : stored;
          // A chart is never handed a candle it cannot draw: anything stamped
          // past this timeframe's current slot is dropped here too.
          barsForClient = folded.filter((c: Candle) => c.t <= Date.now() + ms);
        }
        const chartBars = opts.limit ? barsForClient.slice(-opts.limit) : barsForClient;
        out.series[`${symbol}:${tf}`] = opts.includeHistory ? chartBars : guarded.slice(-TAIL_BARS);
      } catch (err: any) {
        console.log(`series ${symbol}:${tf} failed: ${String(err?.message || err).slice(0, 300)}`);
      }
    }
  }

  console.log(`[liveFeed] run done in ${Date.now() - runStartedAt}ms`);
  return out;
}

// One-time cleanup: walk every stored chunk of a series and drop the invented
// bars the fold wrote before the trading calendar gate existed. Chunks left
// with nothing real in them are deleted outright.
export async function purgeClosedHistory(base44: any, symbols?: string[]): Promise<Record<string, { chunksPruned: number; barsDropped: number; chunksDeleted: number }>> {
  const wanted: string[] = symbols || [...CORE_BOARD];
  const report: Record<string, { chunksPruned: number; barsDropped: number; chunksDeleted: number }> = {};
  for (const symbol of wanted) {
    const stats = { chunksPruned: 0, barsDropped: 0, chunksDeleted: 0 };
    let cursor: string | undefined;
    for (;;) {
      const page = await base44.asServiceRole.entities.MarketCandle.filter(
        { symbol },
        { limit: 200, cursor, fields: ["key", "timeframe", "bars"] },
      );
      const items = (page?.items ?? page ?? []).filter((r: any) => String(r.key || "").includes(CHUNK_MARK));
      for (const row of items) {
        let bars: Candle[] = [];
        try { bars = unpackBars(row.bars); } catch { continue; }
        const kept = pruneClosedBars(symbol, bars, row.timeframe);
        if (kept.length === bars.length) continue;
        stats.barsDropped += bars.length - kept.length;
        if (kept.length) {
          stats.chunksPruned += 1;
          const packed = JSON.stringify(kept.map((c) => [c.t, c.o, c.h, c.l, c.c, c.v]));
          if (packed.length > MAX_FIELD_CHARS) {
            // A merged chunk from an older writer can still run past the field
            // ceiling after pruning — re-chunk it instead of losing the write
            // to a silent rejection.
            const write = await writeSeriesChunks(base44, [{
              key: row.key, symbol, timeframe: row.timeframe,
              role: "tradeable", source: "fxrelayer", source_label: null,
              failover_from: null, asset_type: null,
              bars: packed, bar_count: kept.length,
              first_time: new Date(kept[0].t).toISOString(),
              last_time: new Date(kept[kept.length - 1].t).toISOString(),
              last_bar_ms: kept[kept.length - 1].t,
            }]);
            if (!write.failed.length) {
              await base44.asServiceRole.entities.MarketCandle.delete(row.id).catch(() => null);
            } else {
              console.error(`[store-write] prune of ${row.key} rejected — original chunk left in place`);
            }
          } else {
            try {
              await base44.asServiceRole.entities.MarketCandle.update(row.id, {
                bars: packed,
                bar_count: kept.length,
              });
            } catch (writeErr: any) {
              console.error(`[store-write] REJECTED update ${row.key} (${kept.length} bars, ${packed.length} chars): ${String(writeErr?.message || writeErr).slice(0, 300)}`);
            }
          }
        } else {
          stats.chunksDeleted += 1;
          await base44.asServiceRole.entities.MarketCandle.delete(row.id).catch(() => null);
        }
      }
      cursor = page?.next_cursor;
      if (!cursor || !(page?.has_more ?? Boolean(cursor))) break;
    }
    report[symbol] = stats;
    tailCache.clear();
    deepCache.clear();
  }
  return report;
}

// ── The shared quote cache ───────────────────────────────────────────────────
//
// Every member's board reads live prices through ONE server-side cache, held
// in the QuoteCache entity so every client — and every server instance — sees
// the same quote. A symbol is refreshed from FXRelayer at most once a second
// while its market trades, and at most every 30 seconds while it is shut, no
// matter how many members are watching. No client ever touches FXRelayer.
export interface SharedQuoteResult {
  quotes: Record<string, LiveQuote>;
  error: string | null;
  // True when any price in this answer is an older stored value served because
  // the fresh read could not land. The read still answers — it never fails on it.
  stale?: boolean;
  // The re-entry window and every live signal's exit stamp, so the board can
  // show the countdown from the server's own clock.
  reentry?: {
    window_ms: number;
    gates: Record<string, { left_at: number | null; until: number | null; out: boolean }>;
  };
}

// ── Entry-zone gate markers ──────────────────────────────────────────────────
//
// The swipe lane's server-side gate needs to know when price LEFT a signal's
// entry zone, so a member can only enter while price sits in the zone — or
// returns to it inside the re-entry window after leaving. The quote cache
// stamps that: one tiny marker per signal, written only on a zone crossing,
// never per tick. The same markers ride back with the quotes so the card can
// count the window down. The gate itself lives in swipeGate.ts.
const ZONE_SCAN_MIN_MS = 5000;
const zoneScanAt = { at: 0 };
// The markers last read, handed to the board with its quotes so each card can
// count its own window down from the server's exit stamp. Display only — the
// gate always reads the stored row, never this.
const zoneGateCache: { gates: Record<string, any> } = { gates: {} };

async function stampZoneGates(base44: any, symbols: string[], quotes: Record<string, LiveQuote>) {
  const now = Date.now();
  if (now - zoneScanAt.at < ZONE_SCAN_MIN_MS) return zoneGateCache.gates;
  zoneScanAt.at = now;
  try {
    const page = await base44.asServiceRole.entities.Signal.filter(
      { status: { $in: ['active', 'tp1_hit'] }, pair: { $in: symbols } },
      { limit: 100 },
    );
    const signals = page?.items ?? page ?? [];
    if (!signals.length) {
      zoneGateCache.gates = {};
      return zoneGateCache.gates;
    }
    const gatesPage = await base44.asServiceRole.entities.ZoneGate.filter(
      { key: { $in: signals.map((s: any) => String(s.id)) } },
      { limit: 100 },
    );
    const gates = new Map<string, any>((gatesPage?.items ?? gatesPage ?? []).map((g: any) => [String(g.key), g]));
    const stamp = new Date().toISOString();
    const out: Record<string, any> = {};
    for (const sig of signals) {
      const key = String(sig.id);
      const rec = gates.get(key);
      const leftAt = rec?.zone_left_at != null ? Number(rec.zone_left_at) : null;
      let nextLeft: number | null = leftAt;
      let nextOut = Boolean(rec?.zone_out);
      const q = quotes[sig.pair];
      // The one shared entry rule, judged on the fill-side price — a zone
      // written high-to-low (or a single price) reads exactly as it does on
      // the gate, the board and the desk. The window's clock starts when the
      // ENTRY closes (price in profit beyond the zone, or at the stop), never
      // merely because price sat outside the zone on its not-in-profit side,
      // where the entry is still open.
      const verdict = q ? entryVerdict(sig, q, sig.pair) : null;
      if (verdict?.ok && verdict.price != null) {
        const entryOpen = verdict.open;
        // A window that has already run out is never restarted: once a signal's
        // entry has closed for good it stays closed, so the finished exit stamp
        // is kept even when price leaves the zone again.
        const spent = leftAt !== null && now - leftAt > REENTRY_WINDOW_MS;
        if (!entryOpen) {
          if (!rec) {
            nextLeft = now;
            nextOut = true;
            await base44.asServiceRole.entities.ZoneGate.upsert(
              [{ key, symbol: sig.pair, zone_left_at: now, zone_out: true, updated_at: stamp }],
              { key: "key" },
            ).catch(() => null);
          } else if (!rec.zone_out) {
            nextOut = true;
            if (!spent) nextLeft = now;
            await base44.asServiceRole.entities.ZoneGate.update(rec.id, {
              zone_out: true,
              ...(spent ? {} : { zone_left_at: now }),
              updated_at: stamp,
            }).catch(() => null);
          }
        } else if (rec && rec.zone_out) {
          // Entry open again: keep the exit time — the gate judges the return
          // against it, and only a successful swipe clears the marker.
          nextOut = false;
          await base44.asServiceRole.entities.ZoneGate.update(rec.id, { zone_out: false, updated_at: stamp }).catch(() => null);
        }
      }
      if (nextLeft !== null || nextOut) {
        out[key] = {
          left_at: nextLeft,
          until: nextLeft !== null ? nextLeft + REENTRY_WINDOW_MS : null,
          out: nextOut,
        };
      }
    }
    zoneGateCache.gates = out;
    return out;
  } catch {
    return zoneGateCache.gates;
  }
}

const QUOTE_ROW_CACHE_MS = 800;
// The two clocks a member's price read answers inside: the session probe, and
// the whole REST fan-out behind it. Both are well inside the gateway's window,
// so a slow bridge fails fast and the next read goes through.
const QUOTE_SESSION_CAP_MS = 15 * 1000;
const QUOTE_FANOUT_CAP_MS = 8 * 1000;
// How many instruments one price read refreshes straight from the bridge. The
// bridge answers roughly one quote every quarter second, so refreshing thirty
// at once made every read take eight seconds and the price on screen was
// permanently "Delayed". A read now refreshes the instruments the screen asked
// for first (its own pair, within a tick) and a few of the stalest others; the
// rotating scheduled feed carries the rest.
const QUOTE_REFRESH_PER_READ = 8;
// The shared-cache write throttle. Every write is pushed straight to the open
// tabs, so this is the floor on how fresh a member's price can be; two seconds
// keeps the tick flowing without flooding the write budget.
const QUOTE_WRITE_MIN_MS = Math.max(250, Number(process.env.QUOTE_WRITE_MIN_MS) || 500); // was 2000 on Base44 (entity rate limit); our own database takes it
const quoteReadCache = new Map<string, { at: number; rows: any[] }>();
const lastQuoteWrite = new Map<string, number>();
// The last stored rows this instance read, and the last price it served for
// each symbol. Both exist so a throttled store or a broker that will not answer
// still leaves the member with prices — marked stale — instead of a 500.
let lastRowsMem: any[] | null = null;
const lastServed = new Map<string, LiveQuote>();

// ── Active-signal warmth ─────────────────────────────────────────────────────
// Every symbol with an active signal on the board keeps a warm cache row for
// as long as the signal is live. The scan costs one small database read at
// most every five seconds per instance, and the writes ride the same
// per-symbol throttle as every other quote write — a live signal can never
// flood the logs or the broker.
const ACTIVE_SIGNAL_SCAN_MS = 5000;
let activeScanAt = 0;
let activePairsMemo: string[] = [];

export async function activeSignalPairs(base44: any): Promise<string[]> {
  const now = Date.now();
  if (now - activeScanAt < ACTIVE_SIGNAL_SCAN_MS) return activePairsMemo;
  activeScanAt = now;
  try {
    const page = await base44.asServiceRole.entities.Signal.filter(
      { status: "active", archived: { $ne: true } },
      { limit: 100, fields: ["pair"] },
    );
    const items = page?.items ?? page ?? [];
    activePairsMemo = Array.from(
      new Set(items.map((s: any) => String(s.pair || "").trim().toUpperCase()).filter(Boolean)),
    );
  } catch {
    // A failed scan keeps the last known list — warmth never flickers off
    // because of one throttled read.
  }
  return activePairsMemo;
}

// One write path for the shared quote cache — the member poll, the scheduled
// feed and the swipe lane all persist through here, so a symbol is written at
// most once every three seconds no matter who refreshed it. A swipe write
// skips the throttle: the gate reads the row immediately after it.
export async function persistQuotesToCache(base44: any, quotes: LiveQuote[], opts: { force?: boolean } = {}) {
  if (!quotes.length) return;
  const now = Date.now();
  const writable = quotes.filter((q) => opts.force || now - (lastQuoteWrite.get(q.symbol) || 0) >= QUOTE_WRITE_MIN_MS);
  if (!writable.length) return;
  writable.forEach((q) => lastQuoteWrite.set(q.symbol, now));
  await base44.asServiceRole.entities.QuoteCache.upsert(
    writable.map((q) => ({
      symbol: q.symbol,
      broker_symbol: q.broker_symbol,
      bid: q.bid,
      ask: q.ask,
      mid: q.mid,
      quote_ts: q.ts,
      market_open: q.market_open,
      synced_at: now,
      clock_offset_ms: getBrokerClockOffset(),
    })),
    { key: "symbol" },
  ).catch(() => null);
}

// ── The swipe lane's own quote read ──────────────────────────────────────────
// A swipe never depends on the background cache being warm. It resolves the
// signal's instrument to the broker's exact symbol first, then reads ONE
// fresh quote straight from FXRelayer through the board's shared session —
// the same read path, inflight dedup and 8-second clock every other quote
// read uses — and writes it to the shared cache before the gate's checks run.
// The member's trading session is never touched. If the broker cannot answer
// inside that clock, the swipe refuses plainly and places nothing.
export async function refreshQuoteForSwipe(
  base44: any,
  internal: string,
  brokerSymbol: string,
): Promise<{ quote: LiveQuote | null; fetchedMs: number | null; error: string | null }> {
  const startedAt = Date.now();
  let sessionId: string | null = null;
  try {
    sessionId = await withDeadlineReject(resolveBoardSession(base44), 15 * 1000, "Swipe quote session resolve");
  } catch {
    sessionId = null;
  }
  if (!sessionId) {
    return { quote: null, fetchedMs: null, error: "No approved FXRelayer session available to quote through" };
  }
  // minFreshMs 0 = the in-memory cache never answers this: it is always a
  // fresh upstream read for the resolved broker symbol.
  const { quote } = await fetchBrokerQuote(base44, sessionId, brokerSymbol, 0);
  if (!quote) {
    return {
      quote: null,
      fetchedMs: Date.now() - startedAt,
      error: "The broker price is unavailable right now",
    };
  }
  // The shared cache is keyed by the internal symbol; the quote itself keeps
  // the broker's name it was read under.
  quote.symbol = internal;
  await persistQuotesToCache(base44, [quote], { force: true });
  return { quote, fetchedMs: Date.now() - startedAt, error: null };
}

export async function getSharedQuotes(base44: any, symbols?: string[]): Promise<SharedQuoteResult> {
  // The universe comes from the snapshot row, and a read that fails falls back
  // to whatever this instance last built: a price read never dies on it.
  let u: any = UNIVERSE;
  try {
    u = await universeFor(base44);
  } catch (e: any) {
    console.log(`[quoteCache] universe read failed: ${String(e?.message || e).slice(0, 140)}`);
  }
  // Every symbol with an active signal on the board rides the same poll so
  // its cache row stays warm while a signal is live — the same read path, the
  // same once-a-second refresh throttle and the same write throttle.
  const signalPairs = await activeSignalPairs(base44);
  // A member's chart read names what it needs and every one of them is served:
  // the old 24-symbol cap silently dropped most of a busy screen's instruments,
  // so a pair on screen could sit with no price at all. A chart also marks its
  // instrument as requested — persisted — so the scheduled feed keeps feeding
  // it after the member's screen closes.
  const asked = Array.isArray(symbols) && symbols.length ? symbols : [...CORE_BOARD];
  const wanted: string[] = Array.from(new Set([...asked, ...CORE_BOARD, ...signalPairs.slice(0, 20)])).slice(0, 80);
  const result: SharedQuoteResult = { quotes: {}, error: null };
  if (!wanted.length) return result;
  if (Array.isArray(symbols) && symbols.length) {
    await hydrateRequested(base44);
    symbols.forEach((s) => markRequested(s));
  }

  // Capped: the shared quote cache must always answer inside its own window. A
  // degrading bridge walks every stored session and every symbol's REST read
  // through one serial queue, and uncapped that fan-out outlives the gateway —
  // the member's price read then never comes back at all.
  // The session is resolved only when a quote actually has to be fetched: a read
  // that the stored rows can answer never pays for a probe. That probe, run on
  // every read, is what made the first price read of a fresh instance take ten
  // seconds while the price sat there already stored.
  let sessionId: string | null = null;
  const sessionFor = async (): Promise<string | null> => {
    if (sessionId) return sessionId;
    sessionId = await capRace(resolveBoardSession(base44), QUOTE_SESSION_CAP_MS, null);
    return sessionId;
  };

  // The stored rows are shared through a sub-second memory cache as well: a
  // member's board reads every second, and a fresh database read per poll on
  // top of the chart polls is what was tripping the entity rate limit.
  const cacheKey = wanted.join("|");
  const memo = quoteReadCache.get(cacheKey);
  let items: any[];
  if (memo && Date.now() - memo.at < QUOTE_ROW_CACHE_MS) {
    items = memo.rows;
  } else {
    // A refused or throttled read is NOT a failed price read: the last rows this
    // instance saw are used, and every symbol is then refreshed from the broker
    // on its own — which is how a busy store stops turning into a 500.
    try {
      const page = await base44.asServiceRole.entities.QuoteCache.filter({ symbol: { $in: wanted } }, { limit: 80 });
      items = page?.items ?? page ?? [];
      lastRowsMem = items;
      quoteReadCache.set(cacheKey, { at: Date.now(), rows: items });
    } catch (e: any) {
      console.log(`[quoteCache] stored row read refused: ${String(e?.message || e).slice(0, 140)}`);
      items = lastRowsMem || [];
    }
  }
  const stored = new Map<string, any>(items.map((r: any) => [r.symbol, r]));
  // A cold server instance picks the calibrated offset back up from the
  // cache, so a shut market's stamp is corrected on the very first read. The
  // rows were just read, so the seed costs no extra database call.
  await seedBrokerClockOffset(base44, items);

  const now = Date.now();
  const health = await readStreamHealth(base44);
  const stale: string[] = [];
  wanted.forEach((s) => {
    const rec = stored.get(s);
    if (!rec) {
      stale.push(s);
      return;
    }
    // "Open" means the broker's own stamp on the cached quote is recent; the
    // throttle reads when WE last refreshed, not when the broker did, so a
    // quiet market cannot be re-fetched every request.
    const open = now - Number(rec.quote_ts || 0) < QUOTE_FRESH_MS;
    const age = now - Number(rec.synced_at || 0);
    // The stream rule: while the relay is healthy, a row the stream wrote IS
    // this symbol's quote — served as-is, with no REST read for it. A row
    // outside the stream's own cadence is a leftover, so that symbol alone
    // falls back to REST and returns to the stream when fresh rows resume.
    const streamFed = health.healthy && streamRowFresh(rec, now);
    if (streamFed || age < (open ? SHARED_QUOTE_TTL_MS : SHUT_REFRESH_MS)) {
      result.quotes[s] = {
        symbol: s,
        broker_symbol: rec.broker_symbol || UNIVERSE?.byInternal.get(s)?.broker || s,
        bid: Number(rec.bid),
        ask: Number(rec.ask),
        mid: Number(rec.mid),
        ts: Number(rec.quote_ts || 0),
        market_open: Boolean(rec.market_open),
      };
      noteQuoteSource(s, streamFed ? "stream" : "cache");
    } else {
      stale.push(s);
    }
  });

  if (stale.length) {
    // Every quote lands in the answer the moment its own read does, so a fan-out
    // that runs past its cap still returns the prices that arrived instead of
    // discarding them all with the wait.
    const quotes: Record<string, LiveQuote> = {};
    // What the screen asked for comes first; then the stalest of the rest.
    const priority = stale.filter((s) => asked.includes(s));
    const rest = stale
      .filter((s) => !asked.includes(s))
      .sort((a, b) => Number(stored.get(a)?.synced_at || 0) - Number(stored.get(b)?.synced_at || 0));
    const refresh = [...priority, ...rest].slice(0, QUOTE_REFRESH_PER_READ);
    const read = async (sid: string) => {
      let deadSession = false;
      await Promise.allSettled(
        refresh.map(async (s) => {
          const value = await fetchBrokerQuote(base44, sid, UNIVERSE?.byInternal.get(s)?.broker || s, SHARED_QUOTE_TTL_MS)
            .catch(() => null);
          if (value?.deadSession) deadSession = true;
          if (value?.quote) quotes[s] = value.quote;
        }),
      );
      return { deadSession };
    };

    const sid = await sessionFor();
    if (!sid) {
      // No session to read through: the answer is still an answer — the stored
      // prices, marked stale, with the reason — never a 500.
      result.error = "No approved FXRelayer session available to quote through";
      result.stale = true;
    } else {
      let { deadSession } = await capRace(read(sid), QUOTE_FANOUT_CAP_MS, { deadSession: false });
      if (deadSession) {
        // Capped: the quote-cache refresh must answer inside its own window even
        // when the bridge is degrading and the re-open walks every credential.
        const renewed = await capRace(renewBoardSession(base44), QUOTE_SESSION_CAP_MS, null);
        if (renewed) await capRace(read(renewed), QUOTE_FANOUT_CAP_MS, {});
      }
    }

    // Persisting rides the one shared, throttled write path — the same one
    // the scheduled feed and the swipe lane use.
    await persistQuotesToCache(base44, stale.filter((s) => quotes[s]).map((s) => quotes[s]));
    Object.assign(result.quotes, quotes);
    stale.forEach((s) => noteQuoteSource(s, quotes[s] ? "rest" : "none"));
  }

  // Whatever did not land this time is answered with the last price this
  // instance served — never with nothing, and never with a 500. The row is
  // marked stale so no screen can present it as a live tick.
  wanted.forEach((s) => {
    const q = result.quotes[s];
    if (q) {
      lastServed.set(s, q);
      return;
    }
    const previous = lastServed.get(s);
    if (previous) {
      result.quotes[s] = { ...previous, market_open: false } as LiveQuote;
      result.stale = true;
    }
  });

  // Entry-zone gate markers, stamped from the freshest quotes on a throttle —
  // and handed back with the quotes so no card has to ask for them separately.
  result.reentry = {
    window_ms: REENTRY_WINDOW_MS,
    gates: await stampZoneGates(base44, wanted, result.quotes),
  };

  await publishQuoteSources(base44);
  return result;
}