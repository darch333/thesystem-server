// ── Live Members: the one screen that reads live broker data ────────────────
//
// Every other IB screen is answered from the store. This one is about who is
// holding what right now, so it does read the broker — but only the three things
// that move: balance, equity and the open positions. No account history is ever
// asked for here.
//
// Its cost is bounded and shared:
//   • at most LIVE_CAP online clients are read per call, six at a time;
//   • the answer is held for 30 seconds in one cache row PER SCOPE, so a screen
//     opened by several people in the same minute costs one round of reads;
//   • a client whose stored session does not answer is reported as "Last known"
//     with the figure the store holds, never as a live number and never as zero.
//
// Nothing here opens, re-opens, rebinds or closes a session.

import { fxSessionFetch } from '../fxrelayer/fxFetch.ts';
import { sessionsFor } from './results.ts';
import { storedInputs, storedResultFor } from './storedResults.ts';
import { nameOf } from './network.ts';

export const LIVE_TTL_MS = 30_000;
export const LIVE_CAP = 24;
const CONCURRENCY = 6;

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const side = (t: any) => (t === 0 || t === '0' ? 'buy' : t === 1 || t === '1' ? 'sell' : null);
const isoFromSeconds = (v: any) => (num(v) != null ? new Date(Number(v) * 1000).toISOString() : null);

// One scope's cache key: an IB's own network never receives another network's
// rows, because the key is built from the groups in scope.
function scopeKey(net: any) {
  const ids = (net.groupIds || []).map(str).sort().join(',');
  let h = 5381;
  for (let i = 0; i < ids.length; i += 1) h = ((h * 33) ^ ids.charCodeAt(i)) >>> 0;
  return `ib:live:${(net.groupIds || []).length}:${h.toString(36)}`;
}

async function tryRead(sessionId: string, path: string) {
  try {
    const payload = await fxSessionFetch(sessionId, path, { retries: 0, timeoutMs: 6000 });
    return { ok: true as const, payload };
  } catch (error: any) {
    return { ok: false as const, status: Number(error?.status) || 502 };
  }
}

async function readOne(client: any, session: any, fallback: any) {
  const base = {
    user_id: str(client.user_id),
    name: client.name || nameOf(client),
    group_name: client.group_name || null,
    online: client.online === true,
    currency: fallback?.currency || null,
    balance: fallback?.balance ?? null,
    equity: fallback?.equity ?? null,
    floating_pnl: null as number | null,
    open_count: 0,
    open: [] as any[],
    connection: 'unreachable',
    as_of: fallback?.updated_at || null,
    last_known: true,
  };
  if (!session?.sessionId) return { ...base, connection: 'no_account' };

  const account = await tryRead(session.sessionId, 'account');
  if (!account.ok) {
    // The store's figure stands in, and it is labelled by its age.
    return { ...base, connection: account.status === 404 ? 'expired' : 'unreachable' };
  }
  const acct = account.payload?.data || account.payload || {};
  const posRead = await tryRead(session.sessionId, 'positions');
  const positions = Array.isArray(posRead.ok ? posRead.payload?.data?.positions : null)
    ? posRead.payload.data.positions
    : [];
  const open = positions.map((p: any) => ({
    ticket: p?.ticket != null ? String(p.ticket) : null,
    symbol: str(p?.symbol),
    direction: side(p?.type),
    volume: num(p?.volume),
    profit: num(p?.profit),
    opened_at: isoFromSeconds(p?.open_time ?? p?.time),
  }));
  return {
    ...base,
    currency: acct.currency || fallback?.currency || null,
    balance: num(acct.balance),
    equity: num(acct.equity),
    floating_pnl: open.reduce((s, p) => s + (num(p.profit) || 0), 0) || null,
    open_count: open.length,
    open,
    connection: 'connected',
    as_of: new Date().toISOString(),
    last_known: false,
  };
}

export async function liveMembers(svc: any, net: any, opts: { refresh?: boolean } = {}) {
  const key = scopeKey(net);
  const online = (net.clients || []).filter((c: any) => c.online);

  if (!opts.refresh) {
    const held = await svc.entities.RuntimeCache.filter({ key }, { limit: 1 }).catch(() => ({ items: [] }));
    const row = (Array.isArray(held) ? held : held?.items || [])[0];
    if (row?.payload) {
      try {
        const parsed = JSON.parse(String(row.payload));
        if (Date.now() - Number(parsed?.at || 0) < LIVE_TTL_MS) {
          return { ...parsed.data, cached: true };
        }
      } catch {
        // a malformed row simply falls through to a fresh read
      }
    }
  }

  const targets = online.slice(0, LIVE_CAP);
  const ids = targets.map((c: any) => str(c.user_id));
  const [sessions, inputs] = await Promise.all([
    ids.length ? sessionsFor(svc, ids) : Promise.resolve({}),
    storedInputs(svc, ids),
  ]);

  const rows: any[] = [];
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const chunk = targets.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(
      chunk.map((client: any) => {
        const uid = str(client.user_id);
        const fallback = storedResultFor(client, inputs.states[uid], inputs.pnl[uid]);
        return readOne(client, sessions[uid], fallback);
      }),
    );
    rows.push(...settled);
  }

  const data = {
    ok: true,
    clients: rows,
    online_count: online.length,
    read_count: rows.filter((r) => r.connection === 'connected').length,
    cap: LIVE_CAP,
    updated_at: new Date().toISOString(),
  };

  await svc.entities.RuntimeCache
    .upsert([{ key, payload: JSON.stringify({ at: Date.now(), data }), saved_at: new Date().toISOString() }], { key: 'key' })
    .catch(() => null);

  return { ...data, cached: false };
}