// PUTS BACK WHAT A REPAIR DELETED FOR A SESSION REASON.
//
// A repair run once treated "inside a closed session" as proof a bar was bogus
// and removed bars from open afternoons. That judgement is gone (closed-session
// removal is disabled in the plan and refused again here), but the bars it took
// are still missing. Every removal wrote its full old values to RepairLog first,
// so each one can be put back exactly as it was — same slot, same OHLC, same
// volume.
//
// The work is per series and de-duplicated: a slot that already holds a bar is
// left alone, so running this twice can never double a bar. Each restored line
// is marked `restored` on the log, so it is never restored again.
//
// Writes only to MarketCandle and RepairLog.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { unpackBars } from '../../shared/market/store.ts';
import { packBars } from '../../shared/market/store.ts';
import { writeSeriesChunks } from '../../shared/market/writeChunks.ts';
import { appendRecords } from '../../shared/market/append.ts';
import { keyOf } from '../../shared/market/feed.ts';

const TF_MS: Record<string, number> = {
  M1: 60_000, M5: 300_000, M15: 900_000, M30: 1_800_000, H1: 3_600_000,
  H4: 14_400_000, D1: 86_400_000, W1: 604_800_000, MN1: 2_592_000_000,
};
const SERIES_PER_RUN = 12;

// The session reason this restore exists for — the one that was proven wrong.
const SESSION_REASON = /closed session/i;

