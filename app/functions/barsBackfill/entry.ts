// Backfills FXRelayer broker bars into the chunked MarketCandle store —
// GET /sessions/{id}/bars/{symbol}, paged via next_cursor, capped per run so
// the live P&L traffic is never starved.
//
// Deep history: each run walks ONE window per series, backwards from the
// oldest stored bar, until FXRelayer has nothing older — then the series is
// marked deep-done and future runs only refresh its recent bars. A run
// interrupted by the budget or a broker hiccup resumes from the oldest stored
// bar; nothing is lost, nothing is fetched twice.
//
// The queue is the whole stored broker symbol list: indices first, then
// metals, forex, crypto, energies, then stocks and the rest. Admin-only.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { backfillSeries } from '../../shared/fxrelayer/bars.ts';
import { loadUniverse, resolveSymbol, ensureAnySession, CORE_BOARD, CHART_SET, type UniverseEntry } from '../../shared/fxrelayer/universe.ts';
import { appendRecords, appendNewer } from '../../shared/market/append.ts';
import { runTailRefresh } from '../../shared/market/tailRefresh.ts';
import { writeSeriesChunks } from '../../shared/market/writeChunks.ts';
import { seedBrokerClockOffset, trueSecToBrokerSec, brokerSecToTrueMs, isBarOnGrid } from '../../shared/fxrelayer/clock.ts';
import { isUtcSessionSymbol } from '../../shared/market/timeframes.ts';
import { isMarketClosedAt } from '../../shared/market/hours.ts';
import { claimJobUnits, stoodDown } from '../../shared/db/background.ts';

const FULL_TFS = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'];
// The frames the chart offers — the same list as TIMEFRAMES in
// src/lib/scannerPairs.js, most-used first. A pair on the chart board is
// maintained on exactly these: nothing the chart cannot open, and nothing the
// chart draws left out. W1 and MN1 are left out on purpose: the relay answers
// them with "Invalid query parameters", so asking for them every run only
// spent a series slot and never added a bar. Their stored history stays as it
// is, and every frame the chart can actually refresh does.
// D3 is left out because FXRelayer answers it with 422 unsupported_timeframe
// ("Unrecognized candle timeframe") — asking for it every run only spent a
// series slot and never brought back a bar. Every frame the relay does accept
// is still maintained. The supported set lives in fxrelayer/windows.ts.
const CHART_TFS = ['M1', 'M5', 'M15', 'H1', 'H4', 'D1', 'M30', 'M3', 'H2', 'H6', 'H12'];
const TF_SECONDS: Record<string, number> = {
  M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, W1: 604800, MN1: 2592000,
};
const KLASS_PRIORITY = ['index', 'metal', 'forex', 'crypto', 'energy', 'equity', 'etf'];
const READ_LIMIT = 500;
const BUDGET_MS = 150 * 1000; // one run's wall-clock budget — the live feed keeps its share
// The broker's own window cap is 366 days, and a span of exactly that is
// refused as an invalid request. This sits just inside it — the reason the
// H4 and D1 series never advanced was their capped span landing on the limit.
const SPAN_CAP_SECONDS = 365 * 24 * 3600;

type Candle = { t: number; o: number; h: number; l: number; c: number; v: number | null };

