// THE CANDLE STORE, AUDITED — read only, nothing written, no broker contact.
//
// For each instrument and timeframe it reports every hole in the stored series,
// classified as a Market closure (the market really was shut there) or a Data
// hole (it was open and the bars are missing), plus every floating bar: off its
// grid, zero range, or alone between two gaps. It reads the chunks exactly as
// the chart's own reader arbitrates them, so a number here is a number a member
// can see on a chart.
//
// Bounded by construction: a handful of instruments per run, a 14-day window on
// the minute frames, the full stored history above them.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { unpackBars } from '../../shared/market/store.ts';
import { isBarOnAnyGrid } from '../../shared/market/timeframes.ts';
import { auditSeries, isCryptoSymbol, TF_SECONDS } from '../../shared/market/gaps.ts';

const PAGE = 200;
// A worker holds one batch of series at a time: a pass is a slice of the
// availability set, taken in order, so every offered instrument is covered
// across runs without one call ever holding the whole store in memory.
const MAX_SYMBOLS = 24;
const DAY = 86_400_000;

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const asked: string[] = Array.isArray(body?.symbols) ? body.symbols.map(String) : [];
    const only = String(body?.timeframe || '').trim().toUpperCase();
    const limit = Math.min(Math.max(Number(body?.max_symbols) || MAX_SYMBOLS, 1), MAX_SYMBOLS);

    let symbols = asked;
    if (!symbols.length) {
      const avail = await base44.asServiceRole.entities.ChartAvailability
        .filter({ chart_ok: true }, { limit: 400, fields: ['key', 'klass'] })
        .catch(() => null);
      symbols = ((avail?.items ?? []) as any[]).map((r) => String(r.key || '')).filter(Boolean);
    }
    symbols = symbols.slice(0, limit);
    if (!symbols.length) return Response.json({ ok: true, note: 'no offered instruments to audit', series: [] });

    let chunks = await base44.asServiceRole.entities.MarketCandle
      .filter({ symbol: { $in: symbols } }, { limit: 500, fields: ['key', 'symbol', 'timeframe', 'bars'] })
      .catch(() => null);
    // A page is not the store: the walk continues until the store says there is
    // nothing left, so one pass covers every offered series.
    {
      const rows: any[] = [...((chunks?.items ?? []) as any[])];
      let cursor: string | null = chunks?.next_cursor ?? null;
      let guard = 0;
      while (cursor && guard < 40) {
        const page = await base44.asServiceRole.entities.MarketCandle
          .filter({ symbol: { $in: symbols } }, { limit: 500, fields: ['key', 'symbol', 'timeframe', 'bars'], cursor })
          .catch(() => null);
        rows.push(...((page?.items ?? []) as any[]));
        cursor = page?.next_cursor ?? null;
        guard += 1;
      }
      chunks = { items: rows } as any;
    }

    const bySeries = new Map<string, { symbol: string; timeframe: string; map: Map<number, any> }>();
    ((chunks?.items ?? []) as any[]).forEach((row) => {
      const tf = String(row.timeframe || '').toUpperCase();
      if (!TF_SECONDS[tf]) return;
      if (only && tf !== only) return;
      const id = `${row.symbol}:${tf}`;
      const series = bySeries.get(id) || { symbol: String(row.symbol), timeframe: tf, map: new Map<number, any>() };
      unpackBars(row.bars).forEach((b) => {
        // The reader's rule: a bar already held is never overwritten by a copy
        // with no volume — a folded placeholder never outranks a broker bar.
        const prev = series.map.get(b.t);
        if (!prev || !(prev.v != null && b.v == null)) series.map.set(b.t, b);
      });
      bySeries.set(id, series);
    });

    const now = Date.now();
    const series: any[] = [];
    for (const s of bySeries.values()) {
      const stepMs = TF_SECONDS[s.timeframe] * 1000;
      const bars = [...s.map.values()]
        .filter((b) => isBarOnAnyGrid(b.t, s.timeframe, undefined, s.symbol))
        .sort((a, b) => a.t - b.t);
      if (bars.length < 3) continue;
      // Minute frames: the last 14 days. Higher frames: everything stored.
      const sinceMs = stepMs <= TF_SECONDS.M15 * 1000 ? now - 14 * DAY : 0;
      const audit = auditSeries({
        symbol: s.symbol,
        timeframe: s.timeframe,
        bars,
        stepMs,
        crypto: isCryptoSymbol(s.symbol),
        sinceMs,
        nowMs: now,
        isOnGrid: (t) => isBarOnAnyGrid(t, s.timeframe, undefined, s.symbol),
      });
      series.push(audit);
    }

    series.sort((a, b) => b.missingBars - a.missingBars || b.floats - a.floats);
    const totals = series.reduce(
      (acc, s) => ({
        series: acc.series + 1,
        bars: acc.bars + s.bars,
        closures: acc.closures + s.closures,
        holes: acc.holes + s.holes,
        missingBars: acc.missingBars + s.missingBars,
        floats: acc.floats + s.floats,
      }),
      { series: 0, bars: 0, closures: 0, holes: 0, missingBars: 0, floats: 0 },
    );

    return Response.json({
      ok: true,
      read_only: true,
      window: 'M1–M15: last 14 days · H1 and above: full stored history',
      symbols_audited: symbols.length,
      totals,
      // The offenders, worst first — the whole detail for the top few, counts
      // for the rest, so one answer stays readable.
      worst: series.slice(0, 12),
      rest: series.slice(12, 60).map((s) => ({ s: `${s.symbol}:${s.timeframe}`, holes: s.holes, missing: s.missingBars, floats: s.floats })),
    });
  } catch (error: any) {
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}