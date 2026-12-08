// The instrument universe, read from the stored broker symbol list.
//
// BrokerSymbol rows are enumerated from FXRelayer's own symbol list, so the
// picker, the charts, the feed and the backfill all resolve instruments
// through the one stored list — nothing downstream hardcodes a symbol.
//
// An instrument's identity is its internal symbol when one is assigned (the
// desk's board instruments: XAUUSD, NAS100, BTCUSD) and the exact broker name,
// suffixes included (e.g. NAS100.r), for everything else. Bars, quotes and
// orders are always sent the exact broker name.

import { ensureFxSession } from "./ensureSession.ts";
import { fxGet } from "./urls.ts";
import { scopeSymbols, canonicalSymbol } from "../market/scope.ts";

const UNIVERSE_TTL_MS = 60 * 1000;
const SESSION_TTL_MS = 5 * 60 * 1000;

// The desk's deep-scanned board — the instruments the analysis engine reads.
export const CORE_BOARD = ["XAUUSD", "NAS100", "BTCUSD"];

// The instruments a chart is actually offered: the FX majors and the liquid
// crosses, the metals, the four indices members trade and the two crypto pairs.
// ONE list, shared: the live feed rotates through it and the backfill pre-fills
// exactly it. Two copies of this list is how the chart set ended up half
// serviced — a symbol the feed kept warm and the backfill never reached.
// The chart set is the chart scope itself (shared/market/scope.ts): the 28 FX
// pairs, the metals, the six index futures, the two oils and the two crypto
// pairs. One list, imported — so the feed's rotation, the backfill queue and
// the picker can never disagree about what a member can open.
export const CHART_SET = scopeSymbols();

export interface UniverseEntry {
  internal: string; // the identity everything downstream uses
  broker: string; // the exact name sent to FXRelayer
  klass: string;
  digits: number;
}

interface Universe {
  entries: UniverseEntry[];
  byInternal: Map<string, UniverseEntry>;
  byBroker: Map<string, UniverseEntry>;
}

// ── The universe snapshot ────────────────────────────────────────────────────
// The broker's symbol list is 1,269 rows. Reading it on every quote read was the
// heaviest thing the price path did: a poll every second turned into 1,269 rows
// a second of entity reads, which is what pushed the store into rate-limiting
// the reads beside it — and the quote cache read and the live feed then answered
// 500. The list is written once into ONE small row and read back from there, so
// a price read costs one short record instead of the whole catalogue.
const SNAPSHOT_KEY = "universe";
const SNAPSHOT_TTL_MS = 10 * 60 * 1000;

let universe: Universe | null = null;
let universeAt = 0;

function buildUniverse(rows: any[]): Universe {
  const entries: UniverseEntry[] = [];
  const byInternal = new Map<string, UniverseEntry>();
  const byBroker = new Map<string, UniverseEntry>();
  for (const r of rows) {
    const broker = String(r?.name ?? r?.[0] ?? "").trim();
    if (!broker) continue;
    const internal = String(r?.internal_symbol ?? r?.[1] ?? "").trim() || broker;
    const entry: UniverseEntry = {
      internal,
      broker,
      klass: String(r?.klass ?? r?.[2] ?? "other"),
      digits: Number.isFinite(Number(r?.digits ?? r?.[3])) ? Number(r.digits ?? r?.[3]) : 2,
    };
    entries.push(entry);
    if (!byBroker.has(broker)) byBroker.set(broker, entry);
    // The board instruments keep their internal identity; broker aliases of the
    // same instrument never displace it.
    if (!byInternal.has(internal)) byInternal.set(internal, entry);
  }
  return { entries, byInternal, byBroker };
}

