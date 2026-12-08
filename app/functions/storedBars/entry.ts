// The stored candle series, straight from the app's own store — no broker
// contact at all. Opening a chart reads this first, so the member sees every
// candle already on file instantly, and the live feed fills in the rest.
//
// The read itself lives in the shared readSeries module, so the stored series
// endpoint and the live feed's deep load arbitrate chunks identically: grid
// guards, placeholder handling, later-key-wins and copy collapse, over the
// full walk of every chunk from the anchor — with no coverage stop, since a
// chunk's key does not bound its content.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { readStoredSeries } from '../../shared/market/readSeries.ts';
import { isUtcSessionSymbol } from '../../shared/market/timeframes.ts';
import { seedBrokerClockOffset } from '../../shared/fxrelayer/clock.ts';
// Read-path rebuild marker v2: UTC-session series (BTCEUR, BNBUSD, NAS100ft.r,
// ABBV.24H, ABBVIE, XAUEUR) serve epoch-aligned H4/D1 broker bars, accepted on
// either grid by the shared read.

const TF_SECONDS: Record<string, number> = {
  M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, W1: 604800, MN1: 2592000,
};

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const symbol = String(body?.symbol || '').trim();
    const timeframe = String(body?.timeframe || '').trim().toUpperCase();
    const limit = Math.min(Math.max(Number(body?.limit) || 1000, 50), 5000);
    if (!symbol || !TF_SECONDS[timeframe]) {
      return Response.json({ error: 'symbol and timeframe are required' }, { status: 400 });
    }

    // The measured broker clock decides which of the two broker grids is the
    // current one, so a bar re-read under today's clock is never served beside
    // the copy written under the old one. Cached on the quote row: one small
    // read, and the reader's own guard is synchronous.
    await seedBrokerClockOffset(base44);
    const { candles, total, deepDone, offGrid } = await readStoredSeries(base44, symbol, timeframe, { limitBars: limit });
    return Response.json({
      ok: true,
      symbol,
      timeframe,
      bars: candles.map((c) => [c.t, c.o, c.h, c.l, c.c, c.v == null ? -1 : c.v]),
      total_stored: total,
      first_bar: candles.length ? new Date(candles[0].t).toISOString() : null,
      last_bar_ms: candles.length ? candles[candles.length - 1].t : null,
      deep_done: deepDone,
      utc_session: isUtcSessionSymbol(symbol),
      // How many stored bars sat off the current clock's grid, and of those how
      // many still had to be served because nothing else covered their stretch.
      // A non-zero dropped figure means the series still mixes the two clocks.
      off_grid: offGrid,
    });
  } catch (error: any) {
    // A store read that cannot finish is ANSWERED, never thrown as a 500 — the
    // same rule the quote read already follows. The chart is told plainly that
    // this read failed (ok:false) so it says "didn't arrive in time" with a
    // Retry, instead of a server error reaching the member's screen or, worse,
    // an empty list being read as "this instrument has no data".
    console.error('[storedBars]', String(error?.message || error).slice(0, 300));
    return Response.json({
      ok: false,
      bars: [],
      total_stored: 0,
      first_bar: null,
      last_bar_ms: null,
      deep_done: false,
      error: String(error?.message || error).slice(0, 300),
    });
  }
}