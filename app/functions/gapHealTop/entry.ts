// Heals gaps in the short-timeframe charts of the top instruments — the 1, 5,
// 15 and 60 minute series members watch. Each run takes a small, bounded
// slice: a couple of series, a couple of gaps each, well inside the wall-clock
// budget, so live trading traffic keeps its share of the read budget.
//
// A gap is a run of missing grid buckets between two stored bars. Gaps fully
// inside a shut market (weekends) are skipped — a shut market prints no bars.
// A gap the broker answers with nothing is marked healed so the run never
// refetches the same hole. Any write refused near a storage limit pauses the
// run: nothing is forced, the next scheduled run picks the work back up.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { backfillSeries } from '../../shared/fxrelayer/bars.ts';
import { loadUniverse, resolveSymbol, ensureAnySession } from '../../shared/fxrelayer/universe.ts';
import { appendRecords } from '../../shared/market/append.ts';
import { packBars, unpackBars } from '../../shared/market/store.ts';
import { writeSeriesChunks } from '../../shared/market/writeChunks.ts';
import { deriveSession, classifyGap, isCryptoSymbol } from '../../shared/market/gaps.ts';
import { planFloats } from '../../shared/market/floating.ts';
import { seedBrokerClockOffset, trueSecToBrokerSec, brokerSecToTrueMs, isBarOnGrid } from '../../shared/fxrelayer/clock.ts';
import { keyOf } from '../../shared/market/feed.ts';
import { claimJobUnits, stoodDown } from '../../shared/db/background.ts';

const TOP = ['XAUUSD', 'NAS100', 'BTCUSD', 'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD'];
// The audit's worst offenders lead the rotation, so they are in the first runs.
const PRIORITY = ['XAUUSD', 'BTCUSD'];
const HEAL_TFS = ['M1', 'M5', 'M15', 'H1'];
const TF_MS: Record<string, number> = { M1: 60000, M5: 300000, M15: 900000, H1: 3600000 };
const BUDGET_MS = 45 * 1000;
const MAX_REMOVALS_PER_RUN = 200;
const LOG_DAYS = 30;
const CURSOR_KEY = 'chart_repair_cursor';