// The one chunk a walk rewrites, fetched by its own key. The symbol-wide read
// below carries stamps only, so this is the only payload the run ever pulls.
async function readAnchor(base44: any, mine: any[]): Promise<any | null> {
  const oldest = mine.slice().sort((a: any, b: any) => (String(a.key) < String(b.key) ? -1 : 1))[0];
  if (!oldest?.key) return null;
  const res = await base44.asServiceRole.entities.MarketCandle
    .filter({ key: String(oldest.key) }, { limit: 1, fields: ['key', 'bars'] })
    .catch(() => null);
  return ((res?.items ?? res ?? []) as any[])[0] ?? null;
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    // Larger windows now that the broker answers them cleanly — a month of M5
    // pulls in about half a minute, so twelve pages keeps one series well
    // inside the run's 90-second budget.
    const maxPages = Math.min(Math.max(Number(body?.max_pages) || 12, 1), 40);
    // Tail mode covers many short series a run (they cost a few pages each),
    // so its ceilings are higher; the deep walk keeps its own, tighter ones.
    let seriesPerRun = Math.min(Math.max(Number(body?.series_per_run) || 60, 1), body?.tail === true ? 200 : 80);
    // A run's real unit of progress is a SYMBOL finished across its frames, not
    // one series: one instrument carries six or seven frames, so a series cap
    // tuned below that let a single symbol swallow the whole run.
    const maxSymbols = Math.min(Math.max(Number(body?.max_symbols) || 6, 1), body?.tail === true ? 40 : 12);
    // TAIL MODE. The scheduled deep walk above deepens history one window per
    // series and only reaches a handful of series an hour, which is why a pair
    // nobody watched kept a day-old edge. Tail mode does the opposite job: it
    // never deepens, it re-reads ONLY the stretch after each series' newest
    // stored bar, so one run can carry every charted pair and every frame the
    // chart offers. A series the broker has no answer for is left untouched.
    const tailOnly = body?.tail === true;
    // No explicit list means "the right frames for this instrument", decided
    // per entry below — the chart's own list for a chart pair, everything for
    // the rest of the universe.
    const timeframes: string[] | null = Array.isArray(body?.timeframes) && body.timeframes.length
      ? body.timeframes.map(String)
      : null;

    // The engine shares this caller's read allowance, so this pass claims its
    // share of the minute before it opens a session or pages the candle store,
    // and stands down while the minute is already spoken for.
    const claim = await claimJobUnits(base44.asServiceRole, Math.max(3, Math.ceil(seriesPerRun / 3)));
    if (!claim.ok) return Response.json(stoodDown('barsBackfill', claim));
    // Every series costs about three units, so the grant both caps this pass
    // and lets a roomy minute run at the size the workflow asked for.
    seriesPerRun = Math.min(seriesPerRun, Math.max(3, claim.granted * 3));

    // Any live session: the desk's approved records first, then the linked
    // trading accounts — probed and re-opened from stored credentials.
    const ensured = await ensureAnySession(base44);
    if (!ensured.ok) return Response.json({ error: ensured.error }, { status: 502 });
    const sessionId = ensured.sessionId;
    // The broker's bars windows and stamps are in broker server time; the
    // calibrated offset (persisted on the quote cache) converts them to true
    // UTC at the pull boundaries below.
    await seedBrokerClockOffset(base44);

    // TAIL MODE has its own runner: it plans every series in the chart scope
    // from the store's own newest bars, then works them longest-stale first —
    // the busiest instruments' M1 and M5 ahead of everything else, every run.
    // The deep walk below is only ever reached without `tail`.
    if (tailOnly) {
      const tail = await runTailRefresh(base44, {
        sessionId,
        maxPages,
        seriesPerRun,
        maxSymbols,
        seedsPerRun: Number(body?.seeds_per_run) || undefined,
        symbols: Array.isArray(body?.symbols) && body.symbols.length ? body.symbols.map(String) : undefined,
        timeframes: timeframes || undefined,
      });
      return Response.json(tail);
    }

    // The queue: the stored broker symbol list, ordered indices first. A call
    // naming symbols or a class runs just that slice; the scheduled run walks
    // the whole universe in priority order.
    const universe = await loadUniverse(base44);
    let entries: UniverseEntry[];
    if (Array.isArray(body?.symbols) && body.symbols.length) {
      entries = body.symbols
        .map((s: string) => resolveSymbol(universe, s) || { internal: s, broker: s, klass: 'other', digits: 2 });
    } else if (body?.klass) {
      entries = universe.entries.filter((e) => e.klass === String(body.klass));
    } else {
      entries = universe.entries;
    }

    // EVERY PAIR THE CHART OFFERS FILLS ITSELF. The queue used to be the
    // broker's symbol list alone — and that list does not carry some of the FX
    // majors the chart opens (EURUSD and EURGBP are answered by the broker but
    // are not enumerated), so those series were only ever pulled by hand from a
    // member's own chart and their newest bar froze the moment nobody watched.
    // Every symbol the candle store already holds is therefore queued too.
    if (!Array.isArray(body?.symbols) && !body?.klass) {
      const stored = new Set<string>();
      try {
        let cursor: string | undefined;
        for (let page = 0; page < 6; page += 1) {
          const res = await base44.asServiceRole.entities.MarketCandle.filter(
            {},
            { limit: 500, cursor, fields: ['symbol'] },
          );
          ((res?.items ?? res ?? []) as any[]).forEach((r) => {
            const s = String(r?.symbol || '').trim();
            if (s) stored.add(s);
          });
          cursor = res?.next_cursor;
          if (!cursor) break;
        }
      } catch {
        // The broker list still drives the run when the store read is refused.
      }
      const queued = new Set(entries.map((e) => e.internal));
      stored.forEach((s) => {
        if (queued.has(s)) return;
        queued.add(s);
        entries.push(resolveSymbol(universe, s) || { internal: s, broker: s, klass: 'fx_pair', digits: 2 });
      });
    }
    const rank = (k: string) => {
      const i = KLASS_PRIORITY.indexOf(k);
      return i === -1 ? KLASS_PRIORITY.length : i;
    };
    entries.sort((a, b) => rank(a.klass) - rank(b.klass) || a.internal.localeCompare(b.internal));

    // THE QUEUE ADVANCES. Every run used to start at the top of this list, so
    // the same first handful of symbols was serviced every half hour and
    // everything behind them — most of the FX pairs the chart offers — never
    // received a single bar, however many runs went by. Each run now takes the
    // next slice of the list, rotating by the run's own time slot, so the whole
    // list is walked in turn and nothing starves:
    //
    //   slot 1: symbols 1-6     slot 2: 7-12     ... then back round.
    //
    // The core board stays at the very front (it must never wait), the chart's
    // own FX pairs come next and rotate among themselves, and the rest of the
    // universe rotates behind them.
    if (!entries.length) return Response.json({ ok: true, note: `No ${body?.klass || ''} instruments in the stored broker symbol list`, report: [] });
    // A currency pair, judged by what it is made of — two currency codes. The
    // broker labels a long tail of single stocks as "forex" (HPEUSD, QQQUSD),
    // and those six-letter tickers used to fill the whole FX slice of the
    // rotation, which is why the real pairs behind them never got a run.
    const CURRENCY_CODES = new Set(['EUR','GBP','USD','JPY','AUD','NZD','CAD','CHF','SEK','NOK','DKK','PLN','HUF','CZK','TRY','ZAR','MXN','SGD','HKD','CNH','ILS','THB','INR','BRL','RUB','IDR','KRW','PHP','MYR','TWD','RON','BGN','ISK','AED','SAR']);
    const isFxPair = (e: UniverseEntry) => {
      const m = /^([A-Z]{3})([A-Z]{3})$/.exec(String(e.internal || '').toUpperCase());
      return !!m && CURRENCY_CODES.has(m[1]) && CURRENCY_CODES.has(m[2]);
    };
    const slot = Math.floor(Date.now() / (30 * 60 * 1000));
    const rotate = (list: UniverseEntry[]): UniverseEntry[] => {
      if (!list.length) return list;
      // Advance ONE entry per run, not a whole run's worth: the step used to be
      // seriesPerRun symbols, so the queue jumped past everything it had not
      // actually reached and those instruments were never serviced at all.
      const at = slot % list.length;
      return [...list.slice(at), ...list.slice(0, at)];
    };
    // THE CHART'S OWN INSTRUMENTS COME FIRST, and the core board comes last:
    // the live feed already keeps the core edge warm and its history is the
    // deepest in the store, while the chart set is exactly what a member can
    // open. This is the queue that was starving XAGUSD, GER40, US30, SPX500 and
    // ETHUSD — their frames sat behind a core symbol that consumed the run.
    const chartQueue = rotate(entries.filter((e) => CHART_SET.includes(e.internal)));
    const fxPairs = rotate(entries.filter((e) => isFxPair(e) && !CHART_SET.includes(e.internal)));
    const rest = rotate(entries.filter((e) => !isFxPair(e) && !CHART_SET.includes(e.internal) && !CORE_BOARD.includes(e.internal)));
    const pinned = entries.filter((e) => CORE_BOARD.includes(e.internal) && !CHART_SET.includes(e.internal));
    entries = [...chartQueue, ...fxPairs, ...rest, ...pinned];

    const nowSec = Math.floor(Date.now() / 1000);
    const started = Date.now();
    const report: any[] = [];
    // Every window the relay answered with nothing (or refused) is named here,
    // with its own edges, so a series that stops filling can be read from the
    // run's report instead of guessed at.
    const failedWindows: any[] = [];
    let budgetHit = false;

    let symbolsDone = 0;
    for (const entry of entries) {
      if (Date.now() - started > BUDGET_MS) { budgetHit = true; break; }
      if (symbolsDone >= maxSymbols || report.length >= seriesPerRun) { budgetHit = true; break; }
      // Every stored record for the symbol is read, cursor-paginated until
      // exhausted — but WITHOUT its bars. A symbol that had collected thousands
      // of chunk rows used to be pulled with every payload in one go, and
      // unpacking all of it killed the run partway through (a killed worker,
      // which reaches the caller as a bare 500). Depth and freshness need only
      // the stamps, so they are read here and the single chunk a walk rewrites
      // is fetched by key, on its own.
      const chunks: any[] = [];
      {
        let pageCursor: string | null = null;
        for (;;) {
          const storedPage = await base44.asServiceRole.entities.MarketCandle.filter(
            { symbol: entry.internal },
            { limit: READ_LIMIT, cursor: pageCursor ?? undefined, fields: ['id', 'key', 'timeframe', 'bar_count', 'last_bar_ms', 'first_time', 'deep_done'] },
          ).catch(() => null);
          chunks.push(...((storedPage?.items ?? storedPage ?? []) as any[]));
          pageCursor = storedPage?.next_cursor ?? null;
          if (!pageCursor) break;
        }
      }

      // PER-PAIR NARROWING. A pair the chart can open is pulled on the frames
      // the chart offers, and nothing else; every other instrument keeps the
      // full list. An explicit call still overrides both.
      const chartPair = isFxPair(entry) || CORE_BOARD.includes(entry.internal);
      const entryTfs = timeframes ?? (chartPair ? CHART_TFS : FULL_TFS);
      for (const timeframe of entryTfs) {
        if (Date.now() - started > BUDGET_MS) { budgetHit = true; break; }
        if (report.length >= seriesPerRun) { budgetHit = true; break; }
        const step = TF_SECONDS[timeframe] || 300;
        const mine = chunks.filter((r: any) => r.timeframe === timeframe && String(r.key || '').includes('#'));
        // Depth and freshness come from the chunks' own stamps: the summed bar
        // count, the oldest first bar and the newest last bar are exactly what
        // unpacking every stored bar computed, without unpacking a single one.
        const barCount = mine.reduce((n: number, r: any) => n + (Number(r.bar_count) || 0), 0);
        const oldestStored = mine.reduce((m: number, r: any) => {
          const t = Date.parse(String(r.first_time || '')) || 0;
          return t && (!m || t < m) ? t : m;
        }, 0);
        const lastStored = mine.reduce((m: number, r: any) => Math.max(m, Number(r.last_bar_ms) || 0), 0);
        const deepDone = mine.some((r: any) => r.deep_done === true);
        const seriesStart = Date.now();
        const row = (status: string, extra: Record<string, any> = {}) =>
          report.push({
            symbol: entry.internal, broker: entry.broker, timeframe, klass: entry.klass,
            status, bar_count: barCount,
            first_bar: oldestStored ? new Date(oldestStored).toISOString() : null,
            last_bar: lastStored ? new Date(lastStored).toISOString() : null,
            gaps: 0, error: null,
            ...extra,
          });

        const metaInfo = {
          source: 'fxrelayer',
          sourceLabel: `FXRelayer · ${entry.broker}`,
          failedOverFrom: null as string | null,
          assetType: null as string | null,
        };

        // A STALE EDGE COMES FIRST. Deepening walks BACKWARDS from the oldest
        // stored bar, so a series that stopped updating last week used to keep
        // extending into the past while its newest bars — the ones the chart
        // actually draws — stayed a week old. Whenever the newest stored bar is
        // behind, the recent window is refreshed before any deepening, and the
        // deep walk resumes once the edge is current again.
        // The newest bar the market should have produced by now: the current
        // bucket, walked back over any closed hours. A series is behind when
        // its newest stored bar sits before that point — which is how a daily
        // series that stopped a day short, or an M1 series that froze overnight,
        // is caught. Intraday frames get one bar of slack so the live feed, not
        // the backfill, owns the forming candle.
        // The grid is taken from the series' own newest bar, not from the epoch:
        // daily bars open at 21:00 and weekly ones on the broker's own week
        // boundary, so an epoch-aligned bucket would call a current W1 series
        // stale forever and re-read it on every run.
        const stepMs = step * 1000;
        const expectedMs = (() => {
          const phase = lastStored ? ((lastStored % stepMs) + stepMs) % stepMs : 0;
          let t = Math.floor((nowSec * 1000 - phase) / stepMs) * stepMs + phase;
          for (let i = 0; i < 400 && t > 0 && isMarketClosedAt(entry.internal, t, entry.klass); i++) t -= stepMs;
          return Math.max(0, t);
        })();
        const slackMs = stepMs;
        const edgeStale = !lastStored || lastStored < expectedMs - slackMs;

        // DEEP HISTORY — one window per run, walked backwards from the oldest
        // stored bar. The window is exactly what one paged call can finish, so
        // a run never stops mid-window and the next run continues cleanly from
        // the new oldest bar. A window the broker answers with nothing means
        // its history ends there: the series is marked deep-done.
        if (!deepDone && !edgeStale) {
          // FILL THE SERIES IN FULL, not one window per run. A single window
          // per run left every series a few hundred bars short for hours,
          // because the queue only came back round to it after the whole list
          // had been walked. The walk now keeps reaching back until the series
          // holds its target (500 bars, 250 on a daily frame), the broker has
          // nothing older, or the run's budget is spent — whichever comes first.
          const targetBars = timeframe === 'D1' ? 250 : 500;
          const collected = new Map<number, Candle>();
          let toSec = barCount ? Math.floor(oldestStored / 1000) - 1 : nowSec;
          let windows = 0;
          let exhausted = false;
          let lastPartial = false;
          let failure: string | null = null;
          const gridOk = (t: number) =>
            step <= 86400 && !isBarOnGrid(t, step * 1000) && !(isUtcSessionSymbol(entry.internal) && t % (step * 1000) === 0);
          while (
            collected.size + barCount < targetBars &&
            windows < 4 &&
            Date.now() - started < BUDGET_MS
          ) {
            const fromSec = Math.max(0, toSec - Math.min(SPAN_CAP_SECONDS, maxPages * 500 * step));
            let res: any;
            try {
              res = await backfillSeries(sessionId, entry.broker, {
                timeframe,
                from: trueSecToBrokerSec(fromSec),
                to: trueSecToBrokerSec(toSec),
                true_from: fromSec,
                true_to: toSec,
                max_pages: maxPages + 2,
              });
            } catch (e: any) {
              failure = String(e?.message || e).slice(0, 200);
              failedWindows.push({
                instrument: entry.internal, timeframe,
                from: new Date(fromSec * 1000).toISOString(), to: new Date(toSec * 1000).toISOString(),
                relay_answer: 'error', error: failure,
              });
              break;
            }
            windows += 1;
            lastPartial = res.partial === true;
            if (!res.bars.length) { exhausted = true; break; }
            let oldestFetched = Number.MAX_SAFE_INTEGER;
            for (const b of res.bars as number[][]) {
              const t = brokerSecToTrueMs(b[0]);
              if (t < fromSec * 1000 || t > toSec * 1000) continue;
              if (gridOk(t)) continue;
              collected.set(t, { t, o: b[1], h: b[2], l: b[3], c: b[4], v: Number(b[5]) >= 0 ? Number(b[5]) : null });
              oldestFetched = Math.min(oldestFetched, Math.floor(t / 1000));
            }
            if (!Number.isFinite(oldestFetched) || oldestFetched <= 0) { exhausted = true; break; }
            toSec = oldestFetched - 1;
          }
          if (failure) { row('error', { error: failure }); continue; }
          const fetched = [...collected.values()].sort((a, b) => a.t - b.t);
          if (!fetched.length) {
            if (mine.length) {
              const oldestChunk = mine.slice().sort((a: any, b: any) => (a.key < b.key ? -1 : 1))[0];
              await base44.asServiceRole.entities.MarketCandle.update(oldestChunk.id, { deep_done: true }).catch(() => null);
            }
            row(barCount ? 'deep_complete' : 'no_data', {
              note: barCount ? 'FXRelayer has nothing older for this series' : 'FXRelayer returned no bars at all',
            });
            continue;
          }
          const anchor = await readAnchor(base44, mine);
          const { records, deleteKeys } = appendRecords(entry.internal, timeframe, fetched, anchor, metaInfo);
          if (records.length) {
            await writeSeriesChunks(base44, records);
            if (deleteKeys.length) {
              await base44.asServiceRole.entities.MarketCandle.deleteMany({ key: { $in: deleteKeys } }).catch(() => null);
            }
          }
          // The broker holds nothing older, and the target is still not met:
          // the series has all there is, so the walk stops asking.
          if (exhausted && barCount + fetched.length < targetBars) {
            const oldestChunk = mine.slice().sort((a: any, b: any) => (a.key < b.key ? -1 : 1))[0];
            if (oldestChunk) await base44.asServiceRole.entities.MarketCandle.update(oldestChunk.id, { deep_done: true }).catch(() => null);
          }
          row('deepened', {
            added: fetched.length,
            windows,
            // The walker says honestly whether the last window was covered in
            // full; a short read is never reported as a whole one.
            partial: lastPartial === true,
            target: targetBars,
            exhausted,
            bar_count: barCount + fetched.length,
            first_bar: new Date(fetched[0].t).toISOString(),
            last_bar: new Date(Math.max(lastStored, fetched[fetched.length - 1].t)).toISOString(),
            fetch_ms: Date.now() - seriesStart,
          });
          continue;
        }

        // DEEP-DONE — only the recent edge is maintained. A fresh series is
        // skipped so the run walks on to the instruments still missing.
        // A series is current only when its newest bar is at most a few of its
        // own bars behind. The flat 24-hour allowance used to call an M1 series
        // that had stopped at yesterday evening "fresh", so its edge was never
        // re-read and the chart kept drawing an eighteen-hour-old last candle.
        const fresh = !edgeStale;
        if (fresh) { row('skipped_fresh'); continue; }

        // A stale deep-done series re-reads its newest window. (Tail refreshes
        // are handled by shared/market/tailRefresh.ts, which never reaches
        // this deep walk.)
        const tfFrom = nowSec - Math.min(SPAN_CAP_SECONDS, maxPages * 1000 * step);
        try {
          const res = await backfillSeries(sessionId, entry.broker, {
            timeframe,
            from: trueSecToBrokerSec(tfFrom),
            to: trueSecToBrokerSec(nowSec),
            true_from: tfFrom,
            true_to: nowSec,
            max_pages: maxPages + 4,
          });
          if (!res.bars.length) {
            failedWindows.push({
              instrument: entry.internal, timeframe,
              from: new Date(tfFrom * 1000).toISOString(), to: new Date(nowSec * 1000).toISOString(),
              relay_answer: 'empty', error: null,
            });
            row('no_data');
            continue;
          }
          const stepMs = step * 1000;
          const fromMs = tfFrom * 1000;
          const toMs = nowSec * 1000;
          const fetchedAll: Candle[] = res.bars.map((b: number[]) => ({
            t: brokerSecToTrueMs(b[0]), o: b[1], h: b[2], l: b[3], c: b[4], v: Number(b[5]) >= 0 ? Number(b[5]) : null,
          }));
          const gridOk = (t: number) =>
            stepMs <= 86400000 && !isBarOnGrid(t, stepMs) && !(isUtcSessionSymbol(entry.internal) && t % stepMs === 0);
          const fetched: Candle[] = fetchedAll.filter((c) => {
            if (c.t < fromMs || c.t > toMs) return false;
            if (gridOk(c.t)) return false;
            return true;
          });
          if (fetched.length !== fetchedAll.length) {
            console.log(`[barsBackfill] ${entry.internal} ${timeframe}: dropped ${fetchedAll.length - fetched.length} recent-window bar(s) — off-grid or outside the requested window`);
          }
          // Only the bars past the stored edge are written — each block anchored
          // at its own first new bar. Rewriting the whole merged window is what
          // multiplied the chunks in storage: its first bar moves every run, so
          // every sweep minted new keys for days the store already held.
          const { records } = appendNewer(entry.internal, timeframe, fetched, lastStored, metaInfo);
          if (records.length) await writeSeriesChunks(base44, records);
          const added = records.reduce((n, r) => n + (Number(r.bar_count) || 0), 0);
          row('stored', {
            bar_count: barCount + added,
            first_bar: new Date(oldestStored || fetched[0].t).toISOString(),
            last_bar: new Date(Math.max(lastStored, fetched[fetched.length - 1].t)).toISOString(),
            added,
            // A short recent read says so rather than looking like a full one.
            partial: res.partial === true,
            fetch_ms: Date.now() - seriesStart,
          });
        } catch (e: any) {
          const reason = String(e?.message || e).slice(0, 200);
          failedWindows.push({
            instrument: entry.internal, timeframe,
            from: new Date(tfFrom * 1000).toISOString(), to: new Date(nowSec * 1000).toISOString(),
            relay_answer: 'error', error: reason,
          });
          row('error', { error: reason });
        }
      }
      symbolsDone += 1;
    }

    // The windows the relay answered with nothing, named: instrument,
    // timeframe, both edges and the answer itself. Logged as well as returned,
    // because the scheduled run's response body is discarded — the log is where
    // the owner can actually read a window that stopped filling.
    if (failedWindows.length) {
      console.log(
        `[barsBackfill] ${failedWindows.length} window(s) unfilled: ` +
          failedWindows
            .slice(0, 8)
            .map((w: any) => `${w.instrument} ${w.timeframe} ${String(w.from).slice(5, 16)}→${String(w.to).slice(5, 16)} ${w.relay_answer}${w.error ? ` (${w.error})` : ""}`)
            .join(" | "),
      );
    }
    return Response.json({
      ok: true,
      universe_size: universe.entries.length,
      queued: entries.length,
      processed: report.length,
      budget_hit: budgetHit,
      elapsed_ms: Date.now() - started,
      // The windows the relay answered with nothing, named: instrument,
      // timeframe, both edges and the answer itself.
      failed_windows: failedWindows.slice(0, 40),
      report,
    });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}