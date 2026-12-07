// THE MISSING TAIL OF ONE CHART SERIES — fetched, appended, done.
//
// A chart can only ever be as current as the newest bar in its series. The
// scheduled refresh keeps those edges warm in the background, but a member can
// open a pair between runs (or a pair nobody has looked at for a day), and the
// chart must not draw yesterday as if it were now. This pulls the missing tail
// of exactly ONE series — a few bars, never the history — through the same
// proven path the scheduled backfill uses (backfillSeries → appendRecords →
// writeSeriesChunks): broker bars, grid-filtered, converted onto true UTC,
// merged into the series' newest chunk in place.
//
// It touches the candle store and nothing else: no order, no position, no
// session opened or rebound (the existing warm session is reused), no other
// record type read or written, and nothing deleted except chunk keys the append
// itself supersedes.
//
// Cheap by construction: one series read, one small broker pull, one write. The
// chart calls it only when its newest bar is more than one bar behind, so a
// current series costs nothing.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { readStoredSeries } from '../../shared/market/readSeries.ts';
import { backfillSeries } from '../../shared/fxrelayer/bars.ts';
import { ensureAnySession, loadUniverse, resolveSymbol } from '../../shared/fxrelayer/universe.ts';
import { seedBrokerClockOffset, trueSecToBrokerSec, brokerSecToTrueMs, isBarOnGrid } from '../../shared/fxrelayer/clock.ts';
import { appendRecords } from '../../shared/market/append.ts';
import { writeSeriesChunks } from '../../shared/market/writeChunks.ts';
import { isUtcSessionSymbol } from '../../shared/market/timeframes.ts';
import { isMarketClosedAt } from '../../shared/market/hours.ts';

const TF_SECONDS: Record<string, number> = {
  M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400,
};

// A tail is a handful of bars; three pages of them is the whole budget. The
// hard ceiling keeps the caller's own timeout honest.
const MAX_PAGES = 3;
const DEADLINE_MS = 12 * 1000;
// How far back of the last stored bar the pull starts: a little overlap makes
// the append idempotent (a bar already held is simply rewritten with the
// broker's own copy).
const OVERLAP_BARS = 3;
// A series with no stored bar at all still gets a real tail to paint from.
const COLD_BARS = 300;

type Candle = { t: number; o: number; h: number; l: number; c: number; v: number | null };