// The stored snapshot, aged from its own stamp. Null means "no usable snapshot".
async function readSnapshot(base44: any): Promise<{ rows: any[]; fresh: boolean } | null> {
  try {
    const page = await base44.asServiceRole.entities.RuntimeCache.filter(
      { key: SNAPSHOT_KEY },
      { limit: 1, fields: ["payload", "saved_at"] },
    );
    const row = (page?.items ?? page ?? [])[0];
    if (!row?.payload) return null;
    const parsed = JSON.parse(String(row.payload));
    const rows = Array.isArray(parsed) ? parsed : parsed?.rows;
    if (!Array.isArray(rows) || !rows.length) return null;
    const at = Date.parse(row.saved_at || "") || 0;
    return { rows, fresh: Date.now() - at < SNAPSHOT_TTL_MS };
  } catch {
    return null;
  }
}

async function writeSnapshot(base44: any, rows: any[]) {
  try {
    // Every instrument the desk can quote or chart — the 1,049 equity CFDs are
    // left out: with them the row is over the field ceiling and cannot be
    // stored at all, and an equity resolves as its own broker name anyway.
    const kept = rows.filter((r: any) => String(r.klass || "") !== "equity");
    const payload = JSON.stringify({
      partial: true,
      rows: kept.map((r: any) => [r.name, r.internal_symbol || "", r.klass || "other", r.digits ?? 2]),
    });
    await base44.asServiceRole.entities.RuntimeCache.upsert(
      [{ key: SNAPSHOT_KEY, payload, saved_at: new Date().toISOString() }],
      { key: "key" },
    );
  } catch (e: any) {
    // A snapshot that cannot be written costs the next read a full list, nothing more.
    console.log(`[universe] snapshot not stored: ${String(e?.message || e).slice(0, 140)}`);
  }
}

export async function loadUniverse(base44: any): Promise<Universe> {
  if (universe && Date.now() - universeAt < UNIVERSE_TTL_MS) return universe;
  const snap = await readSnapshot(base44);
  if (snap?.fresh) {
    universe = buildUniverse(snap.rows);
    universeAt = Date.now();
    return universe;
  }
  // The store refuses a page over 500 items and the broker's list is 1,269, so
  // one big read threw every time the snapshot was stale — which took the whole
  // chart read down with it ("user-exception"). Paged, 500 at a time.
  const rows: any[] = [];
  let cursor: string | null = null;
  for (let p = 0; p < 6; p += 1) {
    const page: any = await base44.asServiceRole.entities.BrokerSymbol
      .filter({}, { limit: 500, fields: ["name", "digits", "klass", "internal_symbol"], cursor })
      .catch(() => null);
    if (!page) break;
    rows.push(...(page.items ?? []));
    cursor = page.next_cursor ?? null;
    if (!cursor) break;
  }
  universe = buildUniverse(rows);
  universeAt = Date.now();
  await writeSnapshot(base44, rows);
  return universe;
}

// Resolve an identity — an internal symbol or an exact broker name — to its
// universe entry.
export function resolveSymbol(u: Universe | null, symbol: string): UniverseEntry | null {
  if (!symbol) return null;
  const s = String(symbol).trim();
  const exact = u?.byInternal.get(s) || u?.byBroker.get(s) || null;
  if (exact) return exact;
  // THE BROKER'S OWN SPELLING. The broker carries many of the chart's
  // instruments under its own stem and with no internal_symbol at all — UK100
  // sits there as UK100.r, the Nikkei as JPN225ft.r and Nikkei225.r, WTI as
  // CL-OIL — so an exact lookup reported them as "not in the broker list"
  // although they were listed all along. The identity is resolved through the
  // scope's stem table, never by guessing a name.
  const canonical = canonicalSymbol(s);
  if (!canonical || !u) return null;
  const byIdentity = u.byInternal.get(canonical);
  if (byIdentity) return byIdentity;
  return u.entries.find((e) => canonicalSymbol(e.broker) === canonical) || null;
}

// Identity for a broker name, as the quote fold needs it.
export function internalForBrokerName(u: Universe | null, broker: string): string {
  return u?.byBroker.get(broker)?.internal || broker;
}

// The session the board quotes and backfills through. The board reads the
// market for everyone, so the freshest approved session on file is the one it
// uses. Cached for five minutes: the once-a-second quote reads must not each
// pay for a session lookup.
let boardSession: { id: string | null; at: number } | null = null;

