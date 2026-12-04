// THE TAIL REFRESH — every charted series kept at its edge, in priority order.
//
// The scheduled refresh used to walk the queue instrument by instrument, so the
// order was decided by where a symbol happened to sit in the list rather than by
// how stale its bars were. An instrument four bars behind could wait behind one
// that was already current, and a frame nobody had opened could sit at the back
// of the rotation for hours.
//
// This is the same job, ordered by staleness instead:
//
//   1. the busiest instruments' M1 and M5, every run, most-behind first;
//   2. then every other series in the chart scope, longest-stale first, so
//      nothing waits behind a fixed order.
//
// Each series pulls ONLY the missing tail — from a few bars before its newest
// stored bar to now, grid-aligned to its own broker clock — and the tail is
// written through the same appendRecords / writeSeriesChunks path everything
// else uses. Nothing deepens history here, so one run can carry many series.
//
// It reads broker history and writes candle chunks, and nothing else: no order,
// no position, no session opened, closed, reset or rebound (the caller's live
// session is reused), no record deleted except chunk keys the append itself
// supersedes.

import { backfillSeries } from "../fxrelayer/bars.ts";
import { loadUniverse, resolveSymbol, type UniverseEntry } from "../fxrelayer/universe.ts";
import { trueSecToBrokerSec, brokerSecToTrueMs, isBarOnGrid } from "../fxrelayer/clock.ts";
import { appendRecords } from "./append.ts";
import { writeSeriesChunks } from "./writeChunks.ts";
import { unpackBars } from "./store.ts";
import { isUtcSessionSymbol } from "./timeframes.ts";
import { isMarketClosedAt } from "./hours.ts";
import { scopeSymbols } from "./scope.ts";

const TF_SECONDS: Record<string, number> = {
  M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400,
};
// The frames the chart offers, shortest first — the order a tie is broken in.
const TAIL_TFS = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"];
// The busiest instruments: their M1 and M5 are refreshed on every run.
export const TAIL_BUSY = [
  "XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "GBPJPY", "XAGUSD",
  "US30", "NAS100", "SPX500", "GER40", "BTCUSD", "ETHUSD",
];
// One run's wall-clock budget. The platform cap is five minutes; this leaves
// room for the live feed and the keepalive that share the schedule.
const BUDGET_MS = 150 * 1000;
// Bars of overlap before the newest stored bar: makes the append idempotent.
const OVERLAP_BARS = 3;
// A series with nothing stored is seeded with a real run of history: 500 bars,
// and 250 for a daily series, which is as far back as one pull needs to go.
const SEED_BARS = 500;
const SEED_BARS_D1 = 250;
const INDEX_PAGE = 500;

type Candle = { t: number; o: number; h: number; l: number; c: number; v: number | null };

// A ZERO-BAR ANSWER FOR AN OPEN MARKET IS A FAILED READ, NOT AN EMPTY SERIES.
// The market is open, the series has bars either side of the window, and the
// broker answered with nothing — so the series goes on this back-off instead of
// being asked again on the next pass, and the run reports why it stopped rather
// than working through the rest of the queue the same way.
const ZERO_BACKOFF_MS = 10 * 60 * 1000;
const MAX_ZERO_PER_RUN = 3;
const zeroBackoff = new Map<string, number>();

export interface TailOptions {
  sessionId: string;
  maxPages?: number;
  seriesPerRun?: number;
  maxSymbols?: number;
  seedsPerRun?: number;
  symbols?: string[];
  timeframes?: string[];
}

export interface TailSeries {
  symbol: string;
  timeframe: string;
  behind_bars: number | null;
}

// The newest stored bar of every series, in one walk of the store — so the plan
// can be ordered by staleness before a single broker call is made.
async function seriesIndex(base44: any): Promise<Map<string, number>> {
  const index = new Map<string, number>();
  let cursor: string | undefined;
  for (let page = 0; page < 8; page += 1) {
    const res: any = await base44.asServiceRole.entities.MarketCandle
      .filter({}, { limit: INDEX_PAGE, cursor, fields: ["symbol", "timeframe", "last_bar_ms"] })
      .catch(() => null);
    if (!res) break;
    ((res?.items ?? res ?? []) as any[]).forEach((r) => {
      const t = Number(r?.last_bar_ms);
      const key = `${r?.symbol}|${r?.timeframe}`;
      if (!Number.isFinite(t) || t <= 0) return;
      if (!index.has(key) || (index.get(key) as number) < t) index.set(key, t);
    });
    cursor = res?.next_cursor;
    if (!cursor) break;
  }
  return index;
}

