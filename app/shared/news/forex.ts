// The FXRelayer economic calendar, behind one shared cache.
//
// One read of GET /news/forex — all impacts and all currencies in a single
// call — is shared by the whole app: this module keeps the copy in memory for
// the warm instance AND in the NewsCache record for every other instance, so a
// member opening a screen can never cause its own relay call. A refresh is
// attempted at most once every five minutes; inside that window every caller
// is served the copy already on file.
//
// A failed or refused refresh never throws the calendar away: the last good
// copy is returned with its age and the relay's own stale flag, and a caller
// with no copy at all is told the news is unavailable rather than being handed
// an empty schedule that looks like "no events".

import { secrets } from 'base44:runtime';
import { fxGet } from '../fxrelayer/urls.ts';

export type NewsImpact = 'high' | 'medium' | 'low' | 'holiday';

export interface ForexNewsEvent {
  id: string;
  at: number;
  currency: string;
  impact: NewsImpact;
  title: string;
  forecast: string | null;
  previous: string | null;
}

export interface ForexNewsResult {
  ok: boolean;
  unavailable: boolean;
  events: ForexNewsEvent[];
  meta: {
    fetched_at: string | null;
    age_seconds: number | null;
    stale: boolean;
    source: string | null;
    total: number;
    error: string | null;
  } | null;
  reason: string | null;
}

const PATH = '/news/forex';
const CACHE_KEY = 'forex_news';
// The shared refresh floor: no relay read while the copy is younger than this.
const REFRESH_MS = 5 * 60 * 1000;
// A copy older than this is shown as stale even if the relay did not say so.
const STALE_AFTER_MS = 10 * 60 * 1000;
// Serve straight from this instance's memory inside this window, with no
// entity read at all.
const MEMORY_MS = 60 * 1000;

interface Snapshot {
  events: ForexNewsEvent[];
  fetchedAt: number;
  source: string | null;
  stale: boolean;
}

let memory: Snapshot | null = null;
let inFlight: Promise<ForexNewsResult> | null = null;
// Set after a failed refresh, or from a Retry-After the relay asked us to
// honour — no relay read before this moment.
let nextAllowedAt = 0;

const impactOf = (raw: unknown): NewsImpact => {
  const v = String(raw ?? '').toLowerCase();
  if (v.startsWith('high')) return 'high';
  if (v.startsWith('med')) return 'medium';
  if (v.startsWith('hol')) return 'holiday';
  return 'low';
};

const clean = (value: unknown): string | null => {
  const s = String(value ?? '').trim();
  return s && s !== 'null' ? s : null;
};