// Safe mode: only the broker logins named in FX_ALLOWED_LOGINS may open or read a session, so the board looks at THOSE accounts
// only (rather than the first few of everyone's, none of which it may touch). Empty list = no change from before.
function allowedLogins(): string[] {
  return String(process.env.FX_ALLOWED_LOGINS || "").split(",").map((x) => x.trim()).filter(Boolean);
}

export async function resolveBoardSession(base44: any): Promise<string | null> {
  if (boardSession && Date.now() - boardSession.at < SESSION_TTL_MS) return boardSession.id;
  // The desk's approved sessions first, then any linked account's session —
  // the first one that answers a probe wins, so the board keeps quoting even
  // while the newest stored session is dead and re-opening is failing.
  const only = allowedLogins();
  const mtPage = await base44.asServiceRole.entities.MTAccessRequest.filter(
    { status: "approved", fx_session_id: { $exists: true }, ...(only.length ? { mt5_login: { $in: only } } : {}) },
    { sort: "-session_synced_at", limit: 3, fields: ["fx_session_id", "mt5_server"] },
  );
  const accPage = await base44.asServiceRole.entities.FxAccount.filter(only.length ? { mt5_login: { $in: only } } : {}, { limit: 10, fields: ["fx_session_id", "mt5_server", "label"] });
  const mts = mtPage?.items ?? mtPage ?? [];
  // The LIVE TESTING account is never used by the board. A real (non-demo) account's session is tried first, because only a real server carries the
  // index symbols (DJ30+, NAS100+ ...); the demo session is the fallback.
  const accs = (accPage?.items ?? accPage ?? []).filter((a: any) => a.fx_session_id && String(a.label || "") !== "LIVE TESTING");
  const isDemoSrv = (x: any) => /demo/i.test(String(x?.mt5_server || ""));
  const ordered = [...mts, ...accs].sort((x: any, y: any) => Number(isDemoSrv(x)) - Number(isDemoSrv(y)));
  const candidates: string[] = ordered.map((r: any) => r.fx_session_id).filter(Boolean).slice(0, 5);
  for (const id of candidates) {
    try {
      const r = await fxGet(`/sessions/${encodeURIComponent(id)}/account`, {
        headers: { Authorization: `Bearer ${process.env.FXRELAYER_API_KEY}`, Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
      // A rate-limited probe says nothing about the session itself: a live
      // session that is merely throttled is trusted for this window.
      if (r.ok || r.status === 429) {
        boardSession = { id, at: Date.now() };
        return id;
      }
      console.log(`[boardSession] probe ${id.slice(0, 6)}… rejected: HTTP ${r.status}`);
    } catch (e: any) {
      console.log(`[boardSession] probe ${id.slice(0, 6)}… network error: ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  console.log(`[boardSession] no candidate answered (${candidates.length} probed) — refusing the board feed for five minutes`);
  boardSession = { id: null, at: Date.now() };
  return null;
}

// Re-open a board session from ANY stored credentials — the approved desk
// records first, then the linked trading accounts — so a flapping
// session-open endpoint does not take the whole feed down with it.
export async function ensureAnySession(base44: any): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
  const only = allowedLogins();
  const mtPage = await base44.asServiceRole.entities.MTAccessRequest.filter(
    { status: "approved", ...(only.length ? { mt5_login: { $in: only } } : {}) },
    { sort: "-session_synced_at", limit: 5 },
  );
  const mts = mtPage?.items ?? mtPage ?? [];
  // forceProbe: a session verified minutes ago may already be dead — the
  // board must never accept a stored id the broker cannot answer, or its
  // reads 404 in a loop on a corpse.
  const demoLast = (x: any, y: any) => Number(/demo/i.test(String(x?.mt5_server || ""))) - Number(/demo/i.test(String(y?.mt5_server || "")));
  for (const r of mts.filter((x: any) => x.mt5_password).sort(demoLast)) {
    const ensured = await ensureFxSession(base44, r, base44.asServiceRole.entities.MTAccessRequest, { forceProbe: true });
    if (ensured.ok) return ensured;
  }
  const accPage = await base44.asServiceRole.entities.FxAccount.filter(only.length ? { mt5_login: { $in: only } } : {}, { limit: 20 });
  const accs = accPage?.items ?? accPage ?? [];
  for (const a of accs.filter((x: any) => x.mt5_password && String(x.label || "") !== "LIVE TESTING").sort(demoLast)) {
    const ensured = await ensureFxSession(base44, a, base44.asServiceRole.entities.FxAccount, { forceProbe: true });
    if (ensured.ok) return ensured;
  }
  return { ok: false, error: "No live FXRelayer session — every stored session is dead and re-opening is failing" };
}

// A session was re-opened elsewhere: drop the cached id so the next read
// picks the fresh one up.
export function invalidateBoardSession(): void {
  boardSession = null;
}

// ── The instruments members have opened a chart on ───────────────────────────
// A member's chart marks the instrument it is showing, and the scheduled poll
// keeps the core board plus everything marked in the last quarter hour warm.
// The list is PERSISTED (one small row) as well as held in memory, because a
// function instance does not survive between runs: in memory alone, a pair a
// member opened stopped being fed the moment the instance that saw it ended —
// which is why EURUSD went a day without a price while its chart was open.
const requested = new Map<string, number>();
const REQUESTED_TTL_MS = 15 * 60 * 1000;
const REQUESTED_KEY = "chart_requested";
let requestedLoadedAt = 0;
const persistQueued = new Set<string>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistClient: any = null;

export function markRequested(symbol: string): void {
  if (!symbol) return;
  const s = String(symbol).trim();
  if (!s) return;
  requested.set(s, Date.now());
  if (persistClient && !persistQueued.has(s)) {
    persistQueued.add(s);
    if (!persistTimer) {
      // One write per handful of seconds, however many charts are opened.
      persistTimer = setTimeout(() => {
        persistTimer = null;
        flushRequested().catch(() => null);
      }, 4000);
    }
  }
}

async function flushRequested() {
  if (!persistClient || !persistQueued.size) return;
  const base44 = persistClient;
  persistQueued.clear();
  const payload: Record<string, number> = {};
  requested.forEach((at, s) => {
    if (Date.now() - at < REQUESTED_TTL_MS) payload[s] = at;
  });
  try {
    await base44.asServiceRole.entities.RuntimeCache.upsert(
      [{ key: REQUESTED_KEY, payload: JSON.stringify(payload), saved_at: new Date().toISOString() }],
      { key: "key" },
    );
  } catch {
    // The in-memory list still serves this instance; the next mark retries.
  }
}

// Load the persisted list into memory once a minute at most. A failed read
// leaves what memory already has — a chart is never un-requested by an error.
export async function hydrateRequested(base44: any): Promise<void> {
  persistClient = base44;
  if (requestedLoadedAt && Date.now() - requestedLoadedAt < 60 * 1000) return;
  requestedLoadedAt = Date.now();
  try {
    const page = await base44.asServiceRole.entities.RuntimeCache.filter(
      { key: REQUESTED_KEY },
      { limit: 1, fields: ["payload"] },
    );
    const row = (page?.items ?? page ?? [])[0];
    if (!row?.payload) return;
    const saved = JSON.parse(String(row.payload));
    const cutoff = Date.now() - REQUESTED_TTL_MS;
    Object.entries(saved || {}).forEach(([s, at]) => {
      const when = Number(at) || 0;
      if (when >= cutoff && !requested.has(s)) requested.set(s, when);
    });
  } catch {
    // Keep what memory holds.
  }
}

export function requestedSymbols(): string[] {
  const cutoff = Date.now() - REQUESTED_TTL_MS;
  const out: string[] = [];
  requested.forEach((at, s) => {
    if (at >= cutoff) out.push(s);
    else requested.delete(s);
  });
  return out;
}

// The same list, newest chart first. The live stream holds eight symbols at a
// time, so the one a member has open RIGHT NOW must be at its head — not behind
// whatever happened to be marked earlier in the quarter hour.
export function requestedSymbolsByRecency(): string[] {
  requestedSymbols();
  return Array.from(requested.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([s]) => s);
}