// STAGE 1 — THE READ-ONLY CHART AUDIT.
//
// Reads the stored candles for one slice of the chart scope and reports, per
// series, what is actually on file: bar count, newest bar and its age, flat bars
// and the longest flat run while the market is open, zero-range ratio, gaps
// longer than the legitimate closed windows, duplicate / out-of-order / future
// stamps, invalid OHLC, and whether the symbol resolves at all.
//
// READ-ONLY: it fetches nothing from the broker, writes nothing, deletes
// nothing and touches no record outside MarketCandle / BrokerSymbol reads.
//
// Call with no body to audit a slice of the scope in the default order, or with
// { symbols: [...], timeframes: [...] } to audit one exact slice.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { SCOPE, SCOPE_TFS, canonicalSymbol, scopeSymbols, baseStem } from '../../shared/market/scope.ts';
import { unpackBars } from '../../shared/market/store.ts';
import { tfMs, isBarOnAnyGrid } from '../../shared/market/timeframes.ts';
import { isMarketClosedAt, isCryptoSymbol } from '../../shared/market/hours.ts';
import { loadUniverse, resolveSymbol } from '../../shared/fxrelayer/universe.ts';

// One call audits a slice small enough to finish well inside the function cap.
const MAX_SYMBOLS = 12;
const CHUNK_READ_LIMIT = 40;

// The most-used instruments are audited first, then the rest of the scope.
const PRIORITY = ['XAUUSD', 'EURUSD', 'GBPUSD', 'USDJPY', 'US30', 'NAS100', 'GBPJPY'];

type Candle = { t: number; o: number; h: number; l: number; c: number; v: number | null };

const orderedScope = (): string[] => {
  const rest = scopeSymbols().filter((s) => !PRIORITY.includes(s));
  return [...PRIORITY.filter((s) => scopeSymbols().includes(s)), ...rest];
};

