// FXRelayer bars client — GET /sessions/{id}/bars/{symbol}.
//
// Spec: query parameters timeframe (M1..MN1), from/to (integer broker-clock
// seconds), limit (1..1000), cursor, as_of. A request spans at most 366 days.
// Paging follows next_cursor with identical query fields until it is null.
// Each row: open_time, end_time, open, high, low, close, tick_volume,
// real_volume, spread, complete, incomplete_reason. The page carries
// next_cursor plus metadata (coverage_complete, missing_intervals, source,
// price_basis, completion_observed_until). The array key holding the rows is
// NOT specified, so extraction is defensive — the first live response is
// logged and the parser locks to it afterwards.

import { fxSessionFetch } from './fxFetch.ts';
import { setBrokerClockOffsetFromPage, trueSecToBrokerSec, getBrokerClockOffset, calibrateFromBars } from './clock.ts';
import { relayTimeframe, tfStepSeconds, alignWindow, splitWindow } from './windows.ts';

export const MAX_PAGE_LIMIT = 1000;
export const MAX_SPAN_SECONDS = 366 * 24 * 3600;

let shapeLogged = false;

function looksLikeBars(v: any): boolean {
  if (!Array.isArray(v) || v.length === 0) return false;
  const first = v[0];
  if (!first || typeof first !== 'object') return false;
  return ('open' in first && 'close' in first) || 'open_time' in first;
}