// The newest bar the market should have produced by now: the current bucket,
// walked back over any shut hours, then one more bar back because the current
// bucket is still forming. The grid comes from the series' own newest bar, so a
// daily series opening at 21:00 is not called stale forever.
function expectedLastBar(symbol: string, stepMs: number, lastMs: number, nowMs: number, klass?: string): number {
  const phase = lastMs ? ((lastMs % stepMs) + stepMs) % stepMs : 0;
  let bucket = Math.floor((nowMs - phase) / stepMs) * stepMs + phase;
  for (let i = 0; i < 400 && bucket > 0 && isMarketClosedAt(symbol, bucket, klass); i += 1) bucket -= stepMs;
  return bucket - stepMs;
}

export async function runTailRefresh(base44: any, opts: TailOptions) {
  const started = Date.now();
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const maxPages = Math.min(Math.max(Number(opts.maxPages) || 2, 1), 40);
  const seriesPerRun = Math.min(Math.max(Number(opts.seriesPerRun) || 80, 1), 400);
  const maxSymbols = Math.min(Math.max(Number(opts.maxSymbols) || 12, 1), 60);
  const wantedTfs = Array.isArray(opts.timeframes) && opts.timeframes.length
    ? opts.timeframes.map((t) => String(t).toUpperCase()).filter((t) => TF_SECONDS[t])
    : TAIL_TFS;

  const universe = await loadUniverse(base44);

  // The instruments in scope: what the chart offers, plus anything explicitly
  // asked for. A symbol the broker does not list is reported, never guessed at.
  const asked = Array.isArray(opts.symbols) && opts.symbols.length
    ? opts.symbols.map((s) => String(s).toUpperCase())
    : scopeSymbols();
  const scope: { symbol: string; entry: UniverseEntry }[] = [];
  const unresolved: string[] = [];
  asked.forEach((symbol) => {
    const entry = resolveSymbol(universe, symbol);
    if (!entry) unresolved.push(symbol);
    else scope.push({ symbol, entry });
  });

  const index = await seriesIndex(base44);
  const indexLast = (symbol: string, tf: string) => index.get(`${symbol}|${tf}`) || 0;

  // ── The plan: busiest M1/M5 first, then everything else, longest-stale first ─
  const plan: TailSeries[] = [];
  const rank = (tf: string) => {
    const i = wantedTfs.indexOf(tf);
    return i === -1 ? wantedTfs.length : i;
  };
  scope.forEach(({ symbol, entry: uni }) => {
    wantedTfs.forEach((tf) => {
      const stepMs = TF_SECONDS[tf] * 1000;
      const last = indexLast(symbol, tf);
      const behind = last
        ? Math.max(0, Math.round((expectedLastBar(symbol, stepMs, last, nowMs, uni.klass) - last) / stepMs))
        : null;
      plan.push({ symbol, timeframe: tf, behind_bars: behind });
    });
  });
  // A series with nothing stored is NOT "infinitely stale". Sorting it that way
  // is what put a handful of empty series at the head of every run and let them
  // spend it, starving the instruments that actually had bars to extend. Series
  // with no stored bars now go to their own seed queue, worked one at a time
  // after the tails; they can never push a real tail back.
  const staleOf = (s: TailSeries) => (s.behind_bars == null ? 0 : s.behind_bars);
  const warm = plan.filter((s) => s.behind_bars != null);
  const cold = plan
    .filter((s) => s.behind_bars == null)
    .sort((a, b) => rank(a.timeframe) - rank(b.timeframe) || (a.symbol < b.symbol ? -1 : 1));
  const busy = warm.filter((s) => TAIL_BUSY.includes(s.symbol) && (s.timeframe === "M1" || s.timeframe === "M5"));
  const rest = warm.filter((s) => !busy.includes(s));
  busy.sort((a, b) => staleOf(b) - staleOf(a) || rank(a.timeframe) - rank(b.timeframe));
  rest.sort((a, b) => staleOf(b) - staleOf(a) || rank(a.timeframe) - rank(b.timeframe));
  const ordered = [...busy, ...rest];

  // ── Processing ────────────────────────────────────────────────────────────
  const chunksBySymbol = new Map<string, any[]>();
  const readChunks = async (symbol: string) => {
    if (chunksBySymbol.has(symbol)) return chunksBySymbol.get(symbol) as any[];
    const rows: any[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 40; page += 1) {
      const res: any = await base44.asServiceRole.entities.MarketCandle.filter(
        { symbol },
        { limit: 500, cursor, fields: ["id", "key", "timeframe", "bars", "last_bar_ms"] },
      ).catch(() => null);
      if (!res) break;
      rows.push(...((res?.items ?? res ?? []) as any[]));
      cursor = res?.next_cursor;
      if (!cursor) break;
    }
    chunksBySymbol.set(symbol, rows);
    return rows;
  };

  const report: any[] = [];
  // The raw page metadata of the instruments the owner watches, kept in the
  // stored run report. Without it a zero-bar answer is a rumour: this records
  // exactly what was sent, what window came back, the clock offset used and the
  // first/last bar the broker returned, so the answer can be read, not guessed.
  const rawWatched: any[] = [];
  const WATCHED = new Set(["BTCUSD", "ETHUSD", "EURUSD", "XAUUSD", "US30"]);
  const symbolsTouched = new Set<string>();
  let budgetHit = false;
  let stopReason: string = "done";
  // Seeds are expensive (a full cold history), so only a few are taken a run,
  // one at a time, with a pause between them.
  const seedPerRun = Math.min(Math.max(Number(opts.seedsPerRun) || 6, 1), 20);
  let seeded = 0;
  let zeroOpen = 0;

  const queue: { item: TailSeries; seed: boolean }[] = [
    ...ordered.map((item) => ({ item, seed: false })),
    ...cold.map((item) => ({ item, seed: true })),
  ];

  for (const { item, seed } of queue) {
    if (report.length >= seriesPerRun) { budgetHit = true; stopReason = "series_cap"; break; }
    if (!symbolsTouched.has(item.symbol) && symbolsTouched.size >= maxSymbols) {
      budgetHit = true; stopReason = "symbols_cap"; break;
    }
    if (Date.now() - started > BUDGET_MS) { budgetHit = true; stopReason = "time_budget"; break; }

    const entry = scope.find((s) => s.symbol === item.symbol) as { symbol: string; entry: UniverseEntry };
    const tf = item.timeframe;
    const step = TF_SECONDS[tf];
    const stepMs = step * 1000;
    const seriesStart = Date.now();
    const push = (status: string, extra: Record<string, any> = {}) =>
      report.push({
        symbol: item.symbol, broker: entry.entry.broker, timeframe: tf,
        status, behind_bars: item.behind_bars, seed, error: null, ...extra,
      });

    // A shut market is not staleness: a closed series is correct as it stands.
    // Crypto is judged by its class, so a coin is never parked as closed.
    if (isMarketClosedAt(item.symbol, nowMs, entry.entry.klass)) { push("market_closed"); continue; }
    if (item.behind_bars === 0) { push("skipped_fresh"); continue; }
    // Answered with nothing minutes ago while the market was open: it sits out
    // its back-off rather than being asked again this pass.
    if (Date.now() < (zeroBackoff.get(`${item.symbol}|${tf}`) || 0)) { push("skipped_backoff"); continue; }

    symbolsTouched.add(item.symbol);
    const chunks = await readChunks(item.symbol);
    const mine = chunks.filter((r: any) => String(r.timeframe || "") === tf && String(r.key || "").includes("#"));
    const sorted: Candle[] = [];
    for (const row of mine) {
      try { sorted.push(...unpackBars(row.bars)); } catch { /* a broken chunk is skipped, never fatal */ }
    }
    sorted.sort((a, b) => a.t - b.t);
    const lastStored = sorted.length ? sorted[sorted.length - 1].t : 0;

    // Only the missing stretch: a few bars of overlap back from the newest
    // stored bar, and never further back than one pull can carry, so the
    // window always reaches now and the newest bars are the ones that land.
    // A series with nothing stored is seeded instead — a real run of history to
    // paint from (daily series get their own, shorter run).
    const seedBars = tf === "D1" ? SEED_BARS_D1 : SEED_BARS;
    const tailBars = Math.max(6, maxPages * 400);
    // A chunk written before the newest-bar stamp existed carries bars but no
    // stamp, so the plan called the series empty. The bars are the authority:
    // with any stored bar in hand this is a TAIL, never a seed.
    const coldStart = seed && !lastStored;
    if (coldStart && seeded >= seedPerRun) { budgetHit = true; stopReason = "seed_cap"; break; }
    const fromSec = coldStart
      ? nowSec - step * seedBars
      : Math.max(
          Math.floor(lastStored / 1000) - step * OVERLAP_BARS,
          nowSec - step * (tailBars + OVERLAP_BARS),
        );

    let res: any;
    try {
      res = await backfillSeries(opts.sessionId, entry.entry.broker, {
        timeframe: tf,
        from: trueSecToBrokerSec(fromSec),
        to: trueSecToBrokerSec(nowSec),
        // The window in true UTC too: the client converts it onto the broker's
        // clock itself, so a wrong hour is caught and rebuilt inside the walk
        // instead of coming back as an empty page for a future window.
        true_from: fromSec,
        true_to: nowSec,
        max_pages: seed ? 24 : maxPages + 4,
      });
    } catch (e: any) {
      const msg = String(e?.message || e).slice(0, 200);
      push("error", { error: msg });
      // A session that is no longer live is not retried into: the run stops and
      // says so, and the next run uses whatever live session it finds.
      if (/session|unauthor|forbidden|expired|401|403/i.test(msg)) { stopReason = "session"; break; }
      continue;
    }
    if (WATCHED.has(item.symbol)) {
      const raw = (res?.bars as number[][]) || [];
      rawWatched.push({
        symbol: item.symbol,
        timeframe: tf,
        status: raw.length ? "bars_returned" : "zero_bars",
        sent: {
          timeframe: tf,
          from: trueSecToBrokerSec(fromSec),
          to: trueSecToBrokerSec(nowSec),
          true_from: fromSec,
          true_to: nowSec,
          max_pages: seed ? 24 : maxPages + 4,
        },
        window: res?.window ?? null,
        // Every window the pull was split into, and whether the whole range
        // was covered — a short pull is reported as partial, never as whole.
        windows_sent: res?.windows_sent ?? null,
        partial: res?.partial === true,
        clock_offset_ms: res?.clock_offset_ms ?? null,
        bars: raw.length,
        first_bar: raw.length ? new Date(brokerSecToTrueMs(raw[0][0])).toISOString() : null,
        last_bar: raw.length ? new Date(brokerSecToTrueMs(raw[raw.length - 1][0])).toISOString() : null,
        behind_bars: item.behind_bars,
      });
    }
    if (!res?.bars?.length) {
      // NEVER ACCEPTED AS EMPTY. Recorded as an empty answer for an OPEN market,
      // the series sits out a ten-minute back-off, and after a few of them the
      // run stops and says so instead of looping through the queue.
      zeroBackoff.set(`${item.symbol}|${tf}`, Date.now() + ZERO_BACKOFF_MS);
      zeroOpen += 1;
      push("empty_open_market", {
        raw_bars: 0,
        window_from: new Date(fromSec * 1000).toISOString(),
        window_to: new Date(nowSec * 1000).toISOString(),
        window_sent: res?.window ?? null,
        clock_offset_ms: res?.clock_offset_ms ?? null,
        market_open: true,
      });
      if (zeroOpen >= MAX_ZERO_PER_RUN) { budgetHit = true; stopReason = "zero_bars_open_market"; break; }
      continue;
    }

    const fromMs = fromSec * 1000;
    const toMs = nowSec * 1000;
    const offGrid = (t: number) =>
      stepMs <= 86400000 && !isBarOnGrid(t, stepMs) && !(isUtcSessionSymbol(item.symbol) && t % stepMs === 0);
    const fetched: Candle[] = (res.bars as number[][])
      .map((b) => {
        const vRaw = Number(b[5]);
        return {
          t: brokerSecToTrueMs(b[0]), o: b[1], h: b[2], l: b[3], c: b[4],
          v: Number.isFinite(vRaw) && vRaw > 0 ? vRaw : null,
        };
      })
      .filter((c) => {
        if (!Number.isFinite(c.t) || c.t < fromMs || c.t > toMs) return false;
        if (offGrid(c.t)) return false;
        // A bar the market cannot have printed is never stored.
        if (!(c.h >= Math.max(c.o, c.c)) || !(c.l <= Math.min(c.o, c.c))) return false;
        // A bar with no volume is only refused when this series is known to
        // carry volume — a quote-folded bar belongs to the live edge, never to
        // the stored series. A feed that simply omits volume for a frame still
        // stores its real bars.
        // A HISTORY PULL'S BARS ARE THE BROKER'S OWN BARS. The null-volume rule
        // exists to keep FOLDED (quote-built) bars out of the store, and a tail
        // pull never folds anything — so it must not be used to refuse the
        // broker's real bars on a frame that reports volume 0 for its newest
        // buckets (crypto M1 and M5 do exactly that). That refusal is why BTCUSD
        // and ETHUSD M1 sat permanently four bars behind while every other
        // frame kept up: their new bars were fetched and then filtered away.
        const volumeRefused = c.v == null && sorted.some((s) => s.v)
          && !(item.behind_bars != null && item.behind_bars > 2);
        if (volumeRefused) return false;
        return true;
      });
    if (!fetched.length) {
      // The broker answered — but with nothing this series could store. The raw
      // answer is recorded so a hole is named rather than guessed at.
      const raw = (res.bars as number[][]) || [];
      push("no_data", {
        raw_bars: raw.length,
        raw_first: raw.length ? new Date(brokerSecToTrueMs(raw[0][0])).toISOString() : null,
        raw_last: raw.length ? new Date(brokerSecToTrueMs(raw[raw.length - 1][0])).toISOString() : null,
        window_from: new Date(fromMs).toISOString(),
        window_to: new Date(toMs).toISOString(),
        market_open: true,
      });
      continue;
    }

    const anchor = mine.slice().sort((a: any, b: any) => (a.key > b.key ? -1 : 1))[0] || null;
    const { records, deleteKeys } = appendRecords(item.symbol, tf, fetched, anchor, {
      source: "fxrelayer",
      sourceLabel: `FXRelayer · ${entry.entry.broker}`,
      failedOverFrom: null,
      assetType: null,
    });
    if (records.length) {
      await writeSeriesChunks(base44, records);
      if (deleteKeys.length) {
        // Only the chunk keys this append superseded, in the candle store.
        await base44.asServiceRole.entities.MarketCandle.deleteMany({ key: { $in: deleteKeys } }).catch(() => null);
      }
    }

    const newest = Math.max(lastStored, fetched[fetched.length - 1].t);
    if (seed) {
      seeded += 1;
      // One cold history at a time, with a breath between them, so a seeding
      // run never crowds the live price reads sharing the same broker.
      await new Promise((r) => setTimeout(r, 500));
    }
    push("stored", {
      added: fetched.length,
      bars: sorted.length + fetched.length,
      last_bar: new Date(newest).toISOString(),
      last_age_min: Math.round((nowMs - newest) / 60000),
      fetch_ms: Date.now() - seriesStart,
    });
  }

  const done = new Set(report.map((r) => `${r.symbol}|${r.timeframe}`));
  const remaining = queue
    .filter((s) => !done.has(`${s.item.symbol}|${s.item.timeframe}`))
    .map((s) => ({ symbol: s.item.symbol, timeframe: s.item.timeframe, behind_bars: s.item.behind_bars, seed: s.seed }));

  return {
    ok: true,
    mode: "tail",
    now_ms: nowMs,
    scope: asked.length,
    unresolved,
    planned: ordered.length,
    planned_seed: cold.length,
    processed: report.length,
    stored: report.filter((r) => r.status === "stored").length,
    seeded,
    seed_remaining: cold.length - report.filter((r) => r.seed && r.status !== "market_closed").length,
    no_data: report.filter((r) => r.status === "no_data").length,
    empty_open_market: report.filter((r) => r.status === "empty_open_market").length,
    skipped_backoff: report.filter((r) => r.status === "skipped_backoff").length,
    errors: report.filter((r) => r.status === "error").length,
    budget_hit: budgetHit,
    stop_reason: stopReason,
    elapsed_ms: Date.now() - started,
    raw_watched: rawWatched,
    series_per_run: seriesPerRun,
    remaining_behind: remaining.filter((s) => s.behind_bars !== 0).length,
    remaining: remaining.slice(0, 60),
    report,
  };
}