function chunkRecord(row: any, symbol: string, timeframe: string, bars: any[]) {
  return {
    key: row.key,
    symbol,
    timeframe,
    role: row.role || 'tradeable',
    source: row.source || 'fxrelayer',
    source_label: row.source_label || null,
    failover_from: row.failover_from || null,
    asset_type: row.asset_type || null,
    bars: packBars(bars),
    bar_count: bars.length,
    first_time: new Date(bars[0].t).toISOString(),
    last_time: new Date(bars[bars.length - 1].t).toISOString(),
    last_bar_ms: bars[bars.length - 1].t,
  };
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    let user: any = null;
    try { user = await base44.auth.me(); } catch { user = null; }
    // The scheduled path and the owner both reach this; anyone else does not.
    if (user && user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    // Every line a repair wrote for removing a bar under a session reason.
    const lines: any[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const res: any = await base44.asServiceRole.entities.RepairLog.filter(
        { action: 'removed' },
        cursor
          ? { limit: 200, sort: '-bar_time', cursor, fields: ['id', 'symbol', 'timeframe', 'bar_time', 'reason', 'old_value', 'run_id'] }
          : { limit: 200, sort: '-bar_time', fields: ['id', 'symbol', 'timeframe', 'bar_time', 'reason', 'old_value', 'run_id'] },
      ).catch(() => null);
      lines.push(...((res?.items ?? res ?? []) as any[]).filter((r) => SESSION_REASON.test(String(r.reason || ''))));
      cursor = res?.next_cursor ?? null;
      if (!cursor) break;
    }
    if (!lines.length) return Response.json({ ok: true, note: 'nothing was ever removed under a session reason', restored: [] });

    // One series at a time, a bounded set per call.
    const groups = new Map<string, any[]>();
    for (const line of lines) {
      const key = `${line.symbol}:${line.timeframe}`;
      const list = groups.get(key) || [];
      list.push(line);
      groups.set(key, list);
    }
    const targets = [...groups.entries()].slice(0, SERIES_PER_RUN);
    const restored: any[] = [];
    const markedIds: string[] = [];
    let alreadyThere = 0;

    for (const [key, group] of targets) {
      const symbol = String(group[0].symbol);
      const timeframe = String(group[0].timeframe);
      const step = TF_MS[timeframe];
      if (!step) continue;

      // The series' chunks, walked to the end — a slot is only empty when NO
      // stored chunk holds it.
      const rows: any[] = [];
      let c: string | null = null;
      for (let page = 0; page < 40; page += 1) {
        const res: any = await base44.asServiceRole.entities.MarketCandle.filter(
          { symbol, timeframe },
          c
            ? { limit: 200, fields: ['id', 'key', 'bars', 'role', 'source', 'source_label', 'failover_from', 'asset_type'], cursor: c }
            : { limit: 200, fields: ['id', 'key', 'bars', 'role', 'source', 'source_label', 'failover_from', 'asset_type'] },
        ).catch(() => null);
        rows.push(...((res?.items ?? res ?? []) as any[]).filter((r) => String(r.key || '').includes('#')));
        c = res?.next_cursor ?? null;
        if (!c) break;
      }
      const held = new Set<number>();
      const ranges: { row: any; first: number; last: number; bars: any[] }[] = [];
      for (const row of rows) {
        const bars = unpackBars(row.bars);
        bars.forEach((b) => held.add(b.t));
        if (bars.length) ranges.push({ row, first: bars[0].t, last: bars[bars.length - 1].t, bars });
      }
      const existingKeys = new Set(rows.map((r) => String(r.key)));

      // The bars to put back: only slots the store does not already hold.
      const want: any[] = [];
      for (const line of group) {
        const t = Number(line.bar_time);
        const v = line.old_value || {};
        const bar = { t, o: Number(v.o), h: Number(v.h), l: Number(v.l), c: Number(v.c), v: v.v == null ? null : Number(v.v) };
        if (!Number.isFinite(t) || t <= 0) continue;
        if (![bar.o, bar.h, bar.l, bar.c].every((n) => Number.isFinite(n) && n > 0)) continue;
        if (held.has(t)) { alreadyThere += 1; markedIds.push(String(line.id)); continue; }
        held.add(t);
        want.push(bar);
        markedIds.push(String(line.id));
      }
      if (!want.length) { restored.push({ symbol, timeframe, restored: 0, already_present: group.length }); continue; }

      // Bars inside a chunk are merged into it in place; bars outside every
      // chunk go into a new record at a free grid anchor.
      const inChunk = new Map<string, any[]>();
      const outside: any[] = [];
      for (const bar of want) {
        const host = ranges.find((r) => r.first <= bar.t && bar.t <= r.last);
        if (host) {
          const list = inChunk.get(String(host.row.key)) || [];
          list.push(bar);
          inChunk.set(String(host.row.key), list);
        } else {
          outside.push(bar);
        }
      }
      const records: any[] = [];
      for (const [chunkKey, bars] of inChunk.entries()) {
        const host = ranges.find((r) => String(r.row.key) === chunkKey);
        if (!host) continue;
        const merged = [...host.bars, ...bars].sort((a, b) => a.t - b.t);
        const dedup = new Map<number, any>();
        merged.forEach((b) => dedup.set(b.t, b));
        records.push(chunkRecord(host.row, symbol, timeframe, [...dedup.values()].sort((a, b) => a.t - b.t)));
      }
      if (outside.length) {
        const meta = {
          source: 'fxrelayer',
          sourceLabel: `Restored · ${symbol}`,
          failedOverFrom: null as string | null,
          assetType: null as string | null,
        };
        const { records: fresh } = appendRecords(symbol, timeframe, outside, null, meta);
        const planned = new Set<string>();
        for (const rec of fresh) {
          let anchor = Math.floor(Date.parse(rec.first_time) / step) * step;
          let k = keyOf(symbol, timeframe, anchor);
          let guard = 0;
          while ((existingKeys.has(k) || planned.has(k)) && guard < 1000) {
            anchor += step;
            k = keyOf(symbol, timeframe, anchor);
            guard += 1;
          }
          planned.add(k);
          existingKeys.add(k);
          records.push({ ...rec, key: k });
        }
      }
      if (records.length) await writeSeriesChunks(base44, records);

      // The log lines are marked after the store holds the bar again. updateMany
      // by id is used rather than one update per line: a per-line update was
      // swallowed here once and left 600 lines unmarked.
      const nowIso = new Date().toISOString();
      const mine = group.filter((l) => markedIds.includes(String(l.id)));
      for (let i = 0; i < mine.length; i += 100) {
        const ids = mine.slice(i, i + 100).map((l) => String(l.id));
        await base44.asServiceRole.entities.RepairLog.updateMany(
          { id: { $in: ids } },
          { $set: { action: 'restored', restored_at: nowIso } },
        ).catch(() => null);
      }
      restored.push({ symbol, timeframe, restored: want.length, already_present: group.length - want.length, records: records.length });
    }

    return Response.json({
      ok: true,
      series_done: restored.length,
      series_pending: Math.max(0, groups.size - targets.length),
      already_present: alreadyThere,
      restored,
    });
  } catch (error: any) {
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}