export default async function (req: Request): Promise<Response> {
  const started = Date.now();
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const wanted: string[] = Array.isArray(body?.symbols) && body.symbols.length
      ? body.symbols.map((s: string) => canonicalSymbol(s)).filter(Boolean) as string[]
      : orderedScope().slice(0, MAX_SYMBOLS);
    const tfs: string[] = Array.isArray(body?.timeframes) && body.timeframes.length
      ? body.timeframes.map((t: string) => String(t).toUpperCase()).filter((t) => SCOPE_TFS.includes(t))
      : SCOPE_TFS;

    // Does the broker list it at all? Resolution is by stem, exactly as the
    // pickers resolve it, so a broker alias (DJ30 for US30) still resolves.
    let universe: any = null;
    try {
      universe = await loadUniverse(base44);
    } catch {
      universe = null;
    }

    const now = Date.now();
    const series: any[] = [];

    for (const symbol of wanted) {
      const entry = SCOPE.find((e) => e.symbol === symbol);
      const resolved = universe ? resolveSymbol(universe, symbol) : null;
      const broker = resolved?.broker || null;

      let chunks: any[] = [];
      try {
        // EVERY CHUNK, NOT THE FIRST PAGE. A series holding more than one page
        // of chunks had its later timeframes read as "no stored bars" while the
        // store held them all — the audit called a refilled series empty.
        const collected: any[] = [];
        let readCursor: string | undefined;
        for (let guard = 0; guard < 40; guard += 1) {
          const page = await base44.asServiceRole.entities.MarketCandle.filter(
            { symbol },
            { limit: CHUNK_READ_LIMIT, cursor: readCursor, fields: ['key', 'timeframe', 'bars', 'last_bar_ms', 'source'] },
          );
          collected.push(...(((page?.items ?? page ?? []) as any[])));
          readCursor = page?.next_cursor;
          if (!readCursor) break;
        }
        chunks = collected;
      } catch (e: any) {
        series.push({ symbol, klass: entry?.klass, broker, resolves: !!resolved, read_error: String(e?.message || e).slice(0, 160) });
        continue;
      }

      for (const timeframe of tfs) {
        const step = tfMs(timeframe);
        const rows = chunks.filter((r) => String(r.timeframe || '') === timeframe);
        // Raw order is kept so out-of-order stamps inside a chunk are visible.
        let rawOrdered = 0;
        let rawTotal = 0;
        const byTime = new Map<number, Candle>();
        let invalidOhlc = 0;
        let future = 0;
        let offGrid = 0;

        for (const rec of rows) {
          const bars = unpackBars(rec.bars);
          let prevT = -Infinity;
          for (const b of bars) {
            rawTotal += 1;
            if (b.t < prevT) rawOrdered += 1;
            prevT = b.t;
            if (!isBarOnAnyGrid(b.t, timeframe, rec.source, symbol)) {
              offGrid += 1;
              continue;
            }
            if (b.t > now + 5 * 60 * 1000) {
              future += 1;
              continue;
            }
            if (b.h < b.l || b.o > b.h + 1e-9 || b.o < b.l - 1e-9 || b.c > b.h + 1e-9 || b.c < b.l - 1e-9) {
              invalidOhlc += 1;
              continue;
            }
            if (!byTime.has(b.t)) byTime.set(b.t, b);
          }
        }

        const candles = [...byTime.values()].sort((a, b) => a.t - b.t);
        const last = candles.length ? candles[candles.length - 1].t : 0;
        const ageMs = last ? Math.max(0, now - (last + step)) : null;
        const marketOpen = !isMarketClosedAt(symbol, now);

        // Flat bars are judged on completed bars only: the newest bar is still
        // forming and a quiet minute of it is not a fault.
        const completed = candles.slice(0, Math.max(0, candles.length - 1));
        let flat = 0;
        let longestFlatRun = 0;
        let run = 0;
        completed.forEach((c) => {
          if (c.h === c.l && c.o === c.c && c.o === c.h) {
            flat += 1;
            run += 1;
            longestFlatRun = Math.max(longestFlatRun, run);
          } else {
            run = 0;
          }
        });

        // Gaps are judged against the INSTRUMENT'S OWN rhythm, not against a
        // single FX week: an index's nightly close, gold's daily halt, oil's
        // maintenance window and the FX weekend are all breaks this series
        // takes again and again, so a gap size it repeats is its session
        // break — not a hole. Only a one-off skip of open time is a fault. The
        // same rule the quality engine applies, so the audit and the chart
        // agree on what a gap is.
        const bucketOf = (g: number) => Math.round(g / (step / 2));
        const gapCounts = new Map<number, number>();
        for (let i = 1; i < candles.length; i += 1) {
          const b = bucketOf(candles[i].t - candles[i - 1].t);
          gapCounts.set(b, (gapCounts.get(b) || 0) + 1);
        }
        const isOrdinaryGap = (g: number) => (gapCounts.get(bucketOf(g)) || 0) >= 3;

        let gaps = 0;
        let worstGapMs = 0;
        for (let i = 1; i < candles.length; i += 1) {
          const gap = candles[i].t - candles[i - 1].t;
          if (gap <= step * 1.6) continue;
          if (isOrdinaryGap(gap)) continue;
          let shut = false;
          if (!isCryptoSymbol(symbol)) {
            for (let t = candles[i - 1].t + step; t < candles[i].t; t += step) {
              if (isMarketClosedAt(symbol, t)) {
                shut = true;
                break;
              }
            }
          }
          if (!shut) {
            gaps += 1;
            worstGapMs = Math.max(worstGapMs, gap);
          }
        }

        // A stale edge is measured against the longest break this instrument
        // normally takes, so a series sitting through its own nightly close —
        // or the weekend — is not called stale.
        let longestOrdinary = step;
        gapCounts.forEach((count, bucket) => {
          if (count >= 3) longestOrdinary = Math.max(longestOrdinary, bucket * (step / 2));
        });
        const staleLimit = Math.max(step * 2, longestOrdinary);

        const fails: string[] = [];
        if (!resolved) fails.push('symbol does not resolve in the broker list');
        if (!candles.length) fails.push('no stored bars');
        else {
          if (candles.length < (timeframe === 'D1' ? 250 : 500)) fails.push(`only ${candles.length} bars`);
          if (marketOpen && ageMs != null && ageMs > staleLimit) fails.push(`stale while open (${Math.round(ageMs / 60000)} min)`);
          if (marketOpen && longestFlatRun >= 3) fails.push(`${longestFlatRun} flat bars in a row`);
          if (invalidOhlc) fails.push(`${invalidOhlc} invalid OHLC`);
          if (future) fails.push(`${future} future stamps`);
          if (gaps) fails.push(`${gaps} open-market gaps`);
        }

        series.push({
          symbol,
          klass: entry?.klass,
          broker,
          broker_stem_resolved: resolved ? baseStem(resolved.broker) : null,
          timeframe,
          resolves: !!resolved,
          market_open: marketOpen,
          bars: candles.length,
          chunks: rows.length,
          first_time: candles.length ? new Date(candles[0].t).toISOString() : null,
          last_time: last ? new Date(last).toISOString() : null,
          last_age_min: ageMs == null ? null : Math.round(ageMs / 60000),
          flat_bars: flat,
          longest_flat_run: longestFlatRun,
          zero_range_pct: completed.length ? Math.round((flat / completed.length) * 1000) / 10 : null,
          open_market_gaps: gaps,
          worst_gap_h: worstGapMs ? Math.round(worstGapMs / 3600000 * 10) / 10 : 0,
          duplicates: Math.max(0, rawTotal - offGrid - future - invalidOhlc - byTime.size),
          out_of_order: rawOrdered,
          future_stamps: future,
          invalid_ohlc: invalidOhlc,
          off_grid: offGrid,
          verdict: fails.length ? 'FAIL' : 'PASS',
          fails,
        });
      }
    }

    const failed = series.filter((s) => s.verdict === 'FAIL');
    const byClass: Record<string, number> = {};
    failed.forEach((s) => {
      const key = (s.fails[0] || 'unknown').replace(/\d+/g, 'N');
      byClass[key] = (byClass[key] || 0) + 1;
    });

    return Response.json({
      ok: true,
      read_only: true,
      audited_symbols: wanted,
      timeframes: tfs,
      series_count: series.length,
      pass: series.length - failed.length,
      fail: failed.length,
      failure_classes: byClass,
      elapsed_ms: Date.now() - started,
      series,
    });
  } catch (error: any) {
    console.error('[chartAudit]', String(error?.message || error).slice(0, 300));
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300) });
  }
}