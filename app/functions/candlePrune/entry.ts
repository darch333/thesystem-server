// CAPPING THE CANDLE STORE — MarketCandle only.
//
// Four kinds of chunk row have no reason to exist and only make every series
// read heavier:
//   1. DEPTH BEYOND THE CAP — bars older than a timeframe can usefully show or
//      the analysis can use (M1 10,000 bars, M5/M15/M30/H1 20,000, H4 10,000,
//      D1 5,000, W1/MN1 1,000). Depth is measured in TIME from the series' own
//      newest bar, so this needs no bar counts and no payload reads.
//   2. SUPERSEDED / DUPLICATE COPIES — two rows carrying the same key.
//   3. INSTRUMENTS THE BROKER NO LONGER LISTS — only a symbol that has a stored
//      verdict of "not offered" AND is absent from the broker's own list.
//
// SAFETY RULES, checked before a single key is deleted:
//   • the newest chunk of any series is never deleted;
//   • nothing within the latest 2,000 M1 bars or 1,000 bars of any other frame
//     is ever deleted, whatever the cap says;
//   • a symbol with no verdict yet, or one that is offered, is only ever
//     trimmed for depth and duplicates — never removed;
//   • the entity is MarketCandle and nothing else;
//   • if any planned key fails a check the whole batch aborts and deletes
//     nothing.
//
// Two ways to run it:
//   • manual (no body): dry run, reports the plan and changes nothing;
//   • scheduled ({ apply: true, batch: 300 }): applies up to `batch` keys, at
//     most once a day, and stores before/after counts plus an integrity check
//     in RuntimeCache (key candle_prune_report).
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';

const TF_MS: Record<string, number> = {
  M1: 60000, M5: 300000, M15: 900000, M30: 1800000, H1: 3600000, H4: 14400000,
  D1: 86400000, W1: 604800000, MN1: 2592000000,
};
const DEFAULT_CAPS: Record<string, number> = {
  M1: 10000, M5: 20000, M15: 20000, M30: 20000, H1: 20000, H4: 10000,
  D1: 5000, W1: 1000, MN1: 1000,
};
// The floor no cap can go below: the bars a chart and the analysis always use.
const GUARD_BARS: Record<string, number> = { M1: 2000 };
const GUARD_DEFAULT = 1000;
const PAGE = 500;
const MAX_BATCH = 300;
const ONCE_PER_MS = 20 * 3600 * 1000;
const REPORT_KEY = 'candle_prune_report';
const LAST_KEY = 'candle_prune_last';

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items ?? []);

