import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveFxSession } from '../../shared/fxrelayer/memberSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';

// The journal's account read, served almost entirely from the live feed's
// own snapshot. PnlCache already reads the account every second for the
// balance strip — re-calling the broker here would be a duplicate read
// competing with the feed for the same request budget.

// Inside this window the PnlCache snapshot IS the account answer.
const SNAPSHOT_FRESH_MS = 30000;

const pick = (v) => (v === null || v === undefined) ? null : v;

function accountFrom(row, sessionId) {
  return {
    session_id: sessionId ?? null,
    balance: pick(row?.balance),
    equity: pick(row?.equity),
    margin: pick(row?.margin),
    currency: pick(row?.currency)
  };
}

export default async function(req: Request): Promise<Response> {
  try {
    const body = await req.json().catch(() => ({}));
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // The snapshot key mirrors the resolver's own choice, worked out from the
    // member's records alone — no session probe, no upstream call: an active
    // linked account snapshots under its own id, a legacy member under 'main'.
    const activePage = await base44.asServiceRole.entities.FxAccount.filter(
      { owner_user_id: user.id, active: true },
      { sort: '-created_date', limit: 1 }
    );
    const active = (activePage?.items ?? activePage ?? [])[0] || null;
    const cacheKey = `pnl:${user.id}:${active?.id ?? 'main'}`;
    const readSnapshot = async () => {
      try {
        const page = await base44.asServiceRole.entities.PnlCache.filter({ key: cacheKey }, { limit: 1 });
        return (page?.items ?? page ?? [])[0] || null;
      } catch {
        return null;
      }
    };

    const snapshot = await readSnapshot();
    if (snapshot && Date.now() - Number(snapshot.synced_at || 0) < SNAPSHOT_FRESH_MS) {
      return Response.json(accountFrom(snapshot, null));
    }

    const resolved = await resolveFxSession(base44, body);
    if (resolved.error) {
      // The session is dead and could not be reopened right now — the last
      // known snapshot still stands in, labelled by its age, rather than
      // dropping the whole journal to sample data.
      if (snapshot) {
        return Response.json(accountFrom(snapshot, null));
      }
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const sessionId = resolved.sessionId;

    const apiKey = process.env.FXRELAYER_API_KEY;
    if (!apiKey) {
      return Response.json({ error: 'FXRELAYER_API_KEY is not configured' }, { status: 500 });
    }

    let payload = null;
    try {
      payload = await fxSessionFetch(sessionId, 'account', { retries: 1 });
    } catch (error: any) {
      // A throttled or failed broker read is not a reason to drop the journal
      // to sample data — the last known snapshot stands in, labelled by age.
      if (snapshot) {
        return Response.json(accountFrom(snapshot, sessionId));
      }
      return Response.json({ error: error?.message || `FXRelayer account request failed (${error?.status ?? 502})` }, { status: error?.status === 404 ? 404 : 502 });
    }
    const acct = payload?.data || payload;
    if (!acct || typeof acct !== 'object') {
      if (snapshot) {
        return Response.json(accountFrom(snapshot, sessionId));
      }
      return Response.json({ error: 'FXRelayer returned no account data' }, { status: 502 });
    }

    return Response.json({
      session_id: sessionId,
      balance: pick(acct.balance),
      equity: pick(acct.equity),
      margin: pick(acct.margin),
      currency: pick(acct.currency)
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}