// WHAT THE CHART ACTUALLY GETS, MEASURED.
//
// The old audit measured the store's union, which is continuous, so it reported
// nothing while the chart drew a hole. This measures the SERVED read — the exact
// bars storedBars hands a chart — and compares it with the store behind it, so
// every hole is put in one of three classes:
//
//   closure        the instrument's own session pattern says it was shut
//   no data        the market was open and the store itself holds no bar there
//   read path drop the store HOLDS bars in that window and the chart does not
//                  show them — the only class that is a bug, and it must be 0
//
// Read only: no broker contact, nothing written. A resumable cursor in
// RuntimeCache walks the whole availability set, a slice per call.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { readStoredSeries } from '../../shared/market/readSeries.ts';
import { unpackBars } from '../../shared/market/store.ts';
import { deriveSession, classifyGap, isCryptoSymbol } from '../../shared/market/gaps.ts';

const TF_MS: Record<string, number> = {
  M1: 60_000, M5: 300_000, M15: 900_000, M30: 1_800_000, H1: 3_600_000,
  H4: 14_400_000, D1: 86_400_000, W1: 604_800_000,
};
const CURSOR_KEY = 'read_audit_cursor';

// Every bar the store holds for the series, as slots — the union the old audit
// mistook for what the chart draws.
async function storeSlots(base44: any, symbol: string, timeframe: string): Promise<Set<number>> {
  const slots = new Set<number>();
  let cursor: string | null = null;
  for (let page = 0; page < 40; page += 1) {
    const res: any = await base44.asServiceRole.entities.MarketCandle.filter(
      { symbol, timeframe },
      cursor ? { limit: 200, fields: ['key', 'bars'], cursor } : { limit: 200, fields: ['key', 'bars'] },
    ).catch(() => null);
    for (const row of ((res?.items ?? []) as any[])) {
      if (!String(row.key || '').includes('#')) continue;
      for (const b of unpackBars(row.bars)) slots.add(b.t);
    }
    cursor = res?.next_cursor ?? null;
    if (!cursor) break;
  }
  return slots;
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const asked: string[] = Array.isArray(body?.symbols) ? body.symbols.map((s: any) => String(s)) : [];
    const timeframes: string[] = (Array.isArray(body?.timeframes) && body.timeframes.length ? body.timeframes : ['M5', 'H1'])
      .map((t: any) => String(t).toUpperCase()).filter((t: string) => TF_MS[t]);
    const days = Math.min(Math.max(Number(body?.days) || 6, 1), 60);
    const perRun = Math.min(Math.max(Number(body?.symbols_per_run) || 8, 1), 24);
    const rotate = body?.rotate === true;

    let symbols = asked;
    if (!symbols.length) {
      const avail: any = await base44.asServiceRole.entities.ChartAvailability
        .filter({ chart_ok: true }, { limit: 500, fields: ['key', 'klass'] })
        .catch(() => null);
      const offered = ((avail?.items ?? []) as any[]).map((r) => String(r.key || '')).filter(Boolean).sort();
      if (!offered.length) return Response.json({ ok: true, note: 'no offered instruments to audit', series: [] });
      if (rotate) {
        const row: any = await base44.asServiceRole.entities.RuntimeCache.filter({ key: CURSOR_KEY }, { limit: 1, fields: ['id', 'payload'] }).catch(() => null);
        let at = 0;
        try { at = Number(JSON.parse(String(((row?.items ?? [])[0] as any)?.payload || '{}')).at) || 0; } catch { at = 0; }
        if (!(at >= 0) || at >= offered.length) at = 0;
        symbols = [];
        for (let i = 0; i < Math.min(perRun, offered.length); i += 1) symbols.push(offered[(at + i) % offered.length]);
        await base44.asServiceRole.entities.RuntimeCache.upsert(
          [{ key: CURSOR_KEY, payload: JSON.stringify({ at: (at + symbols.length) % offered.length, of: offered.length }), saved_at: new Date().toISOString() }],
          { key: 'key' },
        ).catch(() => null);
      } else {
        symbols = offered.slice(0, perRun);
      }
    }

    const now = Date.now();
    const since = now - days * 86_400_000;
    const series: any[] = [];
    for (const symbol of symbols) {
      for (const timeframe of timeframes) {
        const step = TF_MS[timeframe];
        const read = await readStoredSeries(base44, symbol, timeframe, { limitBars: 3000 }).catch(() => null);
        if (!read || !read.candles.length) { series.push({ s: `${symbol}:${timeframe}`, served: 0, note: 'nothing stored' }); continue; }
        const served = read.candles.filter((c) => c.t >= since);
        if (!served.length) { series.push({ s: `${symbol}:${timeframe}`, served: 0, note: `stored but nothing inside the last ${days} days` }); continue; }
        const store = await storeSlots(base44, symbol, timeframe);
        const ranges = deriveSession(read.candles as any, step).ranges;
        const crypto = isCryptoSymbol(symbol);
        let closures = 0, noData = 0, readDrops = 0, missing = 0;
        const drops: string[] = [];
        for (let i = 1; i < served.length; i += 1) {
          const prev = served[i - 1].t;
          const at = served[i].t;
          const gap = Math.round((at - prev) / step) - 1;
          if (gap < 1) continue;
          const from = prev + step;
          const to = at - step;
          missing += gap;
          // Does the store hold any bar inside the hole the chart draws?
          let storedInside = 0;
          for (let t = from; t <= to; t += step) if (store.has(t)) storedInside += 1;
          if (storedInside > 0) {
            readDrops += 1;
            if (drops.length < 12) drops.push(`${new Date(from).toISOString().slice(5, 16)} (${storedInside} of ${gap} slots held)`);
            continue;
          }
          const kind = classifyGap({ from, to, missing: gap }, step, ranges, crypto);
          if (kind === 'closure') closures += 1; else noData += 1;
        }
        series.push({
          s: `${symbol}:${timeframe}`,
          served: served.length,
          first: new Date(served[0].t).toISOString().slice(5, 16),
          last: new Date(served[served.length - 1].t).toISOString().slice(5, 16),
          closures, no_data: noData, read_path_drops: readDrops, missing_slots: missing, drops,
        });
      }
    }

    const totals = series.reduce((a, x) => ({
      series: a.series + 1,
      closures: a.closures + (x.closures || 0),
      no_data: a.no_data + (x.no_data || 0),
      read_path_drops: a.read_path_drops + (x.read_path_drops || 0),
    }), { series: 0, closures: 0, no_data: 0, read_path_drops: 0 });

    return Response.json({ ok: true, read_only: true, window_days: days, totals, series });
  } catch (error: any) {
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}