async function readAll(base44: any, fields: string[]): Promise<any[]> {
  const rows: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 60; page += 1) {
    const res: any = await base44.asServiceRole.entities.MarketCandle.filter(
      {},
      { limit: PAGE, cursor, fields },
    ).catch(() => null);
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
    const dryRun = !apply;
    const batch = Math.min(Math.max(Number(body?.batch) || MAX_BATCH, 50), MAX_BATCH);
    const caps = { ...DEFAULT_CAPS, ...(body?.caps || {}) };
    const dropUnoffered = body?.drop_unoffered === true || apply;

    // ── Once a day when scheduled ───────────────────────────────────────────
    if (apply) {
      const lastPage = await base44.asServiceRole.entities.RuntimeCache.filter(
        { key: LAST_KEY },
        { limit: 1, fields: ['saved_at'] },
      ).catch(() => null);
      const lastAt = Date.parse(rowsOf(lastPage)[0]?.saved_at || '') || 0;
      if (lastAt && Date.now() - lastAt < ONCE_PER_MS) {
        return Response.json({
          ok: true, skipped: 'not_due', last_run_at: new Date(lastAt).toISOString(),
          note: 'The trim runs at most once a day; the next scheduled slot will apply it.',
        });
      }
    }

    // ── Every chunk row, key and stamp only ─────────────────────────────────
    const rows = await readAll(base44, ['id', 'key', 'symbol', 'timeframe', 'last_bar_ms', 'bar_count', 'created_date']);
    const beforeRows = rows.length;
    const beforeBars = rows.reduce((n, r) => n + (Number(r.bar_count) || 0), 0);

    // ── Which instruments are offered, which are settled hidden ─────────────
    const offered = new Set<string>();
    const settledHidden = new Set<string>();
    let oc: string | undefined;
    for (let page = 0; page < 6; page += 1) {
      const res: any = await base44.asServiceRole.entities.ChartAvailability.filter(
        {},
        { limit: PAGE, cursor: oc, fields: ['key', 'chart_ok'] },
      ).catch(() => null);
      if (!res) break;
      rowsOf(res).forEach((r: any) => {
        const k = String(r?.key || '').toUpperCase();
        if (!k) return;
        if (r.chart_ok === true) offered.add(k);
        else if (r.chart_ok === false) settledHidden.add(k);
      });
      oc = res?.next_cursor;
      if (!oc) break;
    }
    // The broker's own list: a symbol still listed here is never removed.
    const listed = new Set<string>();
    let bc: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res: any = await base44.asServiceRole.entities.BrokerSymbol.filter(
        {},
        { limit: PAGE, cursor: bc, fields: ['name'] },
      ).catch(() => null);
      if (!res) break;
      rowsOf(res).forEach((r: any) => r?.name && listed.add(String(r.name).toUpperCase()));
      bc = res?.next_cursor;
      if (!bc) break;
    }

    // ── The newest chunk of every series, and the newest bar ────────────────
    const newestBar = new Map<string, number>();
    const newestKey = new Map<string, string>();
    rows.forEach((r) => {
      const series = `${String(r.symbol)}|${String(r.timeframe)}`;
      const t = Number(r.last_bar_ms) || 0;
      if (t > (newestBar.get(series) || 0)) { newestBar.set(series, t); newestKey.set(series, String(r.key || '')); }
    });

    // ── The plan ────────────────────────────────────────────────────────────
    const seen = new Map<string, any>();
    const drop = new Map<string, string>();
    rows.forEach((r) => {
      const key = String(r.key || '');
      if (!key) return;
      const sym = String(r.symbol || '').toUpperCase();
      const tf = String(r.timeframe || '').toUpperCase();
      const series = `${String(r.symbol)}|${String(r.timeframe)}`;
      // RULE 1: the newest chunk of a series is never a candidate, ever.
      if (newestKey.get(series) === key) return;

      // RULE 3: an unoffered instrument is removed only when it is settled
      // hidden AND the broker no longer lists it. Anything else is trimmed for
      // depth and duplicates only.
      if (dropUnoffered && sym && settledHidden.has(sym) && !listed.has(sym)) {
        drop.set(key, 'instrument no longer listed by the broker');
        return;
      }

      const prev = seen.get(key);
      if (prev) {
        const a = Date.parse(prev.created_date || '') || 0;
        const b = Date.parse(r.created_date || '') || 0;
        drop.set(String((a >= b ? prev : r).id), 'duplicate of the same chunk key');
        return;
      }
      seen.set(key, r);

      const cap = caps[tf];
      const step = TF_MS[tf];
      if (!cap || !step) return; // an unknown frame is never touched by the cap
      const top = newestBar.get(series) || 0;
      const t = Number(r.last_bar_ms) || 0;
      const guard = GUARD_BARS[tf] ?? GUARD_DEFAULT;
      if (!top || !t) return;
      // RULE 2: never inside the guard window, whatever the cap says.
      if (top - t <= guard * step) return;
      if (top - t > cap * step) drop.set(key, `older than ${cap} ${tf} bars`);
    });

    const plan = Array.from(drop.entries()).map(([key, why]) => ({ key, why }));

    // ── The plan is verified before anything is deleted ─────────────────────
    const byKey = new Map<string, any>();
    rows.forEach((r) => { if (r.key && !byKey.has(String(r.key))) byKey.set(String(r.key), r); });
    const violations: string[] = [];
    plan.forEach(({ key, why }) => {
      const row = byKey.get(key);
      if (!row) { violations.push(`${key}: not found in the store`); return; }
      const series = `${String(row.symbol)}|${String(row.timeframe)}`;
      if (newestKey.get(series) === key) violations.push(`${key}: is the newest chunk of its series`);
      const sym = String(row.symbol || '').toUpperCase();
      if (why.includes('no longer listed') && !(settledHidden.has(sym) && !listed.has(sym))) {
        violations.push(`${key}: instrument is offered or still listed`);
      }
      if (!why.includes('duplicate') && !why.includes('no longer listed')) {
        const tf = String(row.timeframe || '').toUpperCase();
        const step = TF_MS[tf];
        const top = newestBar.get(series) || 0;
        const guard = GUARD_BARS[tf] ?? GUARD_DEFAULT;
        if (!step || !top || top - (Number(row.last_bar_ms) || 0) <= guard * step) {
          violations.push(`${key}: inside the guard window`);
        }
      }
    });

    const byWhy: Record<string, number> = {};
    plan.forEach((p) => { byWhy[p.why] = (byWhy[p.why] || 0) + 1; });

    if (violations.length) {
      return Response.json({
        ok: false,
        aborted: true,
        reason: 'a planned key failed a safety check — nothing was deleted',
        violations: violations.slice(0, 20),
        dry_run: dryRun,
        before: { rows: beforeRows, bars: beforeBars },
        planned: plan.length,
        by_reason: byWhy,
      }, { status: 409 });
    }

    // ── Apply, in one batch of explicit keys ────────────────────────────────
    let deleted = 0;
    let deletedBars = 0;
    const applied: string[] = [];
    if (!dryRun) {
      const keys = plan.slice(0, batch).map((p) => p.key);
      if (keys.length) {
        await base44.asServiceRole.entities.MarketCandle.deleteMany({ key: { $in: keys } });
        deleted = keys.length;
        applied.push(...keys);
        keys.forEach((k) => { deletedBars += Number(byKey.get(k)?.bar_count) || 0; });
      }
    }

    // ── Integrity: the newest bar of every offered series is unchanged ──────
    let afterRows = beforeRows - deleted;
    let integrity: any = { checked: 0, changed: [], ok: true };
    if (!dryRun) {
      const after = await readAll(base44, ['symbol', 'timeframe', 'last_bar_ms']);
      afterRows = after.length;
      const afterNewest = new Map<string, number>();
      after.forEach((r) => {
        const series = `${String(r.symbol)}|${String(r.timeframe)}`;
        const t = Number(r.last_bar_ms) || 0;
        if (t > (afterNewest.get(series) || 0)) afterNewest.set(series, t);
      });
      const changed: string[] = [];
      let checked = 0;
      offered.forEach((sym) => {
        [...newestBar.entries()].forEach(([series, t]) => {
          if (!series.startsWith(`${sym}|`)) return;
          checked += 1;
          const now = afterNewest.get(series) || 0;
          if (now !== t) changed.push(`${sym} ${series.split('|')[1]}: ${t} -> ${now}`);
        });
      });
      integrity = { checked, changed: changed.slice(0, 20), ok: changed.length === 0 };

      const savedAt = new Date().toISOString();
      const report = {
        at: savedAt,
        batch,
        before: { rows: beforeRows, bars: beforeBars },
        after: { rows: afterRows, bars: beforeBars - deletedBars },
        deleted_rows: deleted,
        deleted_bars: deletedBars,
        remaining_plan: Math.max(0, plan.length - deleted),
        by_reason: byWhy,
        integrity,
        sample_keys: applied.slice(0, 20),
      };
      await base44.asServiceRole.entities.RuntimeCache.upsert(
        [
          { key: REPORT_KEY, payload: JSON.stringify(report), saved_at: savedAt },
          { key: LAST_KEY, payload: JSON.stringify({ at: savedAt, deleted }), saved_at: savedAt },
        ],
        { key: 'key' },
      ).catch(() => null);
    }

    return Response.json({
      ok: true,
      dry_run: dryRun,
      before: { rows: beforeRows, bars: beforeBars },
      after: dryRun ? null : { rows: afterRows, bars: beforeBars - deletedBars },
      rows_scanned: beforeRows,
      offered_instruments: offered.size,
      settled_hidden: settledHidden.size,
      broker_listed: listed.size,
      planned: plan.length,
      deleted,
      deleted_bars: deletedBars,
      remaining_plan: dryRun ? plan.length : Math.max(0, plan.length - deleted),
      by_reason: byWhy,
      integrity,
      caps,
      guard_bars: { ...GUARD_BARS, default: GUARD_DEFAULT },
      sample: plan.slice(0, 40),
      note: dryRun
        ? 'Nothing was deleted. The scheduled step calls this with { "apply": true, "batch": 300 }.'
        : 'Batch applied. Only MarketCandle chunk keys named by the plan were removed.',
    });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}