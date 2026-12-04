import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { SYMBOLS, SCANNER_TIMEFRAMES } from "../../shared/scanner/config.ts";
import { CONTEXT_SYMBOLS } from "../../shared/market/context.ts";
import { syncBoard, boardHealth } from "../../shared/market/feed.ts";
import { fetchCalendar } from "../../shared/market/calendar.ts";

// The data cycle.
//
// This is the only place in the app that fetches market data. It refreshes the
// board through the central feed — primary source first, fallback if that fails,
// only the bars that are missing — then refreshes the economic calendar and
// returns the health of every series.

const CALENDAR_RETENTION_DAYS = 7;

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));

    // The schedule runs with nobody signed in; anyone else must be an admin.
    const user = await base44.auth.me().catch(() => null);
    if (user && user.role !== 'admin') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const symbols: string[] = Array.isArray(body?.symbols) && body.symbols.length ? body.symbols : SYMBOLS;
    const timeframes: string[] = Array.isArray(body?.timeframes) && body.timeframes.length
      ? body.timeframes
      : SCANNER_TIMEFRAMES;
    const backfill = body?.backfill !== false && body?.incremental !== true;

    const started = Date.now();
    const result = await syncBoard(base44, symbols, timeframes, { backfill });

    // ── The cross-market context instruments. Environment only, never scanned:
    // the context engine reads them on the daily and hourly frames, so that is
    // what is refreshed — the dollar, the yields, crude and volatility.
    const contextSymbols: string[] = Array.isArray(body?.context_symbols) && body.context_symbols.length
      ? body.context_symbols
      : CONTEXT_SYMBOLS;
    const contextResult = await syncBoard(base44, contextSymbols, ["D1", "H1"], { backfill });
    const combined = {
      series: [...result.series, ...contextResult.series],
      stored: result.stored + contextResult.stored,
      failed: result.failed + contextResult.failed,
      sources: { ...result.sources, ...contextResult.sources },
    };

    // ── The economic calendar. A source outage leaves the previous week's
    // events in place rather than emptying the store, so news filtering never
    // silently disappears.
    let calendarStored = 0;
    let calendarAvailable = false;
    const events = await fetchCalendar();
    if (events.length) {
      calendarAvailable = true;
      calendarStored = events.length;
      await base44.asServiceRole.entities.EconomicEvent.upsert(
        events.map((e) => ({ ...e, at: new Date(e.at).toISOString() })),
        { key: 'event_key' },
      );
      const cutoff = new Date(Date.now() - CALENDAR_RETENTION_DAYS * 86400000).toISOString();
      await base44.asServiceRole.entities.EconomicEvent.deleteMany({ at: { $lt: cutoff } });
    }

    const health = await boardHealth(base44, symbols, timeframes);

    return Response.json({
      synced: combined.series.length,
      stored: combined.stored,
      failed: combined.failed,
      sources: combined.sources,
      calendar: { stored: calendarStored, available: calendarAvailable },
      elapsed_ms: Date.now() - started,
      series: combined.series.map((s) => ({
        symbol: s.symbol,
        timeframe: s.timeframe,
        status: s.status,
        source: s.source,
        failed_over: s.failed_over,
        added: s.added,
        bars: s.bars,
        rejected: s.rejected,
        stale: s.stale,
        quality: s.quality?.status || null,
        attempts: s.attempts,
      })),
      health,
    });
  } catch (error: any) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}