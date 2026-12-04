// REMOVING THE COPIES ALREADY IN THE CANDLE STORE — MarketCandle only.
//
// The recent-edge sweep used to rewrite a whole merged window under keys
// anchored at its own first bar. That anchor moves every run, so every sweep
// invented a fresh set of chunk keys for days the store already held and left
// the ones it replaced behind: one busy instrument reached five thousand chunk
// rows, all covering the same few days, and the backfill then died reading them
// (a killed worker, reported as a bare 500). The sweep now appends forward only,
// so no new copies are created; this clears the ones already stored.
//
// For each instrument and timeframe it walks the chunks OLDEST FIRST and keeps
// every chunk that extends coverage. A chunk is deleted only when its whole span
// is already covered by kept chunks — so no stored bar is ever lost, only
// duplicated. It never deletes the newest chunk of a series, and never deletes
// the chunk carrying a series' deep_done flag.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';

const PAGE = 500;
const DELETE_BATCH = 250;
const BUDGET_MS = 100 * 1000;
const FIELDS = ['id', 'key', 'symbol', 'timeframe', 'first_time', 'last_bar_ms', 'bar_count', 'deep_done'];
const TF_MS: Record<string, number> = {
  M1: 60000, M2: 120000, M3: 180000, M5: 300000, M10: 600000, M15: 900000, M30: 1800000,
  H1: 3600000, H2: 7200000, H4: 14400000, H6: 21600000, H8: 28800000, H12: 43200000,
  D1: 86400000, D3: 259200000, W1: 604800000, MN1: 2592000000,
};
const CHUNK_BARS = 200;

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items ?? []);
const startMs = (r: any) => Date.parse(String(r?.first_time || '')) || 0;
const endMs = (r: any) => Number(r?.last_bar_ms) || 0;

// Merged, sorted, non-overlapping spans — the coverage the kept chunks hold.
function addSpan(spans: { s: number; e: number }[], s: number, e: number) {
  let lo = s;
  let hi = e;
  const out: { s: number; e: number }[] = [];
  for (const iv of spans) {
    if (iv.e < lo) { out.push(iv); continue; }
    if (iv.s > hi) { out.push({ s: lo, e: hi }); lo = iv.s; hi = iv.e; continue; }
    lo = Math.min(lo, iv.s);
    hi = Math.max(hi, iv.e);
  }
  out.push({ s: lo, e: hi });
  return out;
}

// Is [s, e] fully inside the covered spans?
const spanCovered = (spans: { s: number; e: number }[], s: number, e: number): boolean =>
  spans.some((iv) => iv.s <= s && iv.e >= e);


// THE PLAN, per series.
//
// The truthful target is the coverage the series ALREADY holds — the union of
// every chunk's own span. The plan then reproduces that exact coverage with the
// fewest chunks possible: walk the coverage oldest first, and at each step keep
// the one chunk that starts at or before the cursor and reaches furthest. On a
// tie the chunk sitting on the 200-bar ladder wins, because that is the one the
// walk itself writes.
//
// That keeps a contiguous series and drops only chunks whose every bar is
// already held by a kept chunk: thousands of shifted copies of the same few
// days collapse to the handful that actually span them. The newest chunk of a
// series and any chunk carrying deep_done are never dropped.
function planSeries(
  rows: any[],
  stepMs: number,
): { drop: { key: string; why: string }[]; keptKeys: string[]; coverage: { s: number; e: number }[] } {
  const timed = rows
    .map((r) => ({ row: r, key: String(r.key || ''), s: startMs(r), e: endMs(r) }))
    .filter((r) => r.key && r.s && r.e && r.e >= r.s);
  if (!timed.length) return { drop: [], keptKeys: [], coverage: [] };

  const s0 = timed.reduce((m, r) => Math.min(m, r.s), timed[0].s);
  const quantum = CHUNK_BARS * stepMs;
  const newestEnd = timed.reduce((m, r) => Math.max(m, r.e), timed[0].e);
  const protectedKey = new Set<string>();
  timed.forEach((r) => {
    if (r.e === newestEnd || r.row.deep_done === true) protectedKey.add(r.key);
  });

  // The coverage that must survive, merged and ordered.
  let target: { s: number; e: number }[] = [];
  timed.forEach((r) => { target = addSpan(target, r.s, r.e); });

  const onLadder = (r: { s: number }) => stepMs > 0 && (r.s - s0) % quantum === 0;
  const byStart = timed.slice().sort((a, b) => a.s - b.s || b.e - a.e);
  const keptKeys = new Set<string>();
  let cursorIndex = 0;

  for (const iv of target) {
    let cur = iv.s;
    while (cur <= iv.e) {
      while (cursorIndex < byStart.length && byStart[cursorIndex].s <= cur) cursorIndex += 1;
      let pick: (typeof byStart)[number] | null = null;
      for (let i = 0; i < cursorIndex; i += 1) {
        const c = byStart[i];
        if (c.e < cur) continue;
        if (!pick) { pick = c; continue; }
        if (c.e > pick.e) { pick = c; continue; }
        if (c.e === pick.e && onLadder(c) && !onLadder(pick)) pick = c;
      }
      if (!pick) break;
      keptKeys.add(pick.key);
      cur = pick.e + 1;
    }
  }

  const drop: { key: string; why: string }[] = [];
  timed.forEach((r) => {
    if (keptKeys.has(r.key) || protectedKey.has(r.key)) return;
    drop.push({ key: r.key, why: 'bars already held by a kept chunk' });
  });

  return { drop, keptKeys: [...keptKeys], coverage: target };
}


