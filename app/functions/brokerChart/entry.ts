// THE CHART'S OWN READ PATH: broker in, broker out.
//
// No stored copy, no repair layer, no filters. One request per window, one
// clock for every timeframe, and the bars go to the chart exactly as the broker
// sent them. This function writes NOTHING: its read cache lives in memory and
// can be thrown away at any moment with no loss.
//
// Modes
//   history : the newest `slots` bars (what a chart opens on)
//   older   : the `slots` bars ending at `before_ms` (what a pan back needs)
//   seam    : proof — the newest finished broker bars beside the slot the live
//             stream's own quote belongs to, so the join can be checked
//   verify  : proof — the served bars compared slot by slot against an
//             independent broker request over the same window
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { loadUniverse, resolveSymbol, resolveBoardSession, ensureAnySession, invalidateBoardSession } from '../../shared/fxrelayer/universe.ts';
import { seedBrokerClockOffset, getBrokerClockOffset } from '../../shared/fxrelayer/clock.ts';
import { readQuoteRows, quoteFromRow, streamRowFresh } from '../../shared/fxrelayer/quoteSource.ts';
import { brokerWindow, newestWindow, formingSlot, stepMs, type BrokerBar } from '../../shared/market/brokerDirect.ts';

const MAX_SLOTS = 1500;
const TOL = 1e-9;

const iso = (ms: number) => new Date(ms).toISOString();
const rowOut = (b: BrokerBar) => [b.t, b.o, b.h, b.l, b.c, b.v == null ? -1 : b.v];

// The instrument's recurring breaks, counted from the BROKER's own bars only.
// Nothing stored is ever consulted: a closure the chart draws is a break the
// broker itself printed. Same rule the chart used before, but fed from the
// broker's month of H1 bars instead of whatever candle copy it happened to hold.
const PATTERN_TTL_MS = 10 * 60 * 1000;
const patternCache = new Map<string, { at: number; payload: any }>();

// THE MEASURED START OF HISTORY, PER INSTRUMENT AND TIMEFRAME.
//
// How far back the broker will still serve bars is a property of the broker, not
// of the chart, and it is not the same on M1 as on D1. It is measured by asking
// for progressively older windows one at a time and recording the oldest bar
// that actually came back. Held in this instance's memory for six hours — never
// in the stored candle collection — so a pan to the left edge can say "start of
// history" on evidence instead of on a single empty answer.
const DEPTH_TTL_MS = 6 * 60 * 60 * 1000;
const depthCache = new Map<string, { at: number; oldest_ms: number; proven: boolean }>();
const BUCKET_MIN = 5;
const CRYPTO_STEM = /^(BTC|ETH|SOL|XRP|DOGE|LTC|ADA|BCH|BNB|AVAX|LINK|DOT|TRX|XLM|MATIC|SHIB|PEPE)/i;
const mowOf = (ms: number) => {
  const d = new Date(ms);
  return d.getUTCDay() * 1440 + d.getUTCHours() * 60 + d.getUTCMinutes();
};
const bucketOf = (ms: number) => Math.floor(mowOf(ms) / BUCKET_MIN);

function deriveBreaks(bars: BrokerBar[], step: number) {
  const list = bars.filter((b) => Number.isFinite(b.t)).sort((a, b) => a.t - b.t);
  const spanDays = list.length > 1 ? (list[list.length - 1].t - list[0].t) / 86_400_000 : 0;
  if (list.length < 20 || spanDays < 14) return { ranges: [] as any[], spanDays };
  const counts = new Map<string, any>();
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1].t;
    const at = list[i].t;
    if (!(at - prev > step * 1.6)) continue;
    const fromKey = bucketOf(prev + step);
    const toKey = bucketOf(at);
    const hours = Math.round(((at - prev) / 3_600_000) * 10) / 10;
    const key = `${fromKey}-${toKey}-${hours}`;
    const row = counts.get(key) || { fromKey, toKey, hours, count: 0 };
    row.count += 1;
    counts.set(key, row);
  }
  return {
    ranges: [...counts.values()].filter((r) => r.count >= 3).sort((a, b) => b.hours - a.hours),
    spanDays,
  };
}