// Finds the candle array in the page's data object without hardcoding a key.
export function extractRows(data: any): any[] {
  if (looksLikeBars(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of ['bars', 'candles', 'rows', 'items', 'history', 'series', 'data']) {
    if (looksLikeBars(data[key])) return logShape(key, data);
  }
  for (const [key, value] of Object.entries(data)) {
    if (looksLikeBars(value)) return logShape(key, data);
  }
  return [];
}

function logShape(key: string, data: any): any[] {
  if (!shapeLogged) {
    shapeLogged = true;
    try {
      console.log(
        `[fxbars] shape lock: data keys=${Object.keys(data).join(',')} rows_key=${key} sample=${JSON.stringify((data as any)[key][0]).slice(0, 300)}`,
      );
    } catch {}
  }
  return (data as any)[key] as any[];
}

// One candle row → the stored bar format [time, open, high, low, close, volume].
export function normalizeRow(row: any): number[] {
  const time = Number(row?.open_time ?? row?.time ?? 0);
  return [
    time,
    Number(row?.open ?? 0),
    Number(row?.high ?? 0),
    Number(row?.low ?? 0),
    Number(row?.close ?? 0),
    Number(row?.tick_volume ?? row?.real_volume ?? row?.volume ?? 0),
  ];
}

export function pageMetadata(data: any): Record<string, any> {
  if (!data || typeof data !== 'object') return {};
  const meta: Record<string, any> = {};
  for (const key of ['coverage_complete', 'missing_intervals', 'source', 'price_basis', 'completion_observed_until']) {
    if (key in data) meta[key] = data[key];
  }
  return meta;
}

export interface BarsRequest {
  timeframe: string;
  from: number;
  to: number;
  // The same window in TRUE UTC seconds. When given, the walk converts it to
  // the broker's clock itself — so if a page shows the assumed clock was an
  // hour out (a daylight-saving switch), the boundaries can be rebuilt and the
  // walk retried once here, instead of the caller receiving an empty page for
  // a window that had not happened yet.
  true_from?: number;
  true_to?: number;
  limit?: number;
  as_of?: number;
  max_pages?: number;
  // Interactive pulls — a member's own scroll-back — jump the session's
  // request queue ahead of the board's background feed traffic.
  priority?: boolean;
  // Wall-clock deadline (Date.now() ms) for the whole walk: once it passes,
  // the walk stops and returns the bars gathered so far.
  deadline?: number;
  // Per-page fetch timeout. Background callers pass a tighter clock than the
  // interactive default so one stuck page can never hold a run hostage.
  page_timeout_ms?: number;
}

// Fetches every page of one symbol+timeframe window, following next_cursor
// with identical query fields until it is null (or the page cap is reached).
// A cursor-expired (or cursor'd invalid-request) error drops the dead cursor
// and restarts the window from page one — at most once. A second failure
// throws: the caller's per-series backoff skips the series until the next
// run, and a dead cursor is never itself retried.
export async function backfillSeries(sessionId: string, brokerSymbol: string, req: BarsRequest) {
  // THE CODE FXRELAYER ACCEPTS, or the request never leaves the app. An
  // unsupported timeframe throws here, before any HTTP call.
  const timeframe = relayTimeframe(req.timeframe);
  const limit = Math.min(Math.max(req.limit ?? MAX_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
  const maxPages = Math.max(req.max_pages ?? 10, 1);
  const timeoutMs = req.page_timeout_ms ?? 30000;
  let bars: number[][] = [];
  let rawRows: any[] = [];
  let meta: Record<string, any> = {};
  let lastPayload: any = null;
  let restarts = 0;
  let clockRestarts = 0;
  let cursorRemaining: string | null = null;
  let finalPages = 0;
  let pagesUsed = 0;
  let chunksTotal = 0;
  let chunksDone = 0;
  // A walk that stopped before its whole window was asked for says so, so a
  // caller can show a partial answer as partial and never as complete.
  let partial = false;
  let windowsSent: Array<{ from: number; to: number }> = [];
  // The window the caller asked for, aligned, in broker seconds.
  let windowSent: { from: number; to: number } | null = null;

  // The window in the seconds the relay reads: converted onto the broker's
  // clock at the moment it is sent, then aligned to the timeframe's own
  // boundary — from rounded down, to rounded up, never past a closed boundary.
  //
  // "Now" is read on that same clock: the relay counts in broker seconds, so a
  // broker three hours ahead is already three hours into its day, and clamping
  // against plain UTC would throw those hours away.
  const windowFor = () => {
    const offsetSec = Math.round((getBrokerClockOffset() || 0) / 1000);
    const nowBroker = Math.floor(Date.now() / 1000) + offsetSec;
    const from = req.true_from != null ? trueSecToBrokerSec(req.true_from) : Math.floor(req.from);
    const to = req.true_to != null ? trueSecToBrokerSec(req.true_to) : Math.floor(req.to);
    return alignWindow(timeframe, from, to, nowBroker);
  };

  for (;;) {
    bars = [];
    rawRows = [];
    meta = {};
    pagesUsed = 0;
    chunksDone = 0;
    partial = false;
    cursorRemaining = null;
    windowsSent = [];
    let restarted = false;

    const full = windowFor();
    windowSent = full;
    // NEWEST CHUNK FIRST: a page budget that runs out keeps the bars nearest
    // the live edge, which are the ones a chart draws.
    const chunks = splitWindow(timeframe, full.from, full.to).reverse();
    chunksTotal = chunks.length;

    for (const chunk of chunks) {
      if (restarted) break;
      // The caller's wall-clock deadline and page cap outrank the window.
      if (pagesUsed >= maxPages || (req.deadline && Date.now() > req.deadline)) {
        partial = true;
        break;
      }
      windowsSent.push(chunk);
      let cursor: string | undefined;
      // A CHUNK THAT FAILS IS RETRIED ON ITS OWN. The range is never restarted:
      // every chunk already gathered stays gathered.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          cursor = undefined;
          for (;;) {
            if (pagesUsed >= maxPages || (req.deadline && Date.now() > req.deadline)) {
              partial = true;
              break;
            }
            const q = new URLSearchParams({
              timeframe,
              from: String(chunk.from),
              to: String(chunk.to),
              limit: String(limit),
            });
            if (cursor) q.set('cursor', cursor);
            if (req.as_of != null) q.set('as_of', String(Math.floor(req.as_of)));

            const payload = await fxSessionFetch(
              sessionId,
              `bars/${encodeURIComponent(brokerSymbol)}?${q.toString()}`,
              { retries: 1, timeoutMs, priority: req.priority === true, deadlineMs: req.deadline },
            );
            pagesUsed += 1;
            finalPages = pagesUsed;
            lastPayload = payload;
            if (payload && payload.ok === false) {
              const code = String(payload?.error?.code ?? payload?.error_code ?? 'unknown');
              // A cursor that expired mid-walk — or one the bridge now calls an
              // invalid request — restarts the plan from page one, once.
              if (cursor && /cursor|invalid/i.test(code) && restarts < 1) {
                restarts += 1;
                restarted = true;
                break;
              }
              throw new Error(`FXRelayer bars request failed (code ${code.slice(0, 60)})`);
            }

            // THE BROKER'S OWN CLOCK, read off the page it just sent. If it
            // differs from the hour the window was built with, every edge of
            // that window was that far out — and a narrow tail then sits wholly
            // in the future, which the broker answers with an empty page and no
            // error at all. The plan is rebuilt from the true window, once.
            const clockBefore = getBrokerClockOffset();
            const clockMeasured = setBrokerClockOffsetFromPage(payload);
            if (
              clockMeasured != null && clockMeasured !== clockBefore && pagesUsed === 1 &&
              req.true_from != null && req.true_to != null && clockRestarts < 1
            ) {
              clockRestarts += 1;
              restarted = true;
              break;
            }

            const data = payload?.data ?? payload ?? {};
            const rows = extractRows(data);
            if (!rows.length) {
              cursor = undefined;
              break;
            }
            meta = { ...meta, ...pageMetadata(data), ...pageMetadata(payload) };
            for (const row of rows) {
              rawRows.push(row);
              bars.push(normalizeRow(row));
            }
            cursor = data?.next_cursor ?? payload?.next_cursor ?? null;
            if (!cursor) break;
          }
          break; // this chunk is done, or the whole plan is restarting
        } catch (error: any) {
          const code = String(error?.code ?? '');
          // A dead cursor is never retried as a plain failure: the plan is
          // rebuilt from page one, once.
          if (cursor && /cursor|invalid/i.test(code) && restarts < 1) {
            restarts += 1;
            restarted = true;
            break;
          }
          // The chunk's own retry: this window is asked again, alone.
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          throw error;
        }
      }
      if (restarted) break;
      chunksDone += 1;
    }
    if (partial) cursorRemaining = 'more';
    if (!restarted) break;
  }

  // Sort ascending and dedupe by open_time, newest write winning.
  const byTime = new Map<number, number[]>();
  for (const bar of bars) byTime.set(bar[0], bar);
  const merged = [...byTime.values()].sort((a, b) => a[0] - b[0]);

  // THE CLOCK, SETTLED BY THE BARS THEMSELVES.
  //
  // Before any caller converts a stamp, the broker's own newest bar checks the
  // offset: on a trading series it must sit within a step or two of the broker's
  // now, so a whole-hour error is caught and corrected here instead of being
  // written into the store. One choke point, every caller.
  const stepSec = tfStepSeconds(timeframe);
  let served = merged;
  // A page that repeats a whole hour-long block verbatim is a re-stamped page,
  // not new data: the later copy is refused. Twenty bars is far beyond the
  // chance of a quiet market printing the same OHLCV twice in a row.
  if (stepSec && merged.length > 40) {
    const shift = Math.round(3600 / stepSec);
    if (shift > 0 && merged.length > shift + 20) {
      let run = 0;
      for (let i = merged.length - 1; i >= shift; i -= 1) {
        const a = merged[i];
        const b = merged[i - shift];
        if (a[1] !== b[1] || a[2] !== b[2] || a[3] !== b[3] || a[4] !== b[4] || a[5] !== b[5]) break;
        run += 1;
      }
      if (run >= 20) {
        served = merged.slice(0, merged.length - run);
        console.log(`[fxbars] refused ${run} bars repeating the block an hour earlier for ${brokerSymbol}:${req.timeframe}`);
      }
    }
  }
  if (stepSec && served.length) calibrateFromBars(served[served.length - 1][0], stepSec);

  return {
    bars: served,
    // An empty answer, said plainly. Never mistaken for a successful read of an
    // empty series: the callers decide that against the market's own hours.
    empty: merged.length === 0,
    // The code that was actually sent, and the aligned window it was sent for.
    timeframe,
    window: windowSent,
    // Every window asked for, in send order (newest chunk first).
    windows_sent: windowsSent,
    chunks_total: chunksTotal,
    chunks_done: chunksDone,
    // True when the window was not covered in full: a page budget or deadline
    // ran out, so what came back is a partial answer and must be shown as one.
    partial,
    clock_offset_ms: getBrokerClockOffset(),
    clock_restarts: clockRestarts,
    pages: finalPages,
    restarts,
    cursor_remaining: cursorRemaining,
    cursor_exhausted: !cursorRemaining,
    rows_seen: rawRows.length,
    meta,
    raw_row: rawRows[0] ?? null,
    data_keys: lastPayload?.data && typeof lastPayload.data === 'object' ? Object.keys(lastPayload.data) : null,
  };
}

// Splits a window into requests of at most 366 days each (the API's cap).
export function chunkWindow(fromSec: number, toSec: number): Array<[number, number]> {
  const chunks: Array<[number, number]> = [];
  let start = fromSec;
  while (start < toSec) {
    const end = Math.min(start + MAX_SPAN_SECONDS, toSec);
    chunks.push([start, end]);
    start = end;
  }
  return chunks;
}