async function readSymbolChunks(base44: any, symbol: string): Promise<any[]> {
  const rows: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 40; page += 1) {
    const res: any = await base44.asServiceRole.entities.MarketCandle
      .filter({ symbol }, { limit: PAGE, cursor, fields: FIELDS })
      .catch(() => null);
    if (!res) break;
    rows.push(...rowsOf(res));
    cursor = res?.next_cursor;
    if (!cursor) break;
  }
  return rows;
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const apply = body?.apply === true;
    const symbols = (Array.isArray(body?.symbols) ? body.symbols : [])
      .map((s: any) => String(s).trim())
      .filter(Boolean)
      .slice(0, 10);
    if (!symbols.length) {
      return Response.json({ error: 'Pass the instruments to check as symbols: ["ETHUSD", "BTCUSD", …]' }, { status: 400 });
    }
    const budgetMs = Math.min(Math.max(Number(body?.budget_ms) || BUDGET_MS, 10000), 120000);
    const started = Date.now();
    const instruments: any[] = [];
    let notReached: string[] = [];

    for (let i = 0; i < symbols.length; i += 1) {
      if (Date.now() - started > budgetMs) { notReached = symbols.slice(i); break; }
      const symbol = symbols[i];
      const rows = await readSymbolChunks(base44, symbol);
      const byTf = new Map<string, any[]>();
      rows.forEach((r) => {
        const tf = String(r.timeframe || '');
        if (!tf) return;
        if (!byTf.has(tf)) byTf.set(tf, []);
        byTf.get(tf).push(r);
      });

      const keys: string[] = [];
      const timeframes: Record<string, any> = {};
      let keptRows = 0;
      byTf.forEach((list, tf) => {
        const { drop, keptKeys, coverage } = planSeries(list, TF_MS[tf] || 0);
        keys.push(...drop.map((d) => d.key));
        keptRows += keptKeys.length;
        timeframes[tf] = {
          rows: list.length,
          keep: keptKeys.length,
          drop: drop.length,
          first: coverage.length ? new Date(coverage[0].s).toISOString() : null,
          last: coverage.length ? new Date(coverage[coverage.length - 1].e).toISOString() : null,
        };
      });

      let deleted = 0;
      if (apply && keys.length) {
        for (let k = 0; k < keys.length; k += DELETE_BATCH) {
          const batch = keys.slice(k, k + DELETE_BATCH);
          try {
            await base44.asServiceRole.entities.MarketCandle.deleteMany({ key: { $in: batch } });
            deleted += batch.length;
          } catch (e: any) {
            console.error(`[candleDedupe] ${symbol}: batch refused — ${String(e?.message || e).slice(0, 200)}`);
            break;
          }
        }
      }

      instruments.push({
        symbol,
        rows: rows.length,
        keep: keptRows,
        planned: keys.length,
        deleted,
        timeframes,
        sample: keys.slice(0, 3),
      });
    }

    return Response.json({
      ok: true,
      apply,
      dry_run: !apply,
      elapsed_ms: Date.now() - started,
      scanned: instruments.length,
      rows_before: instruments.reduce((n, s) => n + s.rows, 0),
      deleted: instruments.reduce((n, s) => n + s.deleted, 0),
      planned: instruments.reduce((n, s) => n + s.planned, 0),
      instruments,
      not_reached: notReached,
      note: apply
        ? 'Only MarketCandle chunks whose whole span was already covered by a kept chunk were removed.'
        : 'Nothing was deleted — call again with { "apply": true } to remove the planned chunks.',
    });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}