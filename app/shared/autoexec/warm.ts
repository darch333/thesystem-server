// ── Auto execution: the warm caches ─────────────────────────────────────────
//
// A pass started by a NEW signal runs in its own invocation, so it shares no
// memory with the loop that is already watching prices. Everything that pass
// would otherwise have to go and fetch — the last price, the account's figures,
// the isolation verdict, the broker's symbol names — is kept in small cache rows
// by the background loop and read here in one go.
//
// Three rows, each a convenience and never a dependency:
//   autoexec:quotes   the latest price per instrument (written once a second)
//   autoexec:account  account figures, open count, guard verdict, symbol names
// Anything older than its own limit is ignored and the caller does the real
// read, exactly as it did before — so a stale or missing row can only ever cost
// time, never correctness.

import { QUOTE_WARM_MS, WARM_WRITE_MS, ACCOUNT_WARM_MS } from './config.ts';
import { resolveBrokerSymbol } from '../fxrelayer/symbolResolve.ts';

const QUOTES_KEY = 'autoexec:quotes';
const ACCOUNT_KEY = 'autoexec:account';

export interface WarmQuote {
  bid: number;
  ask: number;
  ts: number;
}

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

async function readRow(svc: any, key: string) {
  try {
    const page = await svc.entities.RuntimeCache.filter({ key }, { limit: 1 });
    return rowsOf(page)[0] || null;
  } catch {
    return null;
  }
}

async function writeRow(svc: any, key: string, payload: string) {
  try {
    const row = await readRow(svc, key);
    const body = { payload, saved_at: new Date().toISOString() };
    if (row?.id) await svc.entities.RuntimeCache.update(row.id, body);
    else await svc.entities.RuntimeCache.create({ key, ...body });
  } catch {
    /* a cache that cannot be written costs a broker read, nothing else */
  }
}

// ── Prices ──────────────────────────────────────────────────────────────────
let lastWrite = 0;

export async function saveWarmQuotes(svc: any, quotes: Map<string, WarmQuote>, force = false) {
  const now = Date.now();
  if (!force && now - lastWrite < WARM_WRITE_MS) return;
  const payload: Record<string, WarmQuote> = {};
  for (const [symbol, q] of quotes || []) {
    if (!symbol || !q) continue;
    const bid = Number(q.bid);
    const ask = Number(q.ask);
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) continue;
    payload[symbol] = { bid, ask, ts: Number(q.ts) || now };
  }
  if (!Object.keys(payload).length) return;
  lastWrite = now;
  await writeRow(svc, QUOTES_KEY, JSON.stringify(payload));
}

// Every instrument the stream last saw, with its own age. Nothing stale is
// returned at all, so a caller can never decide on an old price by mistake.
export async function readWarmQuotes(svc: any): Promise<Record<string, WarmQuote>> {
  const row = await readRow(svc, QUOTES_KEY);
  if (!row?.payload) return {};
  try {
    const all = JSON.parse(String(row.payload)) as Record<string, WarmQuote>;
    const now = Date.now();
    const fresh: Record<string, WarmQuote> = {};
    for (const [symbol, q] of Object.entries(all || {})) {
      const ts = Number(q?.ts) || 0;
      const bid = Number(q?.bid);
      const ask = Number(q?.ask);
      if (!symbol || !Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) continue;
      if (now - ts > QUOTE_WARM_MS) continue;
      fresh[symbol] = { bid, ask, ts };
    }
    return fresh;
  } catch {
    return {};
  }
}

// ── The account, its guard verdict, and the broker's symbol names ───────────
export interface WarmAccount {
  balance: number | null;
  equity: number | null;
  margin: number | null;
  free_margin: number | null;
  open_count: number;
  ts: number;
  // The isolation verdict (this login is not a member's account), kept here so a
  // new signal never waits on five member lists before it can be looked at.
  guard_ok: boolean | null;
  guard_at: number | null;
  guard_login: string | null;
  // Internal instrument → the broker's exact name, resolved once.
  symbols: Record<string, string>;
}