export default async function (req: Request): Promise<Response> {
  const started = Date.now();
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const symbol = String(body?.symbol || '').trim();
    const timeframe = String(body?.timeframe || '').trim().toUpperCase();
    const step = TF_SECONDS[timeframe];
    if (!symbol || !step) {
      return Response.json({ error: 'symbol and timeframe are required' }, { status: 400 });
    }
    const stepMs = step * 1000;

    // The newest bar this series already holds, and how far behind it is.
    const read = await readStoredSeries(base44, symbol, timeframe, { limitBars: 60 });
    const stored = read.candles || [];
    const lastMs = stored.length ? stored[stored.length - 1].t : 0;
    const nowMs = Date.now();

    // The market being shut is not staleness: a closed chart is correct as it
    // stands and nothing is fetched.
    const marketOpen = !isMarketClosedAt(symbol, nowMs);

    // The newest bar the market should have produced by now: the current
    // bucket, walked back over any shut hours, and then one more bar back
    // because the current bucket is still forming.
    const phase = lastMs ? ((lastMs % stepMs) + stepMs) % stepMs : 0;
    let bucket = Math.floor((nowMs - phase) / stepMs) * stepMs + phase;
    for (let i = 0; i < 400 && bucket > 0 && isMarketClosedAt(symbol, bucket); i += 1) bucket -= stepMs;
    const behindMs = lastMs ? bucket - stepMs - lastMs : Infinity;

    if (!marketOpen) {
      return Response.json({ ok: true, closed: true, last_bar_ms: lastMs || null, added: 0 });
    }
    // Within one bar of now: nothing to do, and no broker call spent on it.
    if (lastMs && behindMs < stepMs) {
      return Response.json({ ok: true, current: true, last_bar_ms: lastMs, added: 0, elapsed_ms: Date.now() - started });
    }

    const ensured = await ensureAnySession(base44);
    if (!ensured.ok) {
      // The series is left exactly as it is: a refused pull is never written.
      return Response.json({ ok: false, error: ensured.error || 'No broker session', last_bar_ms: lastMs || null, added: 0 }, { status: 502 });
    }
    const sessionId = ensured.sessionId;
    await seedBrokerClockOffset(base44);

    const universe = await loadUniverse(base44);
    const entry = resolveSymbol(universe, symbol);
    const broker = entry?.broker || symbol;

    // From a few bars before the last stored bar (or a genuine starting tail
    // for an empty series) to now — the missing stretch only.
    const fromSec = lastMs
      ? Math.floor(lastMs / 1000) - step * OVERLAP_BARS
      : Math.floor(nowMs / 1000) - step * COLD_BARS;
    const toSec = Math.floor(nowMs / 1000);

    const res = await backfillSeries(sessionId, broker, {
      timeframe,
      from: trueSecToBrokerSec(fromSec),
      to: trueSecToBrokerSec(toSec),
      true_from: fromSec,
      true_to: toSec,
      max_pages: MAX_PAGES,
      deadline: Date.now() + DEADLINE_MS,
      priority: true,   // a member's chart is waiting: ahead of the scheduled background pulls
    });
    // A pull that produced nothing is a refusal, not an empty series: nothing
    // is written, so a temporary broker hiccup can never look like "no data".
    if (!res.bars.length) {
      return Response.json({ ok: false, error: 'The broker returned no bars for this window', last_bar_ms: lastMs || null, added: 0 });
    }

    const fromMs = fromSec * 1000;
    const toMs = toSec * 1000;
    const fetchedAll: Candle[] = res.bars.map((b: number[]) => ({
      t: brokerSecToTrueMs(b[0]),
      o: b[1],
      h: b[2],
      l: b[3],
      c: b[4],
      v: Number(b[5]) >= 0 ? Number(b[5]) : null,
    }));
    // The grid guard every writer shares: a bar off its own series' grid, or
    // outside the window asked for, is never stored.
    const offGrid = (t: number) =>
      stepMs <= 86400000 && !isBarOnGrid(t, stepMs) && !(isUtcSessionSymbol(symbol) && t % stepMs === 0);
    const fetched: Candle[] = fetchedAll.filter((c) => {
      if (!Number.isFinite(c.t) || c.t < fromMs || c.t > toMs) return false;
      if (offGrid(c.t)) return false;
      if (!(c.h >= Math.max(c.o, c.c)) || !(c.l <= Math.min(c.o, c.c))) return false;
      return true;
    });
    if (!fetched.length) {
      return Response.json({ ok: false, error: 'Every bar the broker returned was off-grid or invalid', last_bar_ms: lastMs || null, added: 0 });
    }

    // The series' newest chunk is the anchor, so the tail merges into the bar
    // it continues from instead of opening a second copy of the same stretch.
    let anchor: any = null;
    try {
      const page = await base44.asServiceRole.entities.MarketCandle.filter(
        { symbol, timeframe },
        { limit: 50, fields: ['id', 'key', 'timeframe', 'bars', 'bar_count', 'last_bar_ms', 'first_time', 'deep_done'] },
      );
      const chunks = ((page?.items ?? page ?? []) as any[]).filter((r) => String(r.key || '').includes('#'));
      chunks.sort((a, b) => (a.key > b.key ? -1 : 1));
      anchor = chunks[0] || null;
    } catch {
      // A refused chunk read still leaves the fetched bars worth writing: the
      // append then opens its own chunk, which the read side merges by time.
    }

    const { records, deleteKeys } = appendRecords(symbol, timeframe, fetched, anchor, {
      source: 'fxrelayer',
      sourceLabel: `FXRelayer · ${broker}`,
      failedOverFrom: null,
      assetType: null,
    });
    if (records.length) {
      await writeSeriesChunks(base44, records);
      // Only the chunk keys this append itself superseded — never a record the
      // merge did not replace.
      // delete() takes a record id — a chunk key matches nothing, which is how
      // replaced chunks once kept a duplicate copy of the same bars.
      if (deleteKeys.length) {
        await base44.asServiceRole.entities.MarketCandle.deleteMany({ key: { $in: deleteKeys } }).catch(() => null);
      }
    }

    return Response.json({
      ok: true,
      symbol,
      timeframe,
      broker,
      added: fetched.length,
      first_bar_ms: fetched[0].t,
      last_bar_ms: fetched[fetched.length - 1].t,
      previous_last_bar_ms: lastMs || null,
      elapsed_ms: Date.now() - started,
    });
  } catch (error: any) {
    // A catch-up that fails is not a failed chart: the series on screen stays
    // exactly as it is, the store is untouched, and the next open or the guard
    // tick tries again. Reported as a plain answer, never as a 500 the chart
    // would wear as an error.
    console.error('[chartCatchup]', String(error?.message || error).slice(0, 300));
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300), added: 0 });
  }
}