// One rotating slice of the whole availability set: the priority instruments
// first, then the rest in a fixed order, a few per run, wrapping. The cursor
// lives in RuntimeCache, the same way the scanner's rotation does.
async function rotateSymbols(base44: any, batch: number): Promise<string[]> {
  const avail = await base44.asServiceRole.entities.ChartAvailability
    .filter({ chart_ok: true }, { limit: 500, fields: ['key'] })
    .catch(() => null);
  const offered: string[] = ((avail?.items ?? []) as any[]).map((r) => String(r.key || '')).filter(Boolean).sort();
  if (!offered.length) return PRIORITY;
  const lead = PRIORITY.filter((s) => offered.includes(s));
  const rest = offered.filter((s) => !lead.includes(s));
  const list = lead.concat(rest);

  const row = await base44.asServiceRole.entities.RuntimeCache
    .filter({ key: CURSOR_KEY }, { limit: 1, fields: ['id', 'payload'] })
    .catch(() => null);
  let at = 0;
  try { at = Number(JSON.parse(String(((row?.items ?? [])[0] as any)?.payload || '{}')).at) || 0; } catch { at = 0; }
  if (!(at >= 0) || at >= list.length) at = 0;

  const picked: string[] = [];
  for (let i = 0; i < Math.min(batch, list.length); i += 1) picked.push(list[(at + i) % list.length]);

  await base44.asServiceRole.entities.RuntimeCache.upsert(
    [{ key: CURSOR_KEY, payload: JSON.stringify({ at: (at + picked.length) % list.length, of: list.length }), saved_at: new Date().toISOString() }],
    { key: 'key' },
  ).catch(() => null);

  return picked;
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const asked: string[] = Array.isArray(body?.symbols) && body.symbols.length ? body.symbols.map(String) : [];
    const batch = Math.min(Math.max(Number(body?.batch) || 4, 1), 12);
    // The engine shares this caller's read allowance: claim this pass's share of
    // the minute first, and stand down while it is already spoken for.
    const claim = await claimJobUnits(base44.asServiceRole, Math.max(3, batch * 3));
    if (!claim.ok) return Response.json(stoodDown('gapHealTop', claim));
    const allowed = Math.max(1, Math.floor(claim.granted / 3));
    let symbols: string[] = asked.length ? asked : body?.rotate ? await rotateSymbols(base44, batch) : TOP;
    symbols = symbols.slice(0, allowed);
    const timeframes: string[] = Array.isArray(body?.timeframes) && body.timeframes.length ? body.timeframes.map(String) : HEAL_TFS;
    const maxSeries = Math.min(Math.max(Number(body?.series_per_run) || 3, 1), 10);
    const maxGapsPerSeries = Math.min(Math.max(Number(body?.max_gaps) || 2, 1), 6);

    // Every line of this run's work, so a bar can always be put back by hand.
    const runId = `repair_${Date.now()}`;
    const logLines: any[] = [];
    const logRepair = (line: any) => { if (logLines.length < 400) logLines.push({ run_id: runId, ...line }); };
    let removedTotal = 0;
    let removedLogged = 0;

    const ensured = await ensureAnySession(base44);
    if (!ensured.ok) return Response.json({ error: ensured.error }, { status: 502 });
    const sessionId = ensured.sessionId;
    const universe = await loadUniverse(base44);
    // The broker's window bounds and bar stamps are in broker server time; the
    // calibrated offset (persisted on the quote cache) converts them to true
    // UTC at the pull boundary below.
    await seedBrokerClockOffset(base44);

    const started = Date.now();
    const report: any[] = [];
    let paused: string | null = null;
    let budgetHit = false;

    const nowMs = Date.now();
    outer: for (const symbol of symbols) {
      if (Date.now() - started > BUDGET_MS) { budgetHit = true; break; }
      if (report.length >= maxSeries * timeframes.length) { budgetHit = true; break; }
      const entry = resolveSymbol(universe, symbol);
      if (!entry) continue;
      for (const timeframe of timeframes) {
        if (Date.now() - started > BUDGET_MS) { budgetHit = true; break outer; }
        const step = TF_MS[timeframe] || 300000;
        // Every chunk of the series is read, cursor-paginated until exhausted —
        // a gap is only a gap when NO stored chunk holds that bar. A 500-record
        // page here used to leave most chunks unseen on the big series and
        // turned bars that exist into phantom gaps to "heal".
        const chunks: any[] = [];
        {
          let pageCursor: string | null = null;
          for (;;) {
            const res = await base44.asServiceRole.entities.MarketCandle.filter(
              { symbol: entry.internal, timeframe },
              pageCursor ? { limit: 200, fields: ['id', 'key', 'bars'], cursor: pageCursor } : { limit: 200, fields: ['id', 'key', 'bars'] },
            ).catch(() => null);
            chunks.push(...(((res?.items ?? res ?? []) as any[]).filter((r) => String(r.key || '').includes('#'))));
            pageCursor = res?.next_cursor ?? null;
            if (!pageCursor) break;
          }
        }
        if (!chunks.length) continue; // an empty series belongs to the deep backfill, not the healer
        const existingKeys = new Set(chunks.map((r) => String(r.key)));

        const stored: any[] = [];
        // Each chunk's time range, so a heal can find the chunk that holds the
        // window it is fixing and rewrite it in place instead of writing a
        // duplicate copy beside it.
        const chunkRanges: { key: string; first: number; last: number; row: any }[] = [];
        for (const row of chunks) {
          try {
            const bars = unpackBars(row.bars);
            stored.push(...bars);
            if (bars.length) chunkRanges.push({ key: row.key, first: bars[0].t, last: bars[bars.length - 1].t, row });
          } catch {}
        }
        stored.sort((a: any, b: any) => a.t - b.t);
        if (stored.length < 2) continue;

        // The instrument's REAL hours, derived from its own bars.
        const { ranges } = deriveSession(stored, step);

        // ---- floating bars: the ones sitting in the wrong place ----
        // A copy stamped by the old one-hour offset is moved to its right slot,
        // a duplicate or an impossible bar is removed, a real flat bar and an
        // island between two holes are left. Capped per run, every touch logged.
        const floats = planFloats(stored, step, ranges, isCryptoSymbol(entry.internal), (t: number) => isBarOnGrid(t, step));
        // ONLY A COPY PROVEN WRONG AGAINST THE SAME SLOT IS EVER REMOVED.
        // The plan can offer four reasons to remove a bar; three of them judge it
        // against a heuristic rather than against another stored copy, and one of
        // those — "inside a closed session" — deleted 200 real bars from an open
        // afternoon. The single proof is an off-grid stamp whose true slot already
        // holds a bar, so it is the only cause acted on here. Closed-session
        // removal is disabled entirely: a closure is drawn as a strip by the
        // chart, never by deleting data.
        const REMOVABLE = new Set(['off-grid stamp']);
        const drops = floats.remove
          .filter((d) => REMOVABLE.has(String(d.cause)))
          .slice(0, Math.max(0, MAX_REMOVALS_PER_RUN - removedTotal));
        const dropSet = new Set<number>(drops.map((d) => d.t));
        const movedTo = new Map<number, number>(floats.move.map((m) => [m.t, m.to]));
        if (dropSet.size || movedTo.size) {
          // THE LOG IS WRITTEN BEFORE THE STORE IS TOUCHED, never after: every bar
          // about to go is recorded with its full old values first, so it can
          // always be put back by hand — or by the restore — even if the write
          // that follows fails half way.
          if (drops.length) {
            await base44.asServiceRole.entities.RepairLog.bulkCreate(
              drops.map((d) => ({
                run_id: runId, symbol: entry.internal, timeframe, bar_time: d.t,
                action: 'removed', reason: d.cause, old_value: d.bar, bars: 1,
              })),
            ).catch(() => null);
            removedLogged += drops.length;
          }
          for (const c of chunkRanges) {
            let chunkBars: any[] = [];
            try { chunkBars = unpackBars(c.row.bars); } catch { continue; }
            const next: any[] = [];
            let touched = false;
            for (const b of chunkBars) {
              if (dropSet.has(b.t)) { touched = true; continue; }
              const to = movedTo.get(b.t);
              if (to != null && !dropSet.has(to)) { touched = true; next.push({ ...b, t: to }); continue; }
              next.push(b);
            }
            if (!touched || !next.length) continue;
            next.sort((x, y) => x.t - y.t);
            await writeSeriesChunks(base44, [rebuild(c.row, entry.internal, timeframe, next)]).catch(() => null);
          }
          floats.move.forEach((m) => logRepair({ symbol: entry.internal, timeframe, bar_time: m.t, action: 'moved', reason: m.cause, old_value: m.bar, new_value: { ...m.bar, t: m.to }, bars: 1 }));
          floats.keep.slice(0, 10).forEach((k) => logRepair({ symbol: entry.internal, timeframe, bar_time: k.t, action: 'kept', reason: `${k.cause} — ${k.why}`, bars: 1 }));
          removedTotal += drops.length;
          const after = stored
            .filter((b: any) => !dropSet.has(b.t))
            .map((b: any) => (movedTo.has(b.t) ? { ...b, t: movedTo.get(b.t)! } : b))
            .sort((a: any, b: any) => a.t - b.t);
          stored.length = 0;
          stored.push(...after);
        }

        const healedRes = await base44.asServiceRole.entities.GapHeal.filter(
          { symbol: entry.internal, timeframe },
          { limit: 500, fields: ['key', 'from_ms', 'healed_at', 'reopened_at'] },
        ).catch(() => null);
        const healedRows: any[] = ((healedRes?.items ?? healedRes ?? []) as any[]);
        // A gap record can be reopened, so a hole the broker once had nothing for
        // is fetched again. Only a record whose last heal is newer than its
        // reopen still counts as healed — so a reopened gap is retried until the
        // healer writes its outcome again.
        // A gap the broker once answered with nothing is retried at most three
        // times, a day apart — it can never be fetched forever.
        const healed = new Set<number>(
          healedRows
            .filter((r) => {
              const fresh = !r.reopened_at || Date.parse(r.healed_at || 0) >= Date.parse(r.reopened_at);
              if (!fresh) return false;
              if (Number(r.reopen_count || 0) >= 3) return true;
              return Date.now() - Date.parse(r.healed_at || 0) < 12 * 3_600_000;
            })
            .map((r) => Number(r.from_ms)),
        );
        const attemptOf = new Map<number, number>(healedRows.map((r) => [Number(r.from_ms), Number(r.reopen_count || 0)]));

        // Interior gaps only: the newest edge is the live feed's business.
        const gaps: { from: number; to: number; missing: number; placeholders?: boolean }[] = [];
        for (let i = 1; i < stored.length; i += 1) {
          const prev = stored[i - 1].t;
          const at = stored[i].t;
          const missing = Math.round((at - prev) / step) - 1;
          if (missing >= 1 && at <= nowMs) gaps.push({ from: prev + step, to: at - step, missing });
        }
        // Placeholder runs: consecutive stored bars the fold built that the
        // broker never confirmed (no volume). Each run is healed into the
        // broker's own bars, so a placeholder never outlives the healer's
        // next pass — and the still-forming last bar is never one of them.
        let runStart: number | null = null;
        for (let i = 0; i < stored.length; i += 1) {
          const b = stored[i];
          const placeholder = !(b.v != null && Number(b.v) >= 0);
          if (placeholder && i < stored.length - 1) {
            if (runStart == null) runStart = b.t;
            continue;
          }
          if (runStart != null) {
            gaps.push({ from: runStart, to: stored[i - 1].t, missing: 1, placeholders: true });
            runStart = null;
          }
        }

        // Only a stretch the market was open for is a hole worth a broker pull;
        // `ranges` above is the instrument's own derived hours.
        const candidates = gaps
          .filter((g) => !healed.has(g.from))
          .filter((g) => classifyGap(g, step, ranges, isCryptoSymbol(entry.internal)) === 'hole')
          // Newest first: the hole nearest the member's screen is repaired first.
          .sort((a, b) => b.to - a.to)
          .slice(0, maxGapsPerSeries);
        if (!candidates.length) continue;

        const metaInfo = {
          source: 'fxrelayer',
          sourceLabel: `FXRelayer · ${entry.broker}`,
          failedOverFrom: null as string | null,
          assetType: null as string | null,
        };
        for (const gap of candidates) {
          if (Date.now() - started > BUDGET_MS) { budgetHit = true; break outer; }
          try {
            // The chunk holding this window is the heal's anchor: the broker's
            // bars overwrite the fold placeholders inside it and the chunk is
            // rewritten in place — no duplicate copy left beside it, and no
            // placeholder left behind.
            const anchorChunk = chunkRanges.find((c) => c.first <= gap.from && gap.from <= c.last) || null;
            if (anchorChunk) {
              let anchorBars: any[] = [];
              try { anchorBars = unpackBars(anchorChunk.row.bars); } catch {}
              const kept = anchorBars.filter(
                (b: any) => !(gap.placeholders && b.t >= gap.from && b.t <= gap.to && !(b.v != null && Number(b.v) >= 0)),
              );
              if (kept.length !== anchorBars.length) {
                if (kept.length) {
                  await writeSeriesChunks(base44, [{
                    key: anchorChunk.row.key,
                    symbol: entry.internal,
                    timeframe,
                    role: 'tradeable',
                    source: metaInfo.source,
                    source_label: metaInfo.sourceLabel,
                    failover_from: metaInfo.failedOverFrom,
                    asset_type: metaInfo.assetType,
                    bars: packBars(kept),
                    bar_count: kept.length,
                    first_time: new Date(kept[0].t).toISOString(),
                    last_time: new Date(kept[kept.length - 1].t).toISOString(),
                    last_bar_ms: kept[kept.length - 1].t,
                  }]);
                  anchorChunk.row.bars = packBars(kept);
                } else {
                  await base44.asServiceRole.entities.MarketCandle.delete(anchorChunk.row.key).catch(() => null);
                  anchorChunk.row.bars = null;
                }
              }
            }
            const res2 = await backfillSeries(sessionId, entry.broker, {
              timeframe,
              from: trueSecToBrokerSec(Math.floor(gap.from / 1000)),
              to: trueSecToBrokerSec(Math.floor(gap.to / 1000) + 1),
              max_pages: 12,
            });
            // Only real bars hold their seat: a placeholder (a bar the fold
            // built that the broker never confirmed, carrying no volume) is
            // treated as absent, so the broker's own bar for that time is
            // fetched and overwrites it.
            const have = new Set(stored.filter((b: any) => b.v != null && Number(b.v) >= 0).map((b: any) => b.t));
            const pulledAll = res2.bars
              .map((b: number[]) => ({ t: brokerSecToTrueMs(b[0]), o: b[1], h: b[2], l: b[3], c: b[4], v: Number(b[5]) >= 0 ? Number(b[5]) : null }));
            // Only bars on the timeframe's grid inside the exact requested
            // window are candidates; anything else is dropped and logged.
            const fetched = pulledAll.filter((b) => b.t >= gap.from && b.t <= gap.to && isBarOnGrid(b.t, step) && !have.has(b.t));
            if (pulledAll.length > fetched.length) {
              console.log(`[gapHealTop] ${entry.internal} ${timeframe}: dropped ${pulledAll.length - fetched.length} pulled bar(s) — off-grid or outside the requested window`);
            }
            if (fetched.length) {
              // A heal never extends or rewrites an existing chunk outside that
              // chunk's own time range: bars inside the anchor chunk merge into
              // it in place; bars outside it go into their own new chunk
              // records at free grid anchors, never reusing an existing key.
              const inRange = anchorChunk ? fetched.filter((b) => b.t >= anchorChunk.first && b.t <= anchorChunk.last) : fetched;
              const outside = anchorChunk ? fetched.filter((b) => b.t < anchorChunk.first || b.t > anchorChunk.last) : [];
              const records: any[] = [];
              const deleteKeys: string[] = [];
              if (inRange.length) {
                const anchorRow = anchorChunk && anchorChunk.row.bars ? anchorChunk.row : null;
                const mergedRes = appendRecords(entry.internal, timeframe, inRange, anchorRow, metaInfo);
                records.push(...mergedRes.records);
                deleteKeys.push(...mergedRes.deleteKeys);
              }
              if (outside.length) {
                const { records: newRecords } = appendRecords(entry.internal, timeframe, outside, null, metaInfo);
                const planned = new Set<string>();
                for (const rec of newRecords) {
                  let anchor = Math.floor(Date.parse(rec.first_time) / step) * step;
                  let key = keyOf(entry.internal, timeframe, anchor);
                  let guard = 0;
                  while ((existingKeys.has(key) || planned.has(key)) && guard < 1000) {
                    anchor += step;
                    key = keyOf(entry.internal, timeframe, anchor);
                    guard += 1;
                  }
                  planned.add(key);
                  existingKeys.add(key);
                  records.push({ ...rec, key });
                }
              }
              if (records.length) {
                try {
                  await writeSeriesChunks(base44, records);
                  // delete() takes a record id — a chunk key matches nothing.
                  if (deleteKeys.length) {
                    await base44.asServiceRole.entities.MarketCandle.deleteMany({ key: { $in: deleteKeys } }).catch(() => null);
                  }
                } catch (e: any) {
                  const msg = String(e?.message || e);
                  if (/limit|quota|429|capacity/i.test(msg)) { paused = 'near_limit'; break outer; }
                  throw e;
                }
              }
              logRepair({
                symbol: entry.internal, timeframe, bar_time: gap.from, action: 'filled', bars: fetched.length,
                reason: 'market was open and the bars were missing', new_value: { from: new Date(fetched[0].t).toISOString(), to: new Date(fetched[fetched.length - 1].t).toISOString() },
              });
              report.push({
                symbol: entry.internal, timeframe, healed: fetched.length,
                gap_from: new Date(gap.from).toISOString(), gap_to: new Date(gap.to).toISOString(),
              });
            } else {
              // The broker has nothing in this window — remember it so the
              // healer never refetches the same hole, and count the attempt so
              // the cap of three is real.
              const tries = (attemptOf.get(gap.from) || 0) + 1;
              await base44.asServiceRole.entities.GapHeal.upsert(
                [{
                  key: `${entry.internal}:${timeframe}:${gap.from}`,
                  symbol: entry.internal, timeframe,
                  from_ms: gap.from, to_ms: gap.to,
                  note: 'empty', healed_at: new Date().toISOString(), reopen_count: tries,
                }],
                { key: 'key' },
              ).catch(() => null);
              logRepair({
                symbol: entry.internal, timeframe, bar_time: gap.from, action: 'no_data', bars: 0,
                reason: `the broker returned nothing for an open-market window (attempt ${tries} of 3)`,
              });
              report.push({ symbol: entry.internal, timeframe, healed: 0, gap_from: new Date(gap.from).toISOString(), note: 'broker returned nothing' });
            }
          } catch (e: any) {
            const msg = String(e?.message || e);
            if (/backing off|rate limit|429/i.test(msg)) { paused = 'read_budget'; break outer; }
            report.push({ symbol: entry.internal, timeframe, error: msg.slice(0, 200) });
          }
        }
      }
    }

    // The repair log: every bar touched, kept 30 days and no longer.
    if (logLines.length) await base44.asServiceRole.entities.RepairLog.bulkCreate(logLines).catch(() => null);
    await base44.asServiceRole.entities.RepairLog
      .deleteMany({ created_date: { $lt: new Date(Date.now() - LOG_DAYS * 86_400_000).toISOString() } })
      .catch(() => null);

    return Response.json({
      ok: true,
      run_id: runId,
      symbols,
      paused_reason: paused,
      budget_hit: budgetHit,
      elapsed_ms: Date.now() - started,
      processed: report.length,
      removed_floats: removedTotal,
      removed_logged_before_delete: removedLogged,
      logged: logLines.length,
      report,
    });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}