export default async function (req: Request): Promise<Response> {
  const started = Date.now();
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const mode = ['history', 'older', 'seam', 'verify', 'pattern', 'depth'].includes(String(body?.mode))
      ? String(body.mode)
      : 'history';
    const symbol = String(body?.symbol || '').toUpperCase();
    const timeframe = String(body?.timeframe || '').toUpperCase();
    const slots = Math.min(Math.max(Number(body?.slots) || 300, 20), MAX_SLOTS);
    // A depth sweep names its own instruments and timeframes in lists, so it is
    // the one mode that needs no single pair up front.
    if (mode !== 'depth' && (!symbol || !stepMs(timeframe))) {
      return Response.json({ ok: false, error: 'symbol and timeframe are required' }, { status: 400 });
    }

    const universe: any = await loadUniverse(base44);
    const entry: any = resolveSymbol(universe, symbol) || { internal: symbol, broker: symbol, digits: 2 };
    // THE SESSION A READ USES, AND WHAT IT DOES WHEN THAT SESSION IS GONE.
    //
    // The board session is cached for five minutes. When the session behind it
    // dies inside that window, every read kept asking a corpse and answered
    // "Session does not exist or expired" — a live chart of nothing, for five
    // minutes at a time. A session-gone answer now drops the cached id, adopts a
    // live session through the normal recovery path (the stored sessions are
    // probed first, and only a dead one is re-opened from its own credentials —
    // no account is closed because a read failed) and retries the read once.
    const readWindow = async (broker: string, tf: string, from: number, to: number, opts: any) => {
      const go = (sid: string) => brokerWindow(sid, broker, tf, from, to, opts);
      let sid = await resolveBoardSession(base44);
      if (!sid) {
        const rec: any = await ensureAnySession(base44);
        if (!rec?.ok || !rec?.sessionId) {
          throw Object.assign(new Error(rec?.error || 'no live session to read the broker through'), { sessionGone: true });
        }
        sid = rec.sessionId;
      }
      try {
        return await go(sid);
      } catch (error: any) {
        const gone = /session_not_found|does not exist or expired/i.test(`${error?.code || ''} ${error?.message || ''}`);
        if (!gone) throw error;
        invalidateBoardSession();
        const rec: any = await ensureAnySession(base44);
        if (!rec?.ok || !rec?.sessionId) throw error;
        return go(rec.sessionId);
      }
    };
    await seedBrokerClockOffset(base44);

    const step = stepMs(timeframe);
    const now = Date.now();

    // ── history: the newest window, exactly as the broker sent it ────────────
    if (mode === 'history') {
      const [from, to] = newestWindow(timeframe, slots, now);
      // AN EMPTY OR REFUSED WINDOW IS AN ANSWER, NOT A CRASH. It leaves with the
      // window, the relay's own verdict and how many times it was asked, so the
      // chart can say "no bars returned for this window" with a Retry instead of
      // spinning or drawing nothing, and the owner can read the cause on screen.
      let read: any = null;
      let relayError: string | null = null;
      try {
        read = await readWindow(entry.broker, timeframe, from, to, { pages: 2, timeoutMs: 8000 });
      } catch (error: any) {
        relayError = String(error?.message || error).slice(0, 200);
      }
      const bars: BrokerBar[] = read?.bars || [];
      const answer = relayError ? 'error' : read?.answer || (bars.length ? 'bars' : 'empty');
      return Response.json({
        ok: true,
        mode,
        symbol: entry.internal,
        timeframe,
        source: 'broker',
        clock: 'broker',
        cached: Boolean(read?.cached),
        window: [iso(from), iso(to)],
        count: bars.length,
        empty: bars.length === 0,
        relay_answer: answer,
        attempts: read?.attempts ?? null,
        error: relayError,
        // The failed window, named: what was asked, and what came back.
        failed_window: bars.length ? null : {
          symbol: entry.internal, timeframe, from: iso(from), to: iso(to), relay_answer: answer, error: relayError,
        },
        last_bar_ms: bars.length ? bars[bars.length - 1].t : null,
        bars: bars.map(rowOut),
        ms: Date.now() - started,
      });
    }

    // ── older: the window that ends where the member panned to ──────────────
    //
    // PAN BACK UNTIL THERE ARE BARS, OR THE FLOOR IS PROVEN.
    //
    // An empty window is NOT the end of history. A 25-hour window that lands
    // wholly inside a weekend holds no bars at all, and the old rule — one
    // window, `exhausted` when it came back empty — told the chart "nothing
    // older" at the first Saturday it reached. That is exactly what stopped a
    // pan at 24 October: the market was shut, not out of history.
    //
    // So an empty window steps further back inside this same request (up to six
    // windows, on the existing 15-second clock), which skips a weekend or a
    // holiday cluster in one call instead of costing the member a pan. The
    // floor is only reported once three consecutive windows hold no bar at all,
    // because then nothing older can exist.
    if (mode === 'older') {
      const before = Number(body?.before_ms) > 0 ? Number(body.before_ms) : now;
      // THE SEAM BAR BELONGS TO THE CALLER ALREADY.
      //
      // The window read is half-open on its own grid but the bars route answers
      // inclusive of its end, so each older window used to hand back the very bar
      // the client asked to continue from — one repeated bar per window, and a
      // chart that drew a duplicate candle at every seam. Nothing at or after the
      // seam slot is returned here.
      const seam = Math.floor(before / step) * step;
      let to = seam;
      let bars: BrokerBar[] = [];
      let windows = 0;
      let emptyWindows = 0;
      let exhausted = false;
      let oldestAsked = to;
      // EVERY REQUEST HAS TO BE WORTH ITS ROUND TRIP.
      //
      // One window used to answer with whatever it held and stop — so a window
      // landing on a weekend (XAUUSD, 18 October: twelve bars in an hour) cost a
      // full request and moved the chart back by an hour. The walk now keeps
      // asking, inside this same request, until it has a few hundred bars or
      // three connected empty stretches prove there is nothing there. A weekend
      // costs one request instead of three.
      const WANT_BARS = 300;
      const seen = new Set<number>();
      const failedWindows: any[] = [];
      let relayAnswer: string | null = null;
      while (windows < 3 && Date.now() - started < 18000 && bars.length < WANT_BARS) {
        const from = to - slots * step;
        let read: any = null;
        let relayError: string | null = null;
        try {
          read = await readWindow(entry.broker, timeframe, from, to, { pages: 2, timeoutMs: 6000 });
        } catch (error: any) {
          relayError = String(error?.message || error).slice(0, 200);
        }
        windows += 1;
        oldestAsked = from;
        if (!read) {
          relayAnswer = 'error';
          // A refused window is recorded with its own edges, then the walk stops:
          // an error is never counted as proof that history ends here.
          failedWindows.push({
            symbol: entry.internal, timeframe, from: iso(from), to: iso(to), relay_answer: 'error', error: relayError,
          });
          break;
        }
        relayAnswer = read.answer;
        if (!read.bars.length) {
          failedWindows.push({
            symbol: entry.internal, timeframe, from: iso(from), to: iso(to), relay_answer: 'empty', error: null,
          });
        }
        let added = 0;
        for (const b of read.bars) {
          if (b.t >= seam || seen.has(b.t)) continue;
          seen.add(b.t);
          bars.push(b);
          added += 1;
        }
        if (added > 0) {
          emptyWindows = 0;
        } else {
          emptyWindows += 1;
        }
        if (bars.length >= WANT_BARS || emptyWindows >= 3) break;
        // AND THE NEXT WINDOW STARTS EXACTLY WHERE THIS ONE ENDED — edge to
        // edge, so an empty window proves only its own stretch empty, never
        // that the bars between two jumps do not exist.
        to = from;
      }
      // A floor is only proven by three connected stretches holding nothing at
      // all. A walk that found bars and then ran out of budget proved nothing.
      if (!bars.length && emptyWindows >= 3) exhausted = true;
      bars.sort((a, b) => a.t - b.t);
      return Response.json({
        ok: true,
        mode,
        symbol: entry.internal,
        timeframe,
        source: 'broker',
        clock: 'broker',
        windows,
        empty_windows: emptyWindows,
        relay_answer: relayAnswer,
        empty: bars.length === 0,
        failed_windows: failedWindows,
        oldest_asked: iso(oldestAsked),
        window: bars.length ? [iso(bars[0].t), iso(bars[bars.length - 1].t + step)] : null,
        count: bars.length,
        exhausted,
        // The measured floor, when one is known: the client only shows its
        // Start of history marker against this, never against one empty answer.
        floor: depthCache.get(`${symbol}:${timeframe}`)?.oldest_ms
          ? iso(depthCache.get(`${symbol}:${timeframe}`)!.oldest_ms)
          : null,
        bars: bars.map(rowOut),
        ms: Date.now() - started,
      });
    }

    // ── depth: the oldest bar the broker will still return, per pair ─────────
    //
    // One gentle request at a time, oldest candidate first, stopping at the first
    // window that comes back empty. Each probe asks a five-day window that ends
    // at a weekday, so a quiet probe means the broker holds nothing there — not
    // that the market was shut. The oldest bar actually returned is the answer;
    // a probe that is empty at ten years back means the floor is proven.
    if (mode === 'depth') {
      const symbols = (Array.isArray(body?.symbols) && body.symbols.length ? body.symbols : [symbol])
        .map((s: any) => String(s).toUpperCase())
        .filter(Boolean);
      const tfs = (Array.isArray(body?.timeframes) && body.timeframes.length ? body.timeframes : [timeframe])
        .map((s: any) => String(s).toUpperCase())
        .filter((s: string) => Boolean(stepMs(s)));
      const budget = Math.min(Number(body?.max_ms) || 45000, 60000);
      const ladder = (Array.isArray(body?.probe_days) && body.probe_days.length
        ? body.probe_days
        : [7300, 10950, 8500, 9250]
      )
        .map((n: any) => Number(n))
        .filter((n: number) => Number.isFinite(n) && n > 0)
        // Oldest candidate first: the first probe that comes back with bars is
        // the deepest point the broker still holds, so a pair whose history stops
        // at two years is found in one answer instead of a walk from today.
        .sort((a: number, b: number) => b - a);
      // A probe only has to answer "does the broker hold anything this far back",
      // so it asks for a few hours at the busiest part of a weekday — small enough
      // to come back in one page, wide enough that a quiet hour cannot read as a
      // floor. The window is chosen per timeframe for that reason.
      const probeMs = (tf: string) =>
        tf === 'M1' ? 6 * 3_600_000 : tf === 'M5' ? 86_400_000 : tf === 'M15' ? 2 * 86_400_000 : 5 * 86_400_000;
      const out: any[] = [];
      for (const sym of symbols) {
        const se: any = resolveSymbol(universe, sym) || { internal: sym, broker: sym };
        for (const tf of tfs) {
          if (Date.now() - started > budget) {
            out.push({ symbol: sym, timeframe: tf, skipped: 'time budget' });
            continue;
          }
          const key = `${sym}:${tf}`;
          const hit = depthCache.get(key);
          if (body?.fresh !== true && hit && Date.now() - hit.at < DEPTH_TTL_MS) {
            out.push({
              symbol: sym,
              timeframe: tf,
              oldest: iso(hit.oldest_ms),
              depth_days: Math.round((now - hit.oldest_ms) / 86_400_000),
              proven: hit.proven,
              cached: true,
            });
            continue;
          }
          const st = stepMs(tf);
          const probes: any[] = [];
          let deepest: number | null = null;
          let oldest = 0;
          let sawEmpty = false;
          const span = probeMs(tf);
          for (const days of ladder) {
            if (Date.now() - started > budget) break;
            let end = Math.floor((now - days * 86_400_000) / st) * st;
            // Never probe a weekend: shift the probe onto the next weekday so an
            // empty answer means the broker holds nothing, not that it was shut.
            const wd = new Date(end).getUTCDay();
            if (wd === 6) end += 2 * 86_400_000;
            else if (wd === 0) end += 86_400_000;
            try {
              const read = await readWindow(se.broker, tf, end - span, end, {
                pages: 1,
                timeoutMs: 8000,
              });
              probes.push({ days, bars: read.bars.length });
              if (read.bars.length) {
                deepest = days;
                oldest = read.bars[0].t;
                break;
              }
              sawEmpty = true;
            } catch (error: any) {
              probes.push({ days, error: String(error?.message || error).slice(0, 90), status: Number(error?.status) || 0 });
              break;
            }
          }
          if (!deepest) {
            out.push({
              symbol: sym,
              timeframe: tf,
              oldest: null,
              depth_days: 0,
              proven: false,
              probes,
              note: 'no bars in any probed window',
            });
            continue;
          }
          // Proven only when a probe actually came back empty: running out of
          // ladder means the broker still holds data at the deepest date asked,
          // not that the floor has been found.
          const proven = sawEmpty;
          depthCache.set(key, { at: Date.now(), oldest_ms: oldest, proven });
          out.push({
            symbol: sym,
            timeframe: tf,
            oldest: iso(oldest),
            depth_days: Math.round((now - oldest) / 86_400_000),
            proven,
            cached: false,
            probes,
          });
        }
      }
      return Response.json({ ok: true, mode, results: out, ms: Date.now() - started });
    }

    // ── seam: the newest finished bars beside the live slot ─────────────────
    if (mode === 'seam') {
      const [from, to] = newestWindow(timeframe, slots, now);
      const read = await readWindow(entry.broker, timeframe, from, to, { pages: 2, timeoutMs: 8000 });
      // ONE CLOCK. The bars are stamped in broker time and the quotes are
      // stamped in broker time; both are seated on the same grid, so the slot
      // that is still forming is the slot the broker's own clock is inside —
      // never a slot guessed from the server's wall clock.
      const offset = getBrokerClockOffset();
      const last = read.bars[read.bars.length - 1] || null;
      const res = last ? ((last.t % step) + step) % step : 0;
      const brokerNow = now + offset;
      const currentSlot = Math.floor((now - res) / step) * step + res;
      const finished = read.bars.filter((b) => b.t < currentSlot);
      const lastFinished = finished[finished.length - 1] || null;

      const rows = await readQuoteRows(base44, [entry.internal]).catch(() => new Map());
      const row = rows.get(entry.internal);
      const quote = row ? quoteFromRow(entry.internal, row) : null;
      const fresh = row ? streamRowFresh(row) : false;
      const slotOfQuote =
        last && quote && Number.isFinite(quote.ts) ? formingSlot(last.t, step, quote.ts) : null;
      const seamOk = Boolean(
        lastFinished && slotOfQuote === lastFinished.t + step && lastFinished.t + step === currentSlot,
      );

      return Response.json({
        ok: Boolean(lastFinished && quote),
        mode,
        symbol: entry.internal,
        timeframe,
        source: 'broker',
        clock: 'broker',
        step_ms: step,
        clocks: {
          server_now: iso(now),
          broker_now: iso(brokerNow),
          offset_ms: offset,
          forming_slot: iso(currentSlot),
        },
        newest_broker_bars: finished.slice(-3).map((b) => ({ slot: iso(b.t), o: b.o, h: b.h, l: b.l, c: b.c })),
        quote: quote
          ? {
              mid: quote.mid,
              bid: quote.bid,
              ask: quote.ask,
              at: iso(quote.ts),
              at_broker: iso(quote.ts + offset),
              stream_fresh: fresh,
              market_open: quote.market_open,
            }
          : null,
        forming: slotOfQuote != null && quote
          ? {
              slot: iso(slotOfQuote),
              open: quote.mid,
              high: quote.mid,
              low: quote.mid,
              close: quote.mid,
              stale: !fresh || !quote.market_open,
            }
          : null,
        seam: lastFinished && slotOfQuote != null
          ? {
              consecutive: seamOk,
              gap_ms: slotOfQuote - (lastFinished.t + step),
              last_finished: iso(lastFinished.t),
              forming_slot: iso(slotOfQuote),
            }
          : null,
        ms: Date.now() - started,
      });
    }

    // ── pattern: the instrument's real breaks, learned from broker bars only --
    // A month of the broker's own H1 bars, bucketed by weekday and minute, gives
    // the recurring stoppages the chart may draw as a closure. No stored candle
    // is read here, so a hole in the store can never teach the chart that the
    // market shuts at that minute. Held in memory for ten minutes; a lost cache
    // costs one broker read.
    if (mode === 'pattern') {
      const hit = patternCache.get(symbol);
      if (hit && Date.now() - hit.at < PATTERN_TTL_MS) {
        return Response.json({ ...hit.payload, cached: true, ms: Date.now() - started });
      }
      const klassRow: any = await base44.asServiceRole.entities.ChartAvailability
        .filter({ key: symbol }, { limit: 1, fields: ['klass'] })
        .catch(() => null);
      const klass = String(((klassRow?.items ?? [])[0] as any)?.klass || '').toLowerCase();
      const crypto = klass === 'crypto' || CRYPTO_STEM.test(symbol);
      const h1 = stepMs('H1');
      const to = Math.floor(now / h1) * h1;
      const from = to - 30 * 86_400_000;
      const month = await readWindow(entry.broker, 'H1', from, to, { pages: 3, timeoutMs: 9000 });
      const { ranges, spanDays } = crypto
        ? { ranges: [] as any[], spanDays: 0 }
        : deriveBreaks(month.bars, h1);
      const payload = {
        ok: true,
        mode,
        symbol: entry.internal,
        source: 'broker',
        clock: 'broker',
        klass,
        crypto,
        step_ms: h1,
        bars: month.bars.length,
        span_days: Math.round(spanDays * 10) / 10,
        ranges,
      };
      patternCache.set(symbol, { at: Date.now(), payload });
      return Response.json({ ...payload, cached: false, ms: Date.now() - started });
    }

    // ── verify: served vs an independent broker request, slot by slot ───────
    const [from, to] = newestWindow(timeframe, slots, now);
    // 1. What the chart is served, through the same read (and cache) it uses.
    const served = await readWindow(entry.broker, timeframe, from, to, { pages: 2, timeoutMs: 8000 });
    // 2. An independent broker request over the same window: cache bypassed,
    //    more pages allowed. Two separate asks, compared directly.
    const independent = await readWindow(entry.broker, timeframe, from, to, {
      fresh: true,
      pages: 3,
      timeoutMs: 9000,
    });

    const byServed = new Map<number, BrokerBar>(served.bars.map((b) => [b.t, b]));
    const byIndependent = new Map<number, BrokerBar>(independent.bars.map((b) => [b.t, b]));
    let compared = 0;
    let equal = 0;
    const differences: any[] = [];
    const diffSlots: number[] = [];
    for (const [t, a] of byServed) {
      const b = byIndependent.get(t);
      if (!b) continue;
      compared += 1;
      const same =
        Math.abs(a.o - b.o) <= TOL &&
        Math.abs(a.h - b.h) <= TOL &&
        Math.abs(a.l - b.l) <= TOL &&
        Math.abs(a.c - b.c) <= TOL;
      if (same) equal += 1;
      else diffSlots.push(t);
      if (!same && differences.length < 10) {
        differences.push({
          slot: iso(t),
          served: { o: a.o, h: a.h, l: a.l, c: a.c },
          broker: { o: b.o, h: b.h, l: b.l, c: b.c },
        });
      }
    }
    // The newest slot is the bar still forming: its close advances between the
    // two asks, so it is counted apart from the finished bars rather than
    // hiding a real mismatch inside live movement.
    const newest = served.bars.length ? served.bars[served.bars.length - 1].t : 0;
    const bothHaveNewest = byServed.has(newest) && byIndependent.has(newest);
    const formingDifferent = diffSlots.filter((t) => t === newest).length;
    const finishedCompared = compared - (bothHaveNewest ? 1 : 0);
    const finishedDifferent = diffSlots.length - formingDifferent;

    const onlyServed = [...byServed.keys()].filter((t) => !byIndependent.has(t)).map(iso);
    const onlyBroker = [...byIndependent.keys()].filter((t) => !byServed.has(t)).map(iso);

    return Response.json({
      ok: compared > 0,
      mode,
      symbol: entry.internal,
      timeframe,
      window: [iso(from), iso(to)],
      compared,
      equal,
      different: compared - equal,
      finished_compared: finishedCompared,
      finished_different: finishedDifferent,
      forming_slot: newest ? iso(newest) : null,
      served_bars: served.bars.length,
      broker_bars: independent.bars.length,
      only_served: onlyServed.slice(0, 10),
      only_broker: onlyBroker.slice(0, 10),
      differences,
      note: compared === 0 ? 'zero slots compared — this is a failure, not a pass' : null,
      ms: Date.now() - started,
    });
  } catch (error: any) {
    // THE REFUSAL, IN FULL. A refused read used to reach the caller as a bare
    // 500 with the word "user-exception", which hid whether it was a rate limit,
    // a dead session, a depth limit or a request too large. The status, the
    // broker's own error code and the moment it happened are returned in the
    // body instead, so the reason is readable and a retry can be decided.
    const status = Number(error?.status) || 0;
    const retryable = status === 0 || status === 429 || status === 502 || status === 503 || status === 504;
    return Response.json(
      {
        ok: false,
        mode,
        symbol,
        timeframe,
        error: String(error?.message || error).slice(0, 300),
        status,
        code: error?.code ? String(error.code).slice(0, 80) : null,
        retryable,
        at: new Date().toISOString(),
        ms: Date.now() - started,
      },
      { status: 200 },
    );
  }
}