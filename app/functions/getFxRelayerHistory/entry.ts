import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveFxSession } from '../../shared/fxrelayer/memberSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';

// The journal's trade history read, shared and lightly cached. Closed deals
// only change when a trade actually closes, so every journal load inside a
// minute shares one upstream read instead of each calling FXRelayer afresh
// — and a throttled broker read serves the last snapshot rather than
// dropping the journal to sample data.

// How long a stored history snapshot is served without re-reading the broker.
const HISTORY_FRESH_MS = 60000;
// Bound on what is stored per snapshot, so a long trading history never
// outgrows the record.
const MAX_DEALS = 400;

const pick = (v) => (v === null || v === undefined) ? null : v;

function historyFrom(payload, sessionId, syncedAt = null) {
  const deals = Array.isArray(payload?.deals) ? payload.deals : [];
  return {
    session_id: sessionId,
    count: deals.length,
    synced_at: syncedAt,
    deals
  };
}

// The snapshot is stored against the ACCOUNT, never the session id. Sessions are
// re-opened constantly and get a new id each time, so a session-keyed snapshot
// disappeared the moment its session expired — which is why a member whose
// re-open did not answer lost their whole trade history instead of seeing the
// copy already read for them.
async function snapshotKey(base44, user, body) {
  try {
    if (body?.account_id) return `history:own:acct:${body.account_id}`;
    if (!user) return null;
    const accPage = await base44.asServiceRole.entities.FxAccount.filter(
      { owner_user_id: user.id, active: true },
      { sort: '-created_date', limit: 1 }
    );
    const active = (accPage?.items ?? accPage ?? [])[0];
    if (active) return `history:own:acct:${active.id}`;
    const reqPage = await base44.asServiceRole.entities.MTAccessRequest.filter(
      { user_id: user.id, status: 'approved' },
      { sort: '-session_synced_at', limit: 1 }
    );
    const req = (reqPage?.items ?? reqPage ?? [])[0];
    if (req) return `history:own:req:${req.id}`;
    return null;
  } catch {
    return null;
  }
}

// A closed deal is immutable, so two snapshots for one account can only differ
// by what each read saw. The richer copy wins: a thin snapshot is a partial
// read, never a correction of a fuller one — which is how a one-deal read once
// replaced a member's whole history on screen.
const dealList = (row) => (Array.isArray(row?.payload?.deals) ? row.payload.deals : []);

async function ownSnapshot(base44, user, key) {
  const candidates = [];
  if (key) {
    try {
      const page = await base44.asServiceRole.entities.FxHistoryCache.filter({ key }, { limit: 1 });
      const row = (page?.items ?? page ?? [])[0];
      if (row) candidates.push(row);
    } catch {
      // fall through to the member's other snapshots
    }
  }
  if (user) {
    const linkedPage = await base44.asServiceRole.entities.FxAccount.filter(
      { owner_user_id: user.id },
      { limit: 2 }
    );
    const linked = linkedPage?.items ?? linkedPage ?? [];
    // Only with a single linked account is every snapshot this member holds
    // theirs — with several, nothing but the exact account copy may stand in.
    if (linked.length <= 1) {
      const histPage = await base44.asServiceRole.entities.FxHistoryCache.filter(
        { owner_user_id: user.id },
        { limit: 20 }
      );
      // A snapshot stored against ANOTHER account (for example one the member
      // deleted) is never this account's history, so it can't stand in for it.
      const mine = (histPage?.items ?? histPage ?? []).filter((r) => {
        const k = String(r?.key || '');
        return !k.startsWith('history:own:acct:') || k === key;
      });
      candidates.push(...mine);
    }
  }
  if (!candidates.length) return null;
  return candidates.sort((a, b) => {
    const diff = dealList(b).length - dealList(a).length;
    return diff !== 0 ? diff : Number(b?.synced_at || 0) - Number(a?.synced_at || 0);
  })[0];
}

// What is written back keeps every deal either copy held, so a short read can
// never make a trade vanish from the member's journal.
function mergeDeals(stored, fresh) {
  const keyOf = (d) => `${d?.ticket ?? ''}:${d?.time ?? ''}:${d?.entry ?? ''}:${d?.position_id ?? ''}`;
  const out = Array.isArray(fresh) ? [...fresh] : [];
  const seen = new Set(out.map(keyOf));
  for (const d of Array.isArray(stored) ? stored : []) {
    const k = keyOf(d);
    if (!seen.has(k)) {
      out.push(d);
      seen.add(k);
    }
  }
  return out.sort((a, b) => (Number(b?.time) || 0) - (Number(a?.time) || 0)).slice(0, MAX_DEALS);
}

