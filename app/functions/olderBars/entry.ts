// Fetches the next OLDER chunk of one series on demand — the member has panned
// a chart past the stored edge, so the chart pulls the next stretch of history
// from FXRelayer instead of hitting a hard stop.
//
// GET /sessions/{id}/bars/{symbol}, one broker page (≤ 1000 bars) per call,
// appended to the stored chunks — the chart asks again on its next pan, so a
// slow broker page can never hold the loader for minutes. When the broker
// answers a window with nothing, the series' oldest chunk is marked deep-done:
// the broker has nothing older, and the chart stops asking.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { backfillSeries } from '../../shared/fxrelayer/bars.ts';
import { loadUniverse, resolveSymbol, resolveBoardSession } from '../../shared/fxrelayer/universe.ts';
import { appendRecords } from '../../shared/market/append.ts';
import { unpackBars } from '../../shared/market/store.ts';
import { writeSeriesChunks } from '../../shared/market/writeChunks.ts';
import { readStoredSeries } from '../../shared/market/readSeries.ts';
import { seedBrokerClockOffset, trueSecToBrokerSec, brokerSecToTrueMs } from '../../shared/fxrelayer/clock.ts';
import { isRelayTimeframe, RELAY_TIMEFRAMES } from '../../shared/fxrelayer/windows.ts';
import { isBarOnAnyGrid } from '../../shared/market/timeframes.ts';

const TF_SECONDS: Record<string, number> = {
  M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, W1: 604800, MN1: 2592000,
};
const PAGES_PER_CALL = 1;

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const symbol = String(body?.symbol || '').trim();
    const timeframe = String(body?.timeframe || '').trim().toUpperCase();
    const beforeMs = Number(body?.before_ms) || 0;
    if (!symbol || !TF_SECONDS[timeframe] || !beforeMs) {
      return Response.json({ error: 'symbol, timeframe and before_ms are required' }, { status: 400 });
    }
    // A frame the relay does not serve is refused here, in the app, with a
    // sentence — never sent on as a request that can only be rejected.
    if (!isRelayTimeframe(timeframe)) {
      return Response.json(
        { ok: false, error: `Unsupported timeframe "${timeframe}" — FXRelayer serves ${RELAY_TIMEFRAMES.join(', ')}.` },
        { status: 400 },
      );
    }

    const universe = await loadUniverse(base44);
    const entry = resolveSymbol(universe, symbol) || { internal: symbol, broker: symbol, klass: 'other', digits: 2 };
    const sessionId = await resolveBoardSession(base44);
    if (!sessionId) {
      return Response.json({ error: 'No live FXRelayer session to read history through' }, { status: 502 });
    }
    // The broker's bars window and stamps are in broker server time; the
    // calibrated offset (persisted on the quote cache) converts them to true
    // UTC at the pull boundary below.
    await seedBrokerClockOffset(base44);

    // A series' chunk records pile up duplicate copies as the rolling edge is
    // rewritten — far more records than bars — so a newest-first page can stop
    // well short of the series' oldest chunk and misreport its depth. Read the
    // oldest few records directly: keys are zero-padded timestamps, so an
    // ascending sort puts the true oldest chunk first.
    const oldestPage = await base44.asServiceRole.entities.MarketCandle.filter(
      { symbol: entry.internal, timeframe },
      { limit: 5, sort: 'key', fields: ['id', 'key', 'bars', 'deep_done'] },
    );
    const mine = (oldestPage?.items ?? oldestPage ?? []).filter(
      (r: any) => String(r.key || '').includes('#'),
    );
    const oldestChunk = mine[0] || null;
    const oldestStoredMs = (() => {
      if (!oldestChunk) return null;
      try { return unpackBars(oldestChunk.bars)[0]?.t ?? null; } catch { return null; }
    })();

    // The store first: every bar already on file below the member's position
    // is served instantly, with no broker contact at all. Scroll-back only
    // reaches for the broker once the store's own oldest bar is behind the
    // member — so a deep series (gold, EURUSD, BTC) never waits on a broker
    // page it doesn't need, and the broker pull stays a rare last resort.
    const stored = await readStoredSeries(base44, entry.internal, timeframe, {
      limitBars: 1000,
      beforeMs,
    }).catch(() => null);
    if (stored && stored.candles.length >= 200) {
      return Response.json({
        ok: true,
        bars: stored.candles.map((c) => [Math.round(c.t / 1000), c.o, c.h, c.l, c.c, c.v == null ? -1 : c.v]),
        exhausted: false,
        from_store: true,
      });
    }

    // Nothing older is on file, and the broker has already confirmed the
    // history ends here: stop asking.
    if (mine.some((r: any) => r.deep_done === true) && oldestStoredMs != null && beforeMs <= oldestStoredMs) {
      return Response.json({ ok: true, bars: [], exhausted: true });
    }

    const stepSec = TF_SECONDS[timeframe];
    const toSec = Math.floor(beforeMs / 1000) - 1;
    const fromSec = Math.max(0, toSec - PAGES_PER_CALL * 1000 * stepSec);
    const res = await backfillSeries(sessionId, entry.broker, {
      timeframe,
      from: trueSecToBrokerSec(fromSec),
      to: trueSecToBrokerSec(toSec),
      max_pages: PAGES_PER_CALL,
      priority: true,   // a member scrolling back is waiting: ahead of the scheduled background pulls
    });

    if (!res.bars.length) {
      // The broker has nothing older than what is stored — mark the series
      // deep-done so the chart stops asking.
      if (oldestChunk) {
        await base44.asServiceRole.entities.MarketCandle.update(oldestChunk.id, { deep_done: true }).catch(() => null);
      }
      return Response.json({ ok: true, bars: [], exhausted: true });
    }

    // The same grid guard the shared read applies: a bar stamped off the
    // broker's own grid is a copy from a mis-calibrated writer, dropped before
    // it can render or land in the store — for every symbol and timeframe.
    const fetched = res.bars
      .map((b: number[]) => ({
        t: brokerSecToTrueMs(b[0]), o: b[1], h: b[2], l: b[3], c: b[4], v: Number(b[5]) >= 0 ? Number(b[5]) : null,
      }))
      .filter((b: any) => isBarOnAnyGrid(b.t, timeframe, 'fxrelayer', entry.internal));
    const metaInfo = {
      source: 'fxrelayer',
      sourceLabel: `FXRelayer · ${entry.broker}`,
      failedOverFrom: null as string | null,
      assetType: null as string | null,
    };
    const { records, deleteKeys } = appendRecords(entry.internal, timeframe, fetched, oldestChunk, metaInfo);
    if (records.length) {
      await writeSeriesChunks(base44, records);
      // delete() takes a record id — a chunk key matches nothing, which is how
      // replaced chunks once kept a duplicate copy of the same bars.
      if (deleteKeys.length) {
        await base44.asServiceRole.entities.MarketCandle.deleteMany({ key: { $in: deleteKeys } }).catch(() => null);
      }
    }

    // The chart renders these rows directly, so they leave on the true clock
    // too — seconds, converted from the broker's server-time stamps.
    return Response.json({
      ok: true,
      bars: fetched.map((b) => [Math.round(b.t / 1000), b.o, b.h, b.l, b.c, b.v == null ? -1 : b.v]),
      exhausted: false,
      added: res.bars.length,
      first_bar: new Date(fetched[0].t).toISOString(),
    });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}