const EMPTY_ACCOUNT: WarmAccount = {
  balance: null,
  equity: null,
  margin: null,
  free_margin: null,
  open_count: 0,
  ts: 0,
  guard_ok: null,
  guard_at: null,
  guard_login: null,
  symbols: {},
};

// Merge-write: the loop refreshes the figures, a pass adds the guard verdict or
// a resolved symbol name, and neither wipes what the other wrote.
export async function saveWarmAccount(svc: any, patch: Partial<WarmAccount>) {
  const now = Date.now();
  const held = (await readRow(svc, ACCOUNT_KEY))?.payload;
  let base: WarmAccount = { ...EMPTY_ACCOUNT };
  if (held) {
    try {
      base = { ...EMPTY_ACCOUNT, ...(JSON.parse(String(held)) as WarmAccount) };
    } catch {
      /* a malformed row is simply replaced */
    }
  }
  const next: WarmAccount = { ...base, ...patch, ts: now, symbols: { ...(base.symbols || {}), ...(patch.symbols || {}) } };
  await writeRow(svc, ACCOUNT_KEY, JSON.stringify(next));
}

// The account figures only when they are fresh enough to judge a limit on.
export async function readWarmAccount(svc: any, maxAgeMs = ACCOUNT_WARM_MS): Promise<WarmAccount | null> {
  const row = await readRow(svc, ACCOUNT_KEY);
  if (!row?.payload) return null;
  try {
    const all = { ...EMPTY_ACCOUNT, ...(JSON.parse(String(row.payload)) as WarmAccount) };
    if (!Number.isFinite(Number(all.ts)) || Date.now() - Number(all.ts) > maxAgeMs) return null;
    return all;
  } catch {
    return null;
  }
}

// The isolation verdict, whatever its age — its own five-minute window is
// applied by the caller, so an old verdict is simply not trusted.
export async function readWarmGuard(svc: any): Promise<{ ok: boolean | null; at: number | null; login: string | null }> {
  const row = await readRow(svc, ACCOUNT_KEY);
  if (!row?.payload) return { ok: null, at: null, login: null };
  try {
    const all = { ...EMPTY_ACCOUNT, ...(JSON.parse(String(row.payload)) as WarmAccount) };
    return { ok: all.guard_ok ?? null, at: all.guard_at ?? null, login: all.guard_login ?? null };
  } catch {
    return { ok: null, at: null, login: null };
  }
}

export async function rememberSymbol(svc: any, internal: string, brokerSymbol: string) {
  const key = String(internal || '').toUpperCase();
  if (!key || !brokerSymbol) return;
  await saveWarmAccount(svc, { symbols: { [key]: String(brokerSymbol) } });
}

// Resolve a signal's instrument without reading the broker's 2,000-row symbol
// list on a cold instance: the name the loop already resolved is used, and the
// real resolver answers only when there is none to use.
export async function resolveSymbolFast(
  svc: any,
  internal: string,
  given?: string | null,
): Promise<any> {
  const key = String(internal || '').toUpperCase();
  // A name the signal already carries is checked against the broker's list by the
  // resolver itself, which holds that list in memory once read.
  if (given) return resolveBrokerSymbol(svc, key, { given });
  const row = await readRow(svc, ACCOUNT_KEY);
  if (row?.payload && key) {
    try {
      const held = JSON.parse(String(row.payload)) as WarmAccount;
      const known = held?.symbols?.[key];
      if (known) return { ok: true, brokerSymbol: String(known), klass: '', digits: null };
    } catch {
      /* fall through to the resolver */
    }
  }
  const resolved = await resolveBrokerSymbol(svc, key, { given: null });
  if (resolved?.ok && resolved.brokerSymbol) void rememberSymbol(svc, key, resolved.brokerSymbol);
  return resolved;
}