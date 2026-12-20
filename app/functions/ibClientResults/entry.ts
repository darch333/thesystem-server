import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { resolveIbNetwork, clientOf } from '../../shared/ib/network.ts';
import { clientResults, resultsForClients, tagHowTaken, MAX_LIVE_PER_CALL } from '../../shared/ib/results.ts';
import { runPortalAction } from '../../shared/ib/portal.ts';
import { liveMembers } from '../../shared/ib/liveMembers.ts';

// ONE shared results read for the whole IB portal.
//
// For a given client it returns their real results — balance, equity, open
// trades, every closed trade as one row per position, money and pips, win rate
// and a daily series for the calendar — read live from that client's own linked
// MT5 account through the same read-only path Home uses.
//
// Who may ask, decided here on the server and nowhere else:
//   • the owner — any client;
//   • an IB — only a client inside their own network (their groups, and their
//     sub IBs' groups, downward);
//   • an admin or group lead — only a client in a group they own;
//   • everyone else — refused, with no data at all.
//
// Three shapes:
//   { user_id }        one client, read fully live (account, positions, history).
//   { user_ids: [...] } a page of clients: cache first, at most MAX_LIVE_PER_CALL
//                       broker reads three at a time, snapshots for the rest.
//   { action: 'network' } the whole network's per-client totals and daily
//                       profit — the board Trade History, Top Traders and Live
//                       Members all draw. It runs the portal's own read
//                       (shared/ib/portal.ts, action "history"), so those three
//                       screens and the dashboard can never disagree.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || '');

    if (action === 'network') {
      return await runPortalAction(svc, user, {
        action: 'history',
        scope: body?.scope,
        ...(body?.budget == null ? {} : { budget: body.budget }),
      });
    }

    const net = await resolveIbNetwork(svc, user);
    if (!net.ok) return Response.json({ error: net.error }, { status: net.status });

    // Live Members: the whole network in ONE bounded batch — balance, equity and
    // open positions only, held 30 seconds and shared by everyone on the same
    // scope. No history is read here.
    if (action === 'live_members') {
      const live = await liveMembers(svc, net, { refresh: body?.refresh === true });
      return Response.json({ ok: true, ...live });
    }

    // One client, read fully live.
    const oneId = body?.user_id ? String(body.user_id) : null;
    if (oneId) {
      const client = clientOf(net, oneId);
      if (!client) {
        return Response.json({ error: 'That client is not in your network.' }, { status: 403 });
      }
      const result = await clientResults(svc, client, {});
      await tagHowTaken(svc, String(oneId), result).catch(() => {});
      return Response.json({ ok: true, client: result });
    }

    // A page of clients: cache first, then a small number of live reads.
    const ids = Array.isArray(body?.user_ids) ? body.user_ids.map(String).filter(Boolean).slice(0, 24) : [];
    const clients = ids.length
      ? ids.map((id) => clientOf(net, id)).filter(Boolean)
      : net.clients.slice(0, 24);
    const results = await resultsForClients(svc, clients, {});
    return Response.json({
      ok: true,
      clients: results,
      live_budget: MAX_LIVE_PER_CALL,
      scoped_total: net.clients.length,
    });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not read those results' }, { status: 500 });
  }
}