function normalise(rows: any[]): ForexNewsEvent[] {
  const out: ForexNewsEvent[] = [];
  for (const row of rows) {
    if (!row) continue;
    const stamp = Number(row.timestamp);
    const at = Number.isFinite(stamp) && stamp > 0 ? stamp * 1000 : Date.parse(String(row.scheduled_at_utc ?? ''));
    if (!Number.isFinite(at) || at <= 0) continue;
    const currency = String(row.currency ?? '').toUpperCase().slice(0, 6) || 'USD';
    const title = clean(row.title) || 'Economic release';
    out.push({
      id: String(row.id ?? `${currency}:${title}:${at}`),
      at,
      currency,
      impact: impactOf(row.impact),
      title,
      forecast: clean(row.forecast),
      previous: clean(row.previous),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

function shape(snapshot: Snapshot, reason: string | null = null): ForexNewsResult {
  const ageMs = Math.max(0, Date.now() - snapshot.fetchedAt);
  const age = Math.round(ageMs / 1000);
  return {
    ok: true,
    unavailable: false,
    events: snapshot.events,
    meta: {
      fetched_at: new Date(snapshot.fetchedAt).toISOString(),
      age_seconds: age,
      stale: snapshot.stale || ageMs > STALE_AFTER_MS,
      source: snapshot.source,
      total: snapshot.events.length,
      error: reason,
    },
    reason,
  };
}

function unavailable(reason: string): ForexNewsResult {
  return { ok: false, unavailable: true, events: [], meta: null, reason };
}

async function readShared(base44: any): Promise<Snapshot | null> {
  try {
    const page = await base44.asServiceRole.entities.NewsCache.filter({ key: CACHE_KEY }, { limit: 1 });
    const record = (page?.items || [])[0];
    if (!record) return null;
    const events = JSON.parse(String(record.events_json || '[]'));
    const fetchedAt = Date.parse(String(record.fetched_at || ''));
    if (!Array.isArray(events) || !events.length || !Number.isFinite(fetchedAt)) return null;
    return {
      events,
      fetchedAt,
      source: record.source || null,
      stale: Boolean(record.source_stale),
    };
  } catch {
    return null;
  }
}

async function writeShared(base44: any, snapshot: Snapshot) {
  try {
    await base44.asServiceRole.entities.NewsCache.upsert(
      [{
        key: CACHE_KEY,
        events_json: JSON.stringify(snapshot.events),
        fetched_at: new Date(snapshot.fetchedAt).toISOString(),
        source: snapshot.source || '',
        source_stale: snapshot.stale,
        total: snapshot.events.length,
      }],
      { key: 'key' },
    );
  } catch {
    // The instance's own copy still serves this request.
  }
}

async function refresh(base44: any): Promise<ForexNewsResult> {
  let res: Response;
  try {
    const apiKey = secrets.get('FXRELAYER_API_KEY');
    res = await fxGet(PATH, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (error: any) {
    nextAllowedAt = Date.now() + REFRESH_MS;
    const reason = `network:${String(error?.message || error).slice(0, 60)}`;
    console.log(`[news] relay read failed ${reason}`);
    return memory ? shape(memory, reason) : unavailable(reason);
  }

  const retryAfter = Number(res.headers.get('retry-after')) || 0;
  let body: any = null;
  try { body = await res.json(); } catch { body = null; }

  if (!res.ok) {
    const code = body?.error?.code ?? body?.error_code ?? body?.code ?? null;
    nextAllowedAt = Date.now() + (retryAfter > 0 ? retryAfter * 1000 : REFRESH_MS);
    const reason = code ? String(code).slice(0, 60) : `relay_${res.status}`;
    console.log(`[news] relay HTTP=${res.status} code=${code ?? 'none'} retry_after=${retryAfter || 0}`);
    return memory ? shape(memory, reason) : unavailable(reason);
  }

  const data = body?.data || {};
  const events = normalise(Array.isArray(data.items) ? data.items : []);
  if (!events.length) {
    // An empty or missing schedule is never reported as "no events".
    nextAllowedAt = Date.now() + (retryAfter > 0 ? retryAfter * 1000 : REFRESH_MS);
    const reason = body?.error?.code ? String(body.error.code) : 'news_unavailable';
    console.log(`[news] no events in the relay copy (${reason})`);
    return memory ? shape(memory, reason) : unavailable(reason);
  }

  memory = {
    events,
    fetchedAt: Date.now(),
    source: clean(data.source),
    stale: Boolean(data.stale),
  };
  nextAllowedAt = 0;
  await writeShared(base44, memory);
  return shape(memory);
}

// The one way the app reads the calendar. Members never reach the relay.
export async function readForexNews(base44: any): Promise<ForexNewsResult> {
  const now = Date.now();

  if (memory && now - memory.fetchedAt < MEMORY_MS) return shape(memory);

  const shared = await readShared(base44);
  if (shared && (!memory || shared.fetchedAt > memory.fetchedAt)) memory = shared;

  if (memory && now - memory.fetchedAt < REFRESH_MS) return shape(memory);
  if (now < nextAllowedAt) return memory ? shape(memory, 'backing_off') : unavailable('backing_off');

  if (!inFlight) {
    inFlight = refresh(base44).finally(() => { inFlight = null; });
  }
  return inFlight;
}