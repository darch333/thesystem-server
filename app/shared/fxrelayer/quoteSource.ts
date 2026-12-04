// The one quote-source rule.
//
// While the relay's live stream is healthy the shared quote cache is the only
// source of quotes — no REST quote call is made. Healthy means the relay's
// status row reports admission "active" and a message under STREAM_HEALTHY_MS
// old. A cache row written inside the stream's own cadence (a 2s flush behind a
// 3s write throttle) is a stream row: it is served as-is, however young the
// reader wants it to be.
//
// The decision is per symbol, never global: one instrument the stream does not
// cover — or whose row has gone stale — falls back to REST on its own, and
// returns to the stream the moment fresh rows resume. REST and the stream never
// run for the same symbol at the same time.
//
// Everything here only reads. The counter is the desk's gauge of how much REST
// quoting is still happening; it writes its own small stat record and nothing
// else.

export const STREAM_HEALTHY_MS = 5000; // last stream message younger than this = healthy
export const STREAM_ROW_MS = 8000; // a cache row this young is stream-fed (2s flush, 3s write throttle)

const COUNTER_KEY = "summary";
const PUBLISH_MS = 5000;

export type QuoteSource = "stream" | "rest" | "cache" | "none";

export interface StreamHealth {
  healthy: boolean;
  admission: string | null;
  lastMessageMs: number | null;
}

export interface CachedQuote {
  symbol: string;
  broker_symbol: string;
  bid: number;
  ask: number;
  mid: number;
  ts: number;
  market_open: boolean;
}

// The relay's health, read from the one status row it maintains.
export async function readStreamHealth(base44: any): Promise<StreamHealth> {
  try {
    const page = await base44.asServiceRole.entities.RelayStreamStatus.filter({ key: "relay" }, { limit: 1 });
    const row = (page?.items ?? page ?? [])[0] || null;
    const last = Number(row?.last_message_ms) || null;
    const admission = row?.admission ? String(row.admission) : null;
    const healthy = Boolean(last && Date.now() - last < STREAM_HEALTHY_MS && admission === "active");
    return { healthy, admission, lastMessageMs: last };
  } catch {
    return { healthy: false, admission: null, lastMessageMs: null };
  }
}

// The stored rows for these instruments, keyed by internal symbol.
export async function readQuoteRows(base44: any, internals: string[]): Promise<Map<string, any>> {
  if (!internals.length) return new Map();
  try {
    const page = await base44.asServiceRole.entities.QuoteCache.filter(
      { symbol: { $in: internals } },
      { limit: 50 },
    );
    const items = page?.items ?? page ?? [];
    return new Map(items.map((r: any) => [String(r.symbol), r]));
  } catch {
    return new Map();
  }
}

// A row the stream wrote — young enough to be the stream's own last flush.
export function streamRowFresh(row: any, now: number = Date.now()): boolean {
  const at = Number(row?.synced_at) || 0;
  return at > 0 && now - at <= STREAM_ROW_MS;
}

// A stored row read back as the quote shape the quote paths use.
export function quoteFromRow(internal: string, row: any): CachedQuote {
  return {
    symbol: internal,
    broker_symbol: String(row?.broker_symbol || internal),
    bid: Number(row?.bid),
    ask: Number(row?.ask),
    mid: Number(row?.mid),
    ts: Number(row?.quote_ts || 0),
    market_open: Boolean(row?.market_open),
  };
}

// ── The desk's counter and source gauge ──────────────────────────────────────

const lastSource = new Map<string, QuoteSource>();
let ensured = false;
let lastPublishAt = 0;

export function noteQuoteSource(symbol: string, source: QuoteSource) {
  lastSource.set(String(symbol).toUpperCase(), source);
}

async function ensureRow(base44: any) {
  if (ensured) return;
  const page = await base44.asServiceRole.entities.QuoteSourceStat.filter({ key: COUNTER_KEY }, { limit: 1 });
  const row = (page?.items ?? page ?? [])[0] || null;
  if (!row) {
    await base44.asServiceRole.entities.QuoteSourceStat.create({
      key: COUNTER_KEY,
      rest_calls_total: 0,
      rest_per_min: 0,
      window_start_total: 0,
      window_started_at: new Date().toISOString(),
      sources: [],
      updated_at: new Date().toISOString(),
    });
  }
  ensured = true;
}

// One upstream REST quote read. Counted where every REST quote path passes, so
// the number is the truth about how much REST quoting is still going on.
export async function recordRestQuoteCall(base44: any) {
  try {
    await ensureRow(base44);
    await base44.asServiceRole.entities.QuoteSourceStat.updateMany(
      { key: COUNTER_KEY },
      { $inc: { rest_calls_total: 1 } },
    );
  } catch {
    // The gauge must never fail a quote read.
  }
}

// Publishes the per-symbol source and the last completed minute's REST rate.
export async function publishQuoteSources(base44: any, force: boolean = false) {
  const now = Date.now();
  if (!force && now - lastPublishAt < PUBLISH_MS) return;
  lastPublishAt = now;
  try {
    await ensureRow(base44);
    const page = await base44.asServiceRole.entities.QuoteSourceStat.filter({ key: COUNTER_KEY }, { limit: 1 });
    const row = (page?.items ?? page ?? [])[0] || null;
    if (!row) return;
    const total = Number(row.rest_calls_total) || 0;
    let windowStart = row.window_started_at ? Date.parse(row.window_started_at) : NaN;
    let windowTotal = Number(row.window_start_total) || 0;
    let perMin = Number(row.rest_per_min) || 0;
    if (!Number.isFinite(windowStart)) {
      windowStart = now;
      windowTotal = total;
    } else if (now - windowStart >= 60000) {
      // The window that just closed is the "per minute" figure the desk shows.
      perMin = Math.max(0, total - windowTotal);
      windowStart = now;
      windowTotal = total;
    }
    const sources = [...lastSource.entries()].map(([symbol, source]) => `${symbol}:${source}`);
    await base44.asServiceRole.entities.QuoteSourceStat.update(row.id, {
      rest_per_min: perMin,
      window_started_at: new Date(windowStart).toISOString(),
      window_start_total: windowTotal,
      sources,
      updated_at: new Date(now).toISOString(),
    });
  } catch {
    // A gauge write must never fail a quote read.
  }
}