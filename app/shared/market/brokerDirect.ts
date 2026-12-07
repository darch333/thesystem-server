// BROKER → SCREEN. Nothing in between.
//
// The FXRelayer manual (section 18) is explicit: historical broker candles are
// authoritative for chart OHLC, and the sampled quote stream must never be used
// to reconstruct highs and lows. So the chart's history is read straight from
// the broker's own bars route and handed to the client exactly as the broker
// sent it, on the ONE broker clock, with no dedupe, no restamp, no grid or
// prune filter, and no copy kept in the stored candle collection.
//
// The only thing held between reads is a short-lived read cache in this
// instance's memory, keyed by instrument + timeframe + window, so panning back
// over a window just looked at does not ask the broker again. Losing it costs
// one broker read and nothing else: it is never written to any entity.

import { backfillSeries } from '../fxrelayer/bars.ts';
import { brokerSecToTrueMs } from '../fxrelayer/clock.ts';

export interface BrokerBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
}

const TF_SECONDS: Record<string, number> = {
  M1: 60,
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
  H4: 14400,
  D1: 86400,
  W1: 604800,
};

export const stepMs = (timeframe: string): number =>
  (TF_SECONDS[String(timeframe || '').toUpperCase()] || 0) * 1000;

const CACHE_TTL_MS = 30_000;
// An empty window is held for a moment only. A quiet answer is usually a
// weekend, but it is also what the relay says for a beat under load — and a
// cached quiet answer drew a chart with no candles at all for half a minute.
const EMPTY_CACHE_MS = 2_000;
const CACHE_MAX_WINDOWS = 240;
const cache = new Map<string, { at: number; ttl: number; bars: BrokerBar[] }>();

export interface WindowRead {
  bars: BrokerBar[];
  cached: boolean;
  window: [number, number];
  // What the relay actually answered for this window, and how many times it was
  // asked. An empty answer is an ANSWER — never a blank chart and never a
  // silent "no data" — so every reader can name it in words.
  answer: "bars" | "empty";
  attempts: number;
}

// ONE BROKER READ AT A TIME, SPACED.
//
// The relay answers a burst with a 5xx and then refuses everything for a while,
// which is what made a depth sweep look like "the broker has nothing that old".
// Every window read in this instance now queues behind the previous one with a
// minimum gap between them, so a walk back through history can never fire two
// asks at the relay at once. Cache hits never wait: they return above this.
const MIN_GAP_MS = 220;
let gate: Promise<unknown> = Promise.resolve();
let lastReadAt = 0;

function paced<T>(task: () => Promise<T>): Promise<T> {
  const run = gate.then(async () => {
    const wait = MIN_GAP_MS - (Date.now() - lastReadAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastReadAt = Date.now();
    return task();
  });
  gate = run.then(() => undefined, () => undefined);
  return run as Promise<T>;
}

// One window, one request, one clock. `fresh` skips the read cache and asks the
// broker again — used only by the comparison pass.
export async function brokerWindow(
  sessionId: string,
  broker: string,
  timeframe: string,
  fromMs: number,
  toMs: number,
  opts: { fresh?: boolean; pages?: number; timeoutMs?: number } = {},
): Promise<WindowRead> {
  const step = stepMs(timeframe);
  if (!step) throw new Error(`unknown timeframe ${timeframe}`);

  const from = Math.floor(fromMs / step) * step;
  const to = Math.floor(toMs / step) * step + step; // half-open: [from, to)
  const key = `${broker}:${timeframe.toUpperCase()}:${from}:${to}`;

  if (!opts.fresh) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) {
      return { bars: hit.bars, cached: true, window: [from, to], answer: hit.bars.length ? "bars" : "empty", attempts: 1 };
    }
  }

  const ask = () => paced(() => backfillSeries(sessionId, broker, {
    timeframe: timeframe.toUpperCase(),
    from: Math.floor(from / 1000),
    to: Math.floor(to / 1000),
    true_from: Math.floor(from / 1000),
    true_to: Math.floor(to / 1000),
    max_pages: opts.pages ?? 2,
    page_timeout_ms: opts.timeoutMs ?? 8000,
    // A member is waiting on this read: it goes ahead of the scheduled refresh's background pulls in the session's queue.
    priority: true,
  }));

  // AN EMPTY ANSWER IS ASKED AGAIN, ONCE — for every window, not just the live
  // edge. The relay answers an empty page for a burst under load exactly as it
  // does for a weekend, so one repeat is the difference between candles and a
  // blank chart. A refused read is repeated on the same rule; if it is still
  // refused, the failure leaves carrying its own window so it can be named.
  let res: any = null;
  let lastError: any = null;
  let attempts = 0;
  while (attempts < 2) {
    attempts += 1;
    try {
      res = await ask();
      lastError = null;
    } catch (error) {
      res = null;
      lastError = error;
    }
    if ((res?.bars || []).length) break;
    if (attempts < 2) await new Promise((r) => setTimeout(r, 350));
  }
  if (!res && lastError) {
    const failed: any = lastError instanceof Error ? lastError : new Error(String(lastError));
    failed.window = [from, to];
    failed.timeframe = timeframe;
    failed.broker = broker;
    failed.answer = "error";
    failed.attempts = attempts;
    throw failed;
  }

  const bars: BrokerBar[] = [];
  for (const b of (res?.bars || [])) {
    const t = brokerSecToTrueMs(b[0]);
    if (!Number.isFinite(t) || t < from || t >= to) continue;
    bars.push({
      t,
      o: Number(b[1]),
      h: Number(b[2]),
      l: Number(b[3]),
      c: Number(b[4]),
      v: Number(b[5]) >= 0 ? Number(b[5]) : null,
    });
  }
  // Only ordering is applied: the chart draws left to right.
  bars.sort((a, b) => a.t - b.t);

  if (cache.size >= CACHE_MAX_WINDOWS) cache.clear();
  cache.set(key, { at: Date.now(), ttl: bars.length ? CACHE_TTL_MS : EMPTY_CACHE_MS, bars });
  return { bars, cached: false, window: [from, to], answer: bars.length ? "bars" : "empty", attempts };
}

// The window that ends at the newest finished bar of a series right now.
export function newestWindow(timeframe: string, slots: number, now = Date.now()): [number, number] {
  const step = stepMs(timeframe);
  const end = Math.floor(now / step) * step + step;
  return [end - slots * step, end];
}

// The slot a fresh quote belongs to, on the series' own grid — the same rule
// the client uses to seat the forming candle, so the two can never disagree.
export function formingSlot(lastBarMs: number, step: number, quoteMs: number): number {
  const res = ((lastBarMs % step) + step) % step;
  return Math.floor((quoteMs - res) / step) * step + res;
}