import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';
import { computeAccountStats } from '../../shared/autocopier/stats.ts';

// Live stats and trade history for the member's DEDICATED autocopier MT5
// account, read straight from FXRelayer. Nothing here touches TradeJournal —
// autocopier trades are displayed in the Autocopier tab only.
//
// Two reads, deliberately separate:
//   { action: 'link' }  just the link itself — does this member have an account,
//                       and what state is it in. One small record read, no broker.
//   (no action)         the figures: account, closed trades, open positions.
//
// Keeping them apart is what makes a failed figures read cost nothing: the page
// knows it is linked from the first read, so a broker hiccup can never send the
// member back to the connect step.
const pick = (v) => (v === null || v === undefined ? null : v);

// The dashboard polls these stats every 15 seconds, and one poll costs three
// upstream reads (account + history + positions). Overlapping polls share one
// snapshot per session, re-read from the broker at most every 30 seconds.
const statsCache = new Map();
const STATS_CACHE_MS = 30000;

async function fxGet(sessionId, path) {
  return fxSessionFetch(sessionId, path, { retries: 1 });
}

// THE SET-UP LINK THIS CLIENT IS TOLD TO USE, answered with the link read the
// page already makes — no new call, no polling, nothing on the 15-second path.
// Their own group's sign-up code first (the link that belongs to their IB or
// group); the owner's default link only when they carry no group. One small read
// when a group answers, one when it does not — never both.
async function setupBlock(base44: any, user: any) {
  let groupId = user?.group_id || null;
  if (!groupId) {
    const reqs = await base44.asServiceRole.entities.MTAccessRequest
      .filter({ user_id: user.id }, { sort: '-created_date', limit: 3, fields: ['group_id'] })
      .catch(() => ({ items: [] }));
    const items = (reqs?.items ?? reqs ?? []) as any[];
    groupId = items.find((r) => r?.group_id)?.group_id || null;
  }
  if (groupId) {
    const group = await base44.asServiceRole.entities.Group
      .get(groupId)
      .catch(() => null);
    const code = group?.code ? String(group.code) : '';
    if (code) return { group_code: code, default_url: '' };
  }
  const page = await base44.asServiceRole.entities.OwnerSetting
    .filter({ key: 'autocopier_setup_url' }, { limit: 1 })
    .catch(() => ({ items: [] }));
  const fallback = (page?.items ?? page ?? [])[0]?.autocopier_setup_url || '';
  return { group_code: '', default_url: String(fallback) };
}

function sanitize(a) {
  return {
    id: a.id,
    label: a.label,
    mt5_server: a.mt5_server,
    mt5_login: a.mt5_login,
    risk_percent: a.risk_percent,
    status: a.status,
    session_error: a.session_error,
    session_synced_at: a.session_synced_at,
    synced_at: a.synced_at,
    balance: a.balance,
    equity: a.equity,
    currency: a.currency,
  };
}

export default async function(req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const page = await base44.asServiceRole.entities.AutoCopyAccount.filter(
      { owner_user_id: user.id },
      { sort: '-created_date', limit: 1 }
    );
    const account = (page?.items ?? page ?? [])[0];

    // The link read: no broker, no credentials, no figures. This is what tells
    // the page which view it is in — and, since the set-up checklist sits at the
    // top of that page, the one link the client is told to set up through.
    if (body?.action === 'link') {
      const setup = await setupBlock(base44, user);
      return Response.json({ linked: !!account, account: account ? sanitize(account) : null, setup });
    }
    if (!account) {
      return Response.json({ linked: false });
    }

    // Reopens the broker session from the stored credentials when it expired.
    const ensured = await ensureFxSession(base44, account, base44.asServiceRole.entities.AutoCopyAccount);
    if (!ensured.ok) {
      return Response.json({
        linked: true,
        account: sanitize(account),
        error: ensured.error,
        disconnected: true,
      });
    }
    const sessionId = ensured.sessionId;

    const cachedStats = statsCache.get(sessionId);
    if (cachedStats && Date.now() - cachedStats.at < STATS_CACHE_MS) {
      return Response.json(cachedStats.payload);
    }

    const [acctPayload, histPayload, posPayload] = await Promise.all([
      fxGet(sessionId, 'account').catch(() => null),
      fxGet(sessionId, 'history').catch(() => null),
      fxGet(sessionId, 'positions').catch(() => null)
    ]);

    const acct = acctPayload?.data || acctPayload || {};
    const deals = histPayload?.data?.history ?? histPayload?.data?.deals ?? histPayload?.history ?? histPayload?.deals;
    if (!Array.isArray(deals)) {
      return Response.json({ error: 'FXRelayer returned no history list' }, { status: 502 });
    }
    const balance = pick(acct.balance);
    const positions = posPayload?.data?.positions ?? null;

    // One account, one set of numbers — the same maths the challenge uses.
    const { stats, open, trades } = computeAccountStats({
      deals,
      positions,
      balance,
      riskPercent: pick(account.risk_percent),
      currency: pick(acct.currency),
    });
    stats.balance = balance;
    stats.equity = pick(acct.equity);

    const fresh = {
      ...sanitize(account),
      balance: balance ?? account.balance,
      equity: pick(acct.equity) ?? account.equity,
      currency: pick(acct.currency) ?? account.currency,
    };

    await base44.asServiceRole.entities.AutoCopyAccount.update(account.id, {
      synced_at: new Date().toISOString(),
      balance: balance ?? undefined,
      equity: pick(acct.equity) ?? undefined,
      currency: pick(acct.currency) ?? undefined,
      status: 'connected'
    }).catch(() => {});

    const respond = {
      linked: true,
      account: fresh,
      balance,
      equity: pick(acct.equity),
      floating_pnl: stats.floating_pnl,
      currency: pick(acct.currency) ?? account.currency ?? null,
      synced_at: new Date().toISOString(),
      stats,
      open,
      trades: trades.slice(0, 100)
    };
    if (statsCache.size > 100) statsCache.clear();
    statsCache.set(sessionId, { at: Date.now(), payload: respond });
    return Response.json(respond);
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}