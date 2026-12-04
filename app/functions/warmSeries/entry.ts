// Which instruments have warm candle history in the app's own store.
//
// An instrument is "fast" when its newest stored bar is recent — or its market
// has been continuously closed since the last bar, so nothing fresher exists.
// The picker's Fast tab lists exactly these, with how deep the stored history
// runs (oldest chunk to now) beside each one.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { isMarketClosedAt } from '../../shared/market/hours.ts';

const FRESH_MS = 6 * 60 * 60 * 1000;

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    // One compact pass over the candle store: newest bar, oldest bar and bar
    // count per instrument, from both the rolling record and the deep chunks.
    const perSymbol = new Map<string, { newest: number; oldest: number; bars: number; tfs: Set<string> }>();
    let cursor: string | null = null;
    do {
      const opts: any = { limit: 500, fields: ['symbol', 'timeframe', 'first_time', 'last_bar_ms', 'bar_count'] };
      if (cursor) opts.cursor = cursor;
      const page: any = await base44.asServiceRole.entities.MarketCandle.list(opts);
      for (const r of page?.items ?? []) {
        const symbol = String(r?.symbol || '');
        if (!symbol) continue;
        const entry = perSymbol.get(symbol) || { newest: 0, oldest: Infinity, bars: 0, tfs: new Set<string>() };
        const lastBar = Number(r?.last_bar_ms) || 0;
        if (lastBar > entry.newest) entry.newest = lastBar;
        const firstMs = r?.first_time ? Date.parse(r.first_time) : NaN;
        if (Number.isFinite(firstMs) && firstMs < entry.oldest) entry.oldest = firstMs;
        entry.bars += Number(r?.bar_count) || 0;
        if (r?.timeframe) entry.tfs.add(String(r.timeframe));
        perSymbol.set(symbol, entry);
      }
      cursor = page?.has_more ? page.next_cursor : null;
    } while (cursor);

    const now = Date.now();
    const instruments: any[] = [];
    perSymbol.forEach((entry, symbol) => {
      const stale = !entry.newest || now - entry.newest > FRESH_MS;
      if (stale && !isMarketClosedAt(symbol, now)) return; // went stale — dropped from Fast
      const depthDays = Number.isFinite(entry.oldest)
        ? Math.max(0, Math.round((now - entry.oldest) / 86400000))
        : 0;
      instruments.push({ symbol, depth_days: depthDays, bars: entry.bars, last_bar_ms: entry.newest, tfs: [...entry.tfs] });
    });
    instruments.sort((a, b) => b.last_bar_ms - a.last_bar_ms);

    return Response.json({ ok: true, count: instruments.length, instruments });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}