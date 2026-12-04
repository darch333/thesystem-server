// EVERY STORED BAR, JUDGED AGAINST THE BROKER'S OWN BAR FOR THE SAME SLOT.
//
// Read only: it contacts the broker for a window and compares, and it writes
// nothing at all — no candle, no log. One series per requested symbol and
// timeframe, judged slot by slot:
//
//   correct        the store's bar equals the broker's bar for that slot
//   wrong values   same slot, OHLCV differ beyond the instrument's tick
//   wrong slot     no broker bar at its slot, but its OHLCV equal the broker's
//                  bar a whole number of hours (or one slot) away — a bar
//                  stamped on a mis-calibrated clock
//   copy           no broker bar at its slot, and its OHLCV equal another
//                  stored bar one step away — a duplicated slot
//   isolated       no broker bar at its slot and no shifted/copied twin: a bar
//                  the broker does not have inside a continuous run
//   missing        the broker has a bar for a slot the store does not hold
//
// The counts are what the repair rotation acts on, and what the owner's report
// is judged by.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { backfillSeries } from '../../shared/fxrelayer/bars.ts';
import { loadUniverse, resolveSymbol, resolveBoardSession } from '../../shared/fxrelayer/universe.ts';
import { seedBrokerClockOffset, brokerSecToTrueMs, getBrokerClockOffset } from '../../shared/fxrelayer/clock.ts';
import { isRelayTimeframe } from '../../shared/fxrelayer/windows.ts';
import { readStoredSeries } from '../../shared/market/readSeries.ts';

const TF_SEC: Record<string, number> = {
  M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, W1: 604800,
};

const SHIFTS = [3600_000, -3600_000, 7200_000, -7200_000, 10800_000, -10800_000];

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const symbols: string[] = (Array.isArray(body?.symbols) ? body.symbols : []).map((s: any) => String(s)).filter(Boolean);
    // Only the frames the relay actually serves: an unsupported code would make
    // the broker answer 422 unsupported_timeframe and abort the whole check.
    const timeframes: string[] = (Array.isArray(body?.timeframes) ? body.timeframes : ['M5'])
      .map((t: any) => String(t).toUpperCase())
      .filter((t: string) => TF_SEC[t] && isRelayTimeframe(t));
    const days = Math.min(Math.max(Number(body?.days) || 3, 1), 30);
    const offline = body?.offline === true;
    const detail = body?.detail === true;
    if (!symbols.length) return Response.json({ error: 'symbols are required' }, { status: 400 });

    const universe = await loadUniverse(base44);
    const sessionId = offline ? null : await resolveBoardSession(base44);
    await seedBrokerClockOffset(base44);
    const now = Date.now();
    const since = now - days * 86_400_000;
    const out: any[] = [];

    for (const asked of symbols) {
      const entry: any = resolveSymbol(universe, asked) || { internal: asked, broker: asked, klass: 'other', digits: 2 };
      const tol = Math.max(Math.pow(10, -(Number(entry.digits) || 2)) * 0.51, 1e-9);

      for (const timeframe of timeframes) {
        const step = TF_SEC[timeframe] * 1000;
        const read = await readStoredSeries(base44, entry.internal, timeframe, { limitBars: 5000 }).catch(() => null);
        const candles = (read?.candles || []).filter((c: any) => c.t >= since);
        const series: any = {
          s: `${entry.internal}:${timeframe}`, broker: entry.broker, klass: entry.klass,
          clock_offset_h: getBrokerClockOffset() == null ? null : Number(((getBrokerClockOffset() as number) / 3600_000).toFixed(2)),
          stored: candles.length,
        };
        if (!sessionId) {
          out.push({ ...series, note: 'no session — store side only' });
          continue;
        }
        const fromSec = Math.floor(since / 1000);
        const toSec = Math.floor(now / 1000);
        let res: any = null;
        try {
          res = await backfillSeries(sessionId, entry.broker, {
            timeframe, from: fromSec, to: toSec, max_pages: 8, true_from: fromSec, true_to: toSec, page_timeout_ms: 25000,
          });
        } catch (e: any) {
          out.push({ ...series, note: `broker read failed: ${String(e?.message || e).slice(0, 120)}` });
          continue;
        }
        const broker = new Map<number, any>();
        for (const b of (res?.bars || [])) {
          const t = brokerSecToTrueMs(b[0]);
          broker.set(t, { t, o: b[1], h: b[2], l: b[3], c: b[4], v: b[5] });
        }
        const same = (a: any, b: any) =>
          Math.abs(a.o - b.o) <= tol && Math.abs(a.h - b.h) <= tol &&
          Math.abs(a.l - b.l) <= tol && Math.abs(a.c - b.c) <= tol;

        const storedAt = new Map<number, any>();
        for (const c of candles) storedAt.set(c.t, c);

        const counts: any = { correct: 0, wrong_values: 0, wrong_slot: 0, copy: 0, isolated: 0 };
        const samples: any[] = [];
        const note = (cls: string, c: any, extra: any = {}) => {
          if (samples.length < (detail ? 60 : 12)) {
            samples.push({
              cls, slot: new Date(c.t).toISOString().slice(5, 16),
              o: c.o, h: c.h, l: c.l, c: c.c, v: c.v ?? null, ...extra,
            });
          }
        };

        for (const c of candles) {
          const b = broker.get(c.t);
          if (b) {
            if (same(c, b)) counts.correct += 1;
            else { counts.wrong_values += 1; note('wrong_values', c, { broker: [b.o, b.h, b.l, b.c] }); }
            continue;
          }
          // No broker bar in this slot. Is the content the broker's bar from a
          // shifted slot (a writer on a mis-calibrated clock)?
          let shifted: string | null = null;
          for (const d of SHIFTS) {
            const other = broker.get(c.t + d);
            if (other && same(c, other)) { shifted = `${d / 3600_000}h`; break; }
          }
          if (!shifted) {
            for (const d of [step, -step]) {
              const other = broker.get(c.t + d);
              if (other && same(c, other)) { shifted = d === step ? '+1 slot' : '-1 slot'; break; }
            }
          }
          if (shifted) { counts.wrong_slot += 1; note('wrong_slot', c, { matches_broker_at: shifted }); continue; }
          // Same content as its own neighbour in the store?
          let copied = false;
          for (const d of [step, -step]) {
            const other = storedAt.get(c.t + d);
            if (other && same(c, other)) { copied = true; break; }
          }
          if (copied) { counts.copy += 1; note('copy', c); continue; }
          counts.isolated += 1; note('isolated', c);
        }

        let missing = 0;
        const missingSamples: string[] = [];
        for (const t of broker.keys()) {
          if (storedAt.has(t)) continue;
          missing += 1;
          if (missingSamples.length < 8) missingSamples.push(new Date(t).toISOString().slice(5, 16));
        }

        out.push({
          ...series,
          broker_bars: broker.size,
          ...counts,
          missing,
          first_slot: candles.length ? new Date(candles[0].t).toISOString().slice(5, 16) : null,
          last_slot: candles.length ? new Date(candles[candles.length - 1].t).toISOString().slice(5, 16) : null,
          missing_samples: missingSamples,
          samples,
          broker_window: res?.window ?? null,
        });
      }
    }

    return Response.json({ ok: true, read_only: true, days, series: out });
  } catch (error: any) {
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}