export default async function(req: Request): Promise<Response> {
  try {
    const body = await req.json().catch(() => ({}));
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);

    // The stored copy that stands for this account, whatever session read it.
    const key = await snapshotKey(base44, user, body);
    const readCache = async (cacheKey) => {
      if (!cacheKey) return null;
      try {
        const page = await base44.asServiceRole.entities.FxHistoryCache.filter({ key: cacheKey }, { limit: 1 });
        return (page?.items ?? page ?? [])[0] || null;
      } catch {
        return null;
      }
    };

    // This account's snapshot — its own, or the one unambiguous copy it already
    // has from before snapshots were stored per account.
    let cached = await ownSnapshot(base44, user, key);

    // A snapshot read moments ago answers on its own, before the broker is
    // touched at all: no session probe, no re-open. A member's history opens
    // instantly, and the relay's slow session restore is paid at most once a
    // minute instead of on every load.
    if (cached && Date.now() - Number(cached.synced_at || 0) < HISTORY_FRESH_MS) {
      return Response.json(historyFrom(cached.payload, 'stored', cached.synced_at));
    }

    // With a stored copy in hand, the session restore gets a short window: a
    // relay that is slow or refusing to re-open must not hold the member's
    // history back. Whatever the restore does next still lands on the record.
    const resolved = cached
      ? await Promise.race([
          resolveFxSession(base44, body).catch((error: any) => ({
            error: error?.message || 'FXRelayer session could not be read',
            status: 502
          })),
          new Promise((settle) => setTimeout(() => settle({ error: 'FXRelayer session restore is slow', status: 504 }), 8000))
        ])
      : await resolveFxSession(base44, body);

    if (resolved.error) {
      // The broker could not be read right now (a dead session that would not
      // reopen, a refusal, a gateway error). The member's own stored history
      // still stands in, aged, rather than their trades disappearing.
      const own = cached || (await ownSnapshot(base44, user, null));
      if (own) {
        return Response.json(historyFrom(own.payload, 'stored', own.synced_at));
      }
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const sessionId = resolved.sessionId;
    const cacheKey = key || `history:${sessionId}`;
    if (!cached) cached = await readCache(cacheKey);

    const apiKey = process.env.FXRELAYER_API_KEY;
    if (!apiKey) {
      return Response.json({ error: 'FXRELAYER_API_KEY is not configured' }, { status: 500 });
    }

    let payload = null;
    try {
      payload = await fxSessionFetch(sessionId, 'history', { retries: 1 });
    } catch (error: any) {
      if (cached) {
        return Response.json(historyFrom(cached.payload, sessionId, cached.synced_at));
      }
      // Nothing stored for this account yet: the broker's own words are
      // passed on instead of a bare "could not be read".
      return Response.json({ error: error?.message || `FXRelayer history request failed (${error?.status ?? 502})` }, { status: error?.status === 404 ? 404 : 502 });
    }
    // FXRelayer wraps the result: { ok: true, data: { history: [...] } } —
    // fall back to a bare deals/history array if the wrapper is absent.
    const deals = payload?.data?.history ?? payload?.data?.deals ?? payload?.history ?? payload?.deals;
    if (!Array.isArray(deals)) {
      if (cached) {
        return Response.json(historyFrom(cached.payload, sessionId, cached.synced_at));
      }
      return Response.json({ error: 'FXRelayer returned no history list' }, { status: 502 });
    }

    const shaped = deals.slice(0, MAX_DEALS).map((d) => ({
      ticket: pick(d.ticket),
      symbol: pick(d.symbol),
      entry: pick(d.entry),
      type: pick(d.type),
      volume: pick(d.volume),
      price: pick(d.price),
      profit: pick(d.profit),
      commission: pick(d.commission),
      swap: pick(d.swap),
      position_id: pick(d.position_id),
      time: pick(d.time)
    }));

    // Share the read: this snapshot now answers every journal load for the
    // next minute, whatever called it.
    const row = {
      key: cacheKey,
      owner_user_id: user?.id || null,
      payload: { deals: mergeDeals(dealList(cached), shaped) },
      synced_at: Date.now()
    };
    await base44.asServiceRole.entities.FxHistoryCache.upsert([row], { key: 'key' }).catch(() => null);

    return Response.json(historyFrom(row.payload, sessionId, row.synced_at));
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}