import { ibRows, networkIdsFrom, checkMark, clearIbCache } from '../access/ibnetwork.ts';
import { planIbLinks } from './linkRepair.ts';
import { isOwnerId, OWNER_USER_ID } from '../access/owner.ts';
import { writeAudit } from '../audit/log.ts';
import { resolveIbNetwork, nameOf } from './network.ts';
import { rollupFromResults, MAX_LIVE_PER_CALL } from './results.ts';
import { storedInputs, storedResultsForClients } from './storedResults.ts';
import { liveMembers } from './liveMembers.ts';
import { boardFor, mineClientRows } from './board.ts';
import { readStates } from './history.ts';
import { readCapitalRows } from './capital.ts';
import { readCapitalStates, capitalStatusCounts } from './capitalSync.ts';
import { read, isBusyError, forget, forgetShared } from '../db/read.ts';
import { matchByCode } from '../groups/codeMatch.ts';
import { backfillClientDetails } from '../groups/clientRequests.ts';
import { planAddMember } from './addMember.ts';
import { buildTree, treeTotals } from './tree.ts';
import { grantClientAccess, revokeClientAccess } from '../access/grant.ts';
import { clientDetails, withDetails } from '../mtaccess/connmap.ts';

// One call of the board reads this many clients at most; the rest come from the
// shared 60-second cache, so a refresh walks the whole board.
const NETWORK_LIVE_BUDGET = 18;

// A caller-supplied read budget is only ever allowed to make a call CHEAPER.
// The health check uses it to exercise a whole person's portal without spending
// the broker reads a real screen is given; nobody can raise their own budget.
function budgetOf(body: any, ceiling: number): number | null {
  const raw = Number(body?.budget);
  if (!Number.isFinite(raw) || raw < 0) return null;
  return Math.min(Math.floor(raw), ceiling);
}

// The IB portal's one data source, scoped on the server for every action.
//
// An IB sees their own network: their groups, every sub IB below them and the
// members in those groups — never upward, never sideways. An admin or group
// lead sees only the groups they own; the owner sees everything.
//
// It takes the caller explicitly (svc + user) rather than a Request, so the very
// same code path can be run for one named person by the Portal Health check —
// the proof an administrator reads is the portal's own logic, not a copy of it.
const nameOfUser = nameOf;
const str = (v: any) => (v === null || v === undefined ? '' : String(v));

export async function runPortalAction(svc: any, user: any, body: any): Promise<Response> {
  try {
    if (!user?.id) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    // `refresh: true` is sent by the screen straight after a write — a group just
    // created, a client just accepted, a code just added — so the 60-second shared
    // read cache is dropped for this call and the change is on screen at once
    // instead of on the next minute. Nothing else ever passes it.
    if (body?.refresh === true) {
      forget(svc, 'ib:');
      forgetShared('ib:');
    }

    const net = await resolveIbNetwork(svc, user);
    if (!net.ok) return Response.json({ error: net.error }, { status: net.status });

    const action = String(body?.action || 'dashboard');
    const groupName: Record<string, string> = Object.fromEntries(net.groups.map((g: any) => [g.id, g.name]));

    // ── Client requests, by WHO owns the group ──────────────────────────────
    const ownedGroupIds = net.groups
      .filter((g: any) => String(g.owner_user_id || '') === String(user.id))
      .map((g: any) => g.id);
    const groupFor = (id: any) => net.groups.find((g: any) => String(g.id) === String(id)) || null;

    // Read once per call, and only by the screens that show requests: three
    // entity reads on EVERY action is what exhausted the app's read limit, and
    // the limit is what made a real IB look like a stranger to their own portal.
    let requestCache: any = null;
    const loadRequests = async () => {
      if (requestCache) return requestCache;
      // The owner and every admin hold everyone's requests; an IB holds their own.
      const requestPool = net.seesAll ? net.groupIds : ownedGroupIds;
      const requestPage = requestPool.length
        ? await read(
            () => svc.entities.ClientRequest.filter({ group_id: { $in: requestPool } }, { sort: '-created_date', limit: 300 }),
            { label: 'The client requests' },
          )
        : { items: [] };
      // A member whose MT5 access is already approved has been accepted: the join
      // they came in on is settled, so it must never sit in Waiting again however
      // it was approved — from this portal or from Admin Control.
      const approvedPage = await read(
        () => svc.entities.MTAccessRequest.filter({ status: 'approved' }, { limit: 500 }),
        { label: 'The approved access list' },
      );
      const approvedBy = new Map<string, Set<string>>();
      for (const a of approvedPage?.items || []) {
        if (!a?.user_id) continue;
        const key = String(a.user_id);
        const set = approvedBy.get(key) || new Set<string>();
        if (a.group_id) set.add(String(a.group_id));
        approvedBy.set(key, set);
      }
      const acceptedAlready = (uid: any, gid: any) => {
        const set = approvedBy.get(String(uid || ''));
        if (!set) return false;
        return set.size === 0 || set.has(String(gid || ''));
      };
      const requestRows = await backfillClientDetails(svc, requestPage?.items || []);
      const allRequests = requestRows.map((r: any) => {
        const group = groupFor(r.group_id);
        const member = net.usersById[String(r.user_id || '')] || null;
        const ownerId = group?.owner_user_id ? String(group.owner_user_id) : null;
        return {
          id: r.id,
          user_id: r.user_id || null,
          name: r.name || nameOf(member),
          email: r.email || member?.email || '',
          phone: r.phone || '',
          mt5_login: r.mt5_login || '',
          mt5_server: r.mt5_server || '',
          access_code: r.access_code || '',
          group_id: r.group_id || null,
          group_name: r.group_name || groupName[r.group_id] || group?.name || null,
          group_owner_id: ownerId,
          group_owner_name: ownerId ? nameOf(net.usersById[ownerId]) : null,
          ownerless: !ownerId,
          mine: ownedGroupIds.includes(String(r.group_id)),
          status: r.status === 'accepted' || acceptedAlready(r.user_id, r.group_id) ? 'accepted' : r.status || 'new',
          at: r.at || r.created_date || null,
        };
      });
      // The connection state each client's MT5 details are in, from the one
      // stored verdict — so the Waiting list says who has bad details before an
      // IB accepts them. Skipped entirely on the health sweep, which must stay
      // inside its own read budget.
      const requestDetails = body?.health === true
        ? {}
        : await clientDetails(svc, allRequests.map((r) => String(r.user_id || '')), net.usersById);
      for (const r of allRequests) {
        const d = requestDetails[String(r.user_id || '')];
        if (!d) continue;
        r.connection = d.connection;
        r.connection_label = d.connection_label;
        r.connection_reason = d.connection_reason;
        r.phone = r.phone || d.phone;
        r.mt5_login = r.mt5_login || d.mt5_login;
        r.mt5_server = r.mt5_server || d.mt5_server;
        r.access_code = r.access_code || d.access_code;
        r.email = r.email || d.email;
      }
      const requests = allRequests.filter((r) => r.mine);
      const otherRequests = allRequests.filter((r) => !r.mine);

      // ── A row whose proof says accepted is written back as accepted ────────
      // Accepting a client normally records it on the request. One accepted
      // through the MT5 board before their join was recorded (or through any path
      // that settles the member without touching this row) left the row reading
      // `new` for ever: it showed as accepted here while every screen that counts
      // by status — and the Waiting list of any older read — still counted it as
      // waiting. Writing the proven status back makes the record agree with what
      // the portal says, so a client can never be both accepted and waiting.
      // Never on the health sweep: a probe changes nothing.
      if (body?.health !== true) {
        const stale = requestRows.filter((raw: any) => {
          const shown = allRequests.find((x: any) => x.id === raw.id);
          return shown?.status === 'accepted' && String(raw.status || '') !== 'accepted';
        });
        await Promise.all(
          stale.slice(0, 40).map((raw: any) =>
            svc.entities.ClientRequest.update(raw.id, { status: 'accepted' }).catch(() => null),
          ),
        );
      }

      requestCache = {
        allRequests,
        requests,
        otherRequests,
        pending: requests.filter((r) => r.status === 'new'),
        pendingOther: otherRequests.filter((r) => r.status === 'new'),
      };
      return requestCache;
    };

    const groupCounts: Record<string, number> = {};
    for (const c of net.clients) groupCounts[c.group_id] = (groupCounts[c.group_id] || 0) + 1;
    // ── The Mine tab's own group list ───────────────────────────────────────
    // Only the caller's groups, and each counted to the caller: the groups they
    // hold, plus any group holding a client attributed to them (an IB's client
    // who sits in another group is still counted on that group's line, to that
    // IB). A group belonging to somebody else, holding somebody else's clients,
    // never appears here.
    const myClientIds = new Set(net.mine_client_ids || []);
    const myClients = net.clients.filter((c: any) => myClientIds.has(String(c.user_id)));
    const myGroupCounts: Record<string, number> = {};
    for (const c of myClients) myGroupCounts[c.group_id] = (myGroupCounts[c.group_id] || 0) + 1;
    const ownGroupIds = new Set(net.mine_group_ids || []);
    const groupsShaped = net.groups
      .filter((g: any) => ownGroupIds.has(String(g.id)) || (myGroupCounts[g.id] || 0) > 0)
      .map((g: any) => ({
        id: g.id,
        name: g.name,
        code: g.code || '',
        extra_codes: Array.isArray(g.extra_codes) ? g.extra_codes : [],
        active: g.active !== false,
        owner_name: g.owner_name || null,
        members: myGroupCounts[g.id] || 0,
      }));

    const report = {
      unresolved: net.unresolved.slice(0, 60),
      repairable: net.repairable.length,
      ownerless: net.ownerless,
    };

    // ── Dashboard ────────────────────────────────────────────────────────────
    if (action === 'dashboard') {
      const wanted = String(body?.scope || 'mine');
      if (wanted === 'all' && !net.seesAll) {
        return Response.json({ error: "Everyone's figures belong to the owner and admins." }, { status: 403 });
      }

      const { allRequests, pendingOther } = await loadRequests();
      const budget = budgetOf(body, net.seesAll ? 30 : 24);
      const board = await boardFor(svc, net, user, {
        requests: allRequests,
        ...(budget == null ? {} : { budget }),
      });
      const lean = (b: any) => (b ? { ...b, positions: [], positions_total: b.positions_total } : null);
      const block = wanted === 'all' && board.all ? board.all : board.mine;

      return Response.json({
        ok: true,
        me: { name: nameOfUser(user), is_ib: net.isIb, is_owner: net.isOwner, is_admin: net.isAdmin, sees_all: net.seesAll },
        can_tab: net.seesAll,
        can_add: net.isIb || net.isAdmin || net.isOwner,
        // The Mine tab's own group list (the caller's groups, counted to the
        // caller), and every sub IB with the clients attributed to them — the
        // drop-down under their name and the totals line beside it.
        groups: groupsShaped,
        sub_ib_list: net.subIbs.map((s: any) => ({
          user_id: s.user_id,
          name: s.name,
          clients: mineClientRows(net, [], s.user_id).length,
        })),
        mine_direct: myClients.length,
        people: networkIdsFrom(board.rows || [], String(user.id))
          .slice(1)
          .filter((id: string) => Boolean(net.usersById[id]))
          .map((id: string) => ({
            user_id: id,
            name: nameOfUser(net.usersById[id]),
            email: net.usersById[id]?.email || '',
          })),
        scope: block.scope,
        block: lean(block),
        scopes: { mine: lean(board.mine), all: lean(board.all) },
        pending: board.mine.pending,
        pending_other: net.seesAll ? pendingOther.length : 0,
        report,
        updated_at: block.updated_at,
      });
    }

    // ── The whole board for Trade History, Top Traders and Live Members ──────
    // Exactly what the dashboard reads, in the shape those three screens draw:
    // one shared read, so a figure here is the figure everywhere. "Everyone's"
    // is the owner's alone, refused here for everybody else.
    if (action === 'history') {
      const wanted = String(body?.scope || 'mine');
      if (wanted === 'all' && !net.seesAll) {
        return Response.json({ error: "Everyone's figures belong to the owner and admins." }, { status: 403 });
      }
      const { allRequests } = await loadRequests();
      const budget = budgetOf(body, net.seesAll ? 30 : 24);
      const board = await boardFor(svc, net, user, {
        requests: allRequests,
        ...(budget == null ? {} : { budget }),
      });
      const block = wanted === 'all' && board.all ? board.all : board.mine;
      const details = body?.health === true
        ? {}
        : await clientDetails(svc, (block.client_index || []).map((c: any) => String(c.user_id)), net.usersById);
      return Response.json({
        ok: true,
        ...block,
        clients: withDetails(block.client_index, details),
        can_tab: net.seesAll,
      });
    }

    // ── Withdrawals: every client's deposits and withdrawals, from the store ──
    // Read from the permanent per-entry store, never from the broker: the same
    // history pass that stores a client's positions stores their balance entries
    // too, so this screen adds no broker read at all. Scoped exactly like Trade
    // History: an IB sees their own network downward, the owner may ask for
    // Everyone's, and everybody else asking for it is refused here.
    if (action === 'withdrawals') {
      const wanted = String(body?.scope || 'mine');
      if (wanted === 'all' && !net.seesAll) {
        return Response.json({ error: "Everyone's withdrawals belong to the owner and admins." }, { status: 403 });
      }
      let pool = net.clients;
      if (wanted === 'mine') pool = mineClientRows(net, await ibRows(svc), user.id);
      const ids = pool.map((c: any) => String(c.user_id));
      const [movements, states] = await Promise.all([
        readCapitalRows(svc, ids, 2000).catch(() => []),
        readCapitalStates(svc, ids).catch(() => ({})),
      ]);
      const byId: Record<string, any> = Object.fromEntries(pool.map((c: any) => [String(c.user_id), c]));
      // One row per stored entry, newest first, each carrying the client it
      // belongs to — so a row reads on its own, in the table and on a phone.
      const rows = movements.map((r: any) => {
        const c = byId[String(r.user_id)] || {};
        return {
          user_id: String(r.user_id),
          client: c.name || 'Member',
          email: c.email || '',
          phone: c.phone || '',
          group_name: c.group_name || null,
          mt5_login: str(r.account_login) || str(c.mt5_login) || '',
          mt5_server: str(c.mt5_server) || '',
          kind: r.kind === 'deposit' ? 'deposit' : 'withdrawal',
          amount: Number(r.amount) || 0,
          currency: r.currency || null,
          moved_at: r.moved_at || null,
          label: r.entry_label || null,
        };
      });
      // Every client's own capital status, from the store the backfill job fills:
      // complete (and the date it reaches back to), partial (and how far back),
      // waiting for the broker (with the last attempt) or never read. An empty tab
      // is therefore always explained, and a waiting client is never shown as zero.
      const coverage = pool.map((c: any) => {
        const st = states[String(c.user_id)] || null;
        const stored = rows.filter((r) => r.user_id === String(c.user_id)).length;
        const status = !st
          ? 'none'
          : st.status === 'complete' || st.complete === true
            ? 'complete'
            : st.status === 'partial'
              ? 'partial'
              : 'waiting';
        return {
          user_id: String(c.user_id),
          name: c.name || 'Member',
          group_name: c.group_name || null,
          status,
          rows: stored,
          reach: st?.earliest_moved_at || null,
          as_of: st?.last_ok_at || null,
          tried_at: st?.last_try_at || null,
          error: st?.last_error || null,
        };
      });
      const statusCounts = capitalStatusCounts(states, ids);
      return Response.json({
        ok: true,
        scope: wanted,
        can_tab: net.seesAll,
        clients: pool.map((c: any) => ({
          user_id: String(c.user_id),
          name: c.name || 'Member',
          email: c.email || '',
          phone: c.phone || '',
          group_name: c.group_name || null,
          mt5_login: c.mt5_login || '',
          mt5_server: c.mt5_server || '',
        })),
        rows,
        // The counts at the top of the tab: how many clients are fully backdated,
        // partway, waiting for the broker, or not read yet.
        counts: statusCounts,
        coverage: { total: pool.length, ...statusCounts },
        client_coverage: coverage,
        updated_at: new Date().toISOString(),
      });
    }

    if (action === 'requests') {
      const scope = String(body?.scope || 'mine');
      if (scope === 'all' && !net.seesAll) {
        return Response.json({ error: 'Only the owner and admins may read every request.' }, { status: 403 });
      }
      const status = String(body?.status || 'new');
      const { requests, otherRequests, pending, pendingOther } = await loadRequests();
      const base = scope === 'all' ? otherRequests : requests;
      const list = status === 'accepted' ? base.filter((r) => r.status === 'accepted') : base.filter((r) => r.status === 'new');
      return Response.json({
        ok: true,
        scope,
        status,
        requests: list,
        pending: list.filter((r) => r.status === 'new').length,
        counts: {
          pending: base.filter((r) => r.status === 'new').length,
          accepted: base.filter((r) => r.status === 'accepted').length,
        },
        mine_pending: pending.length,
        other_pending: net.seesAll ? pendingOther.length : 0,
        unresolved: report.unresolved,
        ownerless: report.ownerless,
      });
    }

    // ── A page of clients, with their real results ───────────────────────────
    if (action === 'clients') {
      const q = String(body?.q || '').trim().toLowerCase();
      const limit = Math.min(Math.max(Number(body?.limit) || 12, 1), 24);
      const offset = Math.max(Number(body?.offset) || 0, 0);
      const wanted = String(body?.scope || 'mine');
      if (wanted === 'all' && !net.seesAll) {
        return Response.json({ error: "Everyone's clients belong to the owner and admins." }, { status: 403 });
      }
      let pool = net.clients;
      // Mine is the caller's own clients by the one rule. `sub:<id>` is one sub
      // IB's own clients — refused unless that IB really sits below this caller,
      // so a drop-down can never be used to read somebody else's list.
      const subOf = wanted.startsWith('sub:') ? wanted.slice(4) : '';
      if (subOf) {
        const allowed = (net.subIbs || []).some((s: any) => String(s.user_id) === subOf);
        if (!allowed) return Response.json({ error: 'Forbidden' }, { status: 403 });
        pool = mineClientRows(net, await ibRows(svc), subOf);
      } else if (wanted === 'mine') {
        pool = mineClientRows(net, await ibRows(svc), user.id);
      }
      const matched = q
        ? pool.filter((c) => `${c.name} ${c.email} ${c.group_name || ''} ${c.phone || ''} ${c.mt5_login || ''}`.toLowerCase().includes(q))
        : pool;
      matched.sort((a, b) => a.name.localeCompare(b.name));
      const page = matched.slice(offset, offset + limit);
      // A list of clients is answered from the store — no broker call per client.
      const { states: pageStates, pnl: pagePnl } = await storedInputs(
        svc,
        page.map((c: any) => String(c.user_id)),
      );
      const results = storedResultsForClients(page, pageStates, pagePnl);
      const byId: Record<string, any> = Object.fromEntries(results.map((r: any) => [r.user_id, r]));
      // The details Admin Control shows for a client, from the records that hold
      // them — so this list never shows a client with a blank phone or account.
      const details = body?.health === true
        ? {}
        : await clientDetails(svc, page.map((c: any) => String(c.user_id)), net.usersById);
      return Response.json({
        ok: true,
        clients: withDetails(page.map((c) => ({
          ...c,
          results: byId[c.user_id] || null,
        })), details),
        total: matched.length,
        next_offset: offset + page.length,
        live_budget: MAX_LIVE_PER_CALL,
        // Who in this network still has to enter a group code, so the list can
        // show the count and the tag. Scoped here, on the server.
        needs_code: net.needsCode.length,
        needs_code_list: net.needsCode,
      });
    }

    // ── Live Members: the only screen that reads live broker data ────────────
    // Balance, equity and open positions only, one bounded batch for the whole
    // network, held 30 seconds and shared by every viewer of the same scope.
    if (action === 'live_members') {
      const live = await liveMembers(svc, net, { refresh: body?.refresh === true });
      return Response.json({ ok: true, ...live });
    }

    // ── Sub IBs ──────────────────────────────────────────────────────────────
    if (action === 'sub_ibs') {
      const rows = await ibRows(svc);
      // Each sub IB's figures are the sum of their clients' STORED results, so
      // this card costs the same however many clients sit below it.
      const subInputs = await storedInputs(svc, net.clients.map((c: any) => String(c.user_id)));
      const results = storedResultsForClients(net.clients, subInputs.states, subInputs.pnl);
      const rollup = rollupFromResults(results);
      const subs = net.mySubIbs.map((sub: any) => {
        const ids = networkIdsFrom(rows, sub.user_id);
        const subGroups = net.groups.filter((g: any) => ids.includes(String(g.owner_user_id || '')));
        // A sub IB's clients are counted by ATTRIBUTION (the join row that names
        // them), not by which group they happen to sit in — the same rule their
        // own portal uses. A sub IB whose clients sit in the parent's group
        // therefore shows their real count here, and not zero.
        const subClients = mineClientRows(net, rows, sub.user_id);
        const subClientCounts: Record<string, number> = {};
        for (const c of subClients) subClientCounts[c.group_id] = (subClientCounts[c.group_id] || 0) + 1;
        const rowsOut = subClients.map((c) => ({
          user_id: c.user_id,
          name: c.name,
          email: c.email || '',
          group_name: c.group_name,
          online: c.online,
          profit_week: rollup.per_client[c.user_id]?.profit_week ?? null,
          profit_all: rollup.per_client[c.user_id]?.profit_all ?? null,
          balance: rollup.per_client[c.user_id]?.balance ?? null,
        }));
        return {
          ...sub,
          groups: subGroups.length,
          groups_detail: subGroups.map((g: any) => ({
            id: g.id,
            name: g.name,
            code: g.code || '',
            extra_codes: g.extra_codes || [],
            active: g.active !== false,
            members: groupCounts[g.id] || 0,
          })),
          group_names: subGroups.map((g: any) => g.name),
          clients: subClients.length,
          clients_list: rowsOut,
          online: rowsOut.filter((c) => c.online).length,
          deeper: Math.max(0, ids.length - 1),
          profit_week: rowsOut.reduce((s, c) => s + (c.profit_week || 0), 0),
        };
      });
      return Response.json({
        ok: true,
        sub_ibs: subs,
        can_create: net.isIb || net.isAdmin || net.isOwner,
        is_owner: net.isOwner,
      });
    }

    // ── The network's groups, with the codes that fill them ──────────────────
    if (action === 'groups') {
      const rows = await ibRows(svc);
      const people = networkIdsFrom(rows, String(user.id))
        .slice(1)
        .filter((id: string) => Boolean(net.usersById[id]))
        .map((id: string) => ({
          user_id: id,
          name: nameOfUser(net.usersById[id]),
          email: net.usersById[id]?.email || '',
        }));
      return Response.json({
        ok: true,
        is_owner: net.isOwner,
        is_ib: net.isIb,
        me: { user_id: String(user.id), name: nameOfUser(user) },
        groups: net.groups.map((g: any) => ({
          id: g.id,
          name: g.name,
          code: g.code || '',
          extra_codes: g.extra_codes || [],
          active: g.active !== false,
          owner_user_id: g.owner_user_id || null,
          owner_name: g.owner_name || null,
          ownerless: !g.owner_user_id,
          mine: String(g.owner_user_id || '') === String(user.id),
          members: groupCounts[g.id] || 0,
        })),
        people,
      });
    }

    // ── The network as a tree ────────────────────────────────────────────────
    //
    // Two scopes, and they never mix:
    //   mine — the caller's own line only: their own clients, their sub IBs and
    //          those sub IBs' clients, nested by the parent link. Nothing from
    //          another IB's branch can reach it, because it is built from who is
    //          attributed to whom rather than from the platform's group list.
    //   all  — the whole board, for the Everyone's tab, and only for a caller
    //          who may read it (the owner, and every admin).
    if (action === 'tree') {
      const rows = await ibRows(svc);
      const scope = String(body?.scope || 'mine') === 'all' && net.seesAll ? 'all' : 'mine';
      // One read for every client's stored profit, so a client row carries their
      // real all-time figure rather than a blank beside their name.
      const states = await readStates(svc, net.clients.map((c: any) => c.user_id));
      // The tree draws a client's whole record, so it is given the details every
      // other screen shows — read once, for this person's own network only.
      const treeDetails = body?.health === true
        ? {}
        : await clientDetails(svc, net.clients.map((c: any) => String(c.user_id)), net.usersById);
      const nodes = buildTree({
        rows,
        viewerId: String(user.id),
        isOwner: net.seesAll,
        scope,
        groups: net.groups,
        clients: withDetails(net.clients, treeDetails),
        usersById: net.usersById,
        states,
      });
      const flat: any[] = [];
      const walk = (list: any[]) => list.forEach((n: any) => { flat.push(n); walk(n.children || []); });
      walk(nodes);
      const below = flat.filter((n: any) => n.user_id !== String(user.id));
      // The totals line, from the one membership rule — the same figure the
      // dashboard and the client list print for the same person.
      const totals = treeTotals({ rows, groups: net.groups, clients: net.clients, viewerId: String(user.id) });
      return Response.json({
        ok: true,
        scope,
        label: scope === 'all' ? 'Platform IB tree' : 'Your network tree',
        can_create: net.isIb || net.isAdmin || net.isOwner,
        can_tab: net.seesAll,
        viewer_id: String(user.id),
        // The first box, exactly as the tree draws it: the person reading it.
        top: nodes[0]?.name || '',
        me: { user_id: String(user.id), name: nameOfUser(user), email: user.email || '' },
        nodes,
        totals: {
          // Mine: direct N, my sub IBs' clients M, total N+M.
          direct: totals.direct,
          sub_clients: totals.sub_clients,
          total: totals.total,
          sub_ibs: totals.sub_ibs,
          // Everyone's: what the whole board holds beneath the root box.
          ibs: below.length,
          clients: below.reduce((s: number, n: any) => s + n.clients_direct, 0),
          groups: below.reduce((s: number, n: any) => s + n.groups.length, 0),
          ownerless_groups: (net.ownerless || []).length,
        },
        ownerless: net.ownerless || [],
      });
    }

    // ── My Sub IBs: the dashboard panel ──────────────────────────────────────
    //
    // One card per sub IB of the caller's OWN line — never the platform's roster
    // — with their client count and those clients' names and emails, which is
    // what the Clients tab shows for them. Counted with the portal's one
    // membership rule, so a client attributed to a sub IB is in that sub IB's
    // card and never in the caller's own direct list.
    if (action === 'my_sub_ibs') {
      const rows = await ibRows(svc);
      const subs = net.mySubIbs
        .map((sub: any) => {
          const mine = mineClientRows(net, rows, sub.user_id);
          return {
            user_id: String(sub.user_id),
            name: sub.name,
            email: sub.email,
            parent_name: sub.parent_name,
            depth: sub.depth,
            direct: sub.direct,
            clients: mine.length,
            clients_list: mine
              .map((c: any) => ({
                user_id: String(c.user_id),
                name: c.name,
                email: c.email || '',
                group_name: c.group_name || null,
              }))
              .sort((a: any, b: any) => a.name.localeCompare(b.name)),
          };
        })
        .sort((a: any, b: any) => b.clients - a.clients || a.name.localeCompare(b.name));
      return Response.json({
        ok: true,
        subs,
        sub_ibs: subs.length,
        total_clients: subs.reduce((s: number, x: any) => s + x.clients, 0),
      });
    }

    // ── Accept / decline one request ─────────────────────────────────────────
    if (action === 'decide') {
      const requestId = String(body?.request_id || '');
      const decision = body?.decision === 'accept' ? 'accepted' : body?.decision === 'decline' ? 'declined' : null;
      if (!requestId || !decision) return Response.json({ error: 'A request and a decision are required.' }, { status: 400 });

      // A decision is idempotent — the same status for the same request — so a
      // read that hits the app's shared rate limit is waited out and retried
      // (300 ms, then 800 ms) instead of reaching the IB as a failure.
      let row: any = null;
      let busy: any = null;
      try {
        row = await read(() => svc.entities.ClientRequest.get(requestId), { tries: 3, label: 'Reading that request' });
      } catch (e: any) {
        if (isBusyError(e)) busy = e;
        else if (String(e?.status) === '404') row = null;
        else throw e;
      }
      if (busy) {
        return Response.json(
          { error: `${busy.message} Nothing was changed — tap Retry.`, busy: true },
          { status: 503 },
        );
      }
      if (!row) return Response.json({ error: 'That request no longer exists.' }, { status: 404 });
      const decidesHere = ownedGroupIds.includes(String(row.group_id)) || net.isOwner;
      if (!decidesHere) return Response.json({ error: 'Forbidden' }, { status: 403 });

      // One shared action either way, the same one every other accept path calls:
      // the request, the member's group, their access status and the portal's read
      // cache are settled together, so accepting here really does let them in.
      const decided = decision === 'accepted'
        ? await grantClientAccess(svc, {
            userId: row.user_id,
            groupId: row.group_id,
            actorId: user.id,
            rowId: row.id,
          })
        : await revokeClientAccess(svc, {
            userId: row.user_id,
            groupId: row.group_id,
            actorId: user.id,
            rowId: row.id,
          });
      if (!decided?.ok) {
        return Response.json(
          { error: decided?.error || 'That decision could not be saved.' },
          { status: 400 },
        );
      }

      await writeAudit(svc, {
        actor: user,
        action: decision === 'accepted' ? 'client_accept' : 'client_decline',
        targetType: 'member',
        targetId: row.user_id,
        targetLabel: row.name || 'Member',
        before: { status: row.status || 'new' },
        after: { status: decision },
        detail: decision === 'accepted'
          ? `Client confirmed in ${row.group_name || 'their group'}.`
          : `Client removed from ${row.group_name || 'their group'} only — their account stays.`,
      });

      return Response.json({ ok: true, status: decision });
    }

    // ── Create a sub IB under this IB ────────────────────────────────────────
    if (action === 'create_sub_ib') {
      if (!net.isIb && !net.isAdmin && !net.isOwner) {
        return Response.json({ error: 'Only an IB, an admin or the owner may create a sub IB.' }, { status: 403 });
      }
      const email = String(body?.email || '').trim().toLowerCase();
      if (!email) return Response.json({ error: 'An email is required.' }, { status: 400 });
      const target = net.users.find((u: any) => String(u.email || '').toLowerCase() === email) || null;
      if (!target) {
        return Response.json(
          { error: 'That email is not a member yet. Ask them to create an account first, then add them as your sub IB.' },
          { status: 404 },
        );
      }
      if (target.role === 'admin' && !isOwnerId(target.id)) {
        return Response.json({ error: 'That member is an admin — an admin cannot be made a sub IB here.' }, { status: 400 });
      }
      const check = await checkMark(svc, user, target);
      if (!check.ok) return Response.json({ error: check.error }, { status: 400 });

      const created = await svc.entities.IbProfile.create({
        user_id: target.id,
        parent_user_id: String(user.id),
        parent_kind: net.isOwner ? 'owner' : 'ib',
        status: 'active',
        marked_by: String(user.id),
        marked_by_name: nameOfUser(user),
        marked_at: new Date().toISOString(),
        note: `Sub IB created by ${nameOfUser(user)}.`,
      });

      await writeAudit(svc, {
        actor: user,
        action: 'ib_sub_create',
        targetType: 'member',
        targetId: target.id,
        targetLabel: `${nameOfUser(target)} (${target.email || ''})`,
        before: { is_ib: false },
        after: { is_ib: true, parent_user_id: String(user.id), parent_kind: net.isOwner ? 'owner' : 'ib' },
        detail: 'Sub IB created under this IB. Role unchanged.',
      });

      // The mark is on the very next read, not on the next minute: the roster is
      // held for 60 seconds and the tree, the list and the card all read it.
      clearIbCache(svc);

      return Response.json({
        ok: true,
        sub_ib: {
          id: created.id,
          user_id: target.id,
          name: nameOfUser(target),
          email: target.email || '',
        },
      });
    }

    // ── Find a member, to add them to one of my groups ───────────────────────
    if (action === 'find_member') {
      if (!(net.isIb || net.isAdmin || net.isOwner)) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      const q = String(body?.q || '').trim().toLowerCase();
      if (q.length < 2) return Response.json({ ok: true, members: [] });
      const members = net.users
        .filter((u: any) => u?.id && String(u.id) !== String(user.id))
        .filter((u: any) => `${nameOf(u)} ${u.email || ''} ${u.phone || ''}`.toLowerCase().includes(q))
        .slice(0, 8)
        .map((u: any) => {
          const gid = u.group_id && net.groupById[String(u.group_id)] ? String(u.group_id) : null;
          const group = gid ? net.groupById[gid] : null;
          return {
            user_id: String(u.id),
            name: nameOf(u),
            email: u.email || '',
            group_id: gid,
            group_name: group?.name || null,
            group_owner_id: group?.admin_user || null,
            group_owner_name: group?.admin_user ? nameOf(net.usersById[String(group.admin_user)]) : null,
            is_ib: net.ibIds.includes(String(u.id)),
            is_admin: u.role === 'admin',
          };
        });
      return Response.json({ ok: true, members });
    }

    // ── Add an existing member to one of my own groups ───────────────────────
    if (action === 'add_member') {
      if (!(net.isIb || net.isAdmin || net.isOwner)) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      const groupId = String(body?.group_id || '');
      const targetId = String(body?.user_id || '');
      const group = net.groups.find((g: any) => String(g.id) === groupId) || null;
      const target = net.users.find((u: any) => String(u.id) === targetId) || null;
      const raw = target?.group_id && net.groupById[String(target.group_id)] ? net.groupById[String(target.group_id)] : null;
      const currentShaped = raw
        ? {
            id: String(raw.id),
            name: raw.name || null,
            admin_user: raw.admin_user || null,
            admin_name: raw.admin_user ? nameOf(net.usersById[String(raw.admin_user)]) : null,
          }
        : null;

      const plan = planAddMember({
        actorId: String(user.id),
        isOwner: net.isOwner,
        ibIds: net.ibIds,
        group,
        target,
        currentGroup: currentShaped,
        confirmMove: body?.confirm_move === true,
      });
      if (!plan.ok) {
        return Response.json(
          {
            error: plan.error,
            needs_owner: plan.needs_owner === true,
            needs_confirm: plan.needs_confirm === true,
            from: plan.from || null,
          },
          { status: plan.status },
        );
      }
      if (currentShaped?.id === groupId) {
        return Response.json({ ok: true, already: true, member: { user_id: targetId, group_id: groupId, group_name: group.name } });
      }

      const ownerOfGroup = String(group.owner_user_id || '');
      const currentId = currentShaped?.id || null;

      const nowIso = new Date().toISOString();
      const held = (await svc.entities.ClientRequest
        .filter({ user_id: targetId, group_id: groupId }, { limit: 1 })
        .catch(() => ({ items: [] })))?.items?.[0] || null;
      if (!held?.id) {
        await svc.entities.ClientRequest.create({
          group_id: groupId,
          group_name: group.name || null,
          ib_user_id: ownerOfGroup || OWNER_USER_ID,
          user_id: targetId,
          name: nameOf(target),
          email: target.email || '',
          // The group's own code, so a member added here reads with the code
          // instead of a blank beside their name.
          access_code: group.code ? String(group.code) : null,
          status: 'accepted',
          decided_by: user.id,
          decided_at: nowIso,
          at: nowIso,
        }).catch(() => null);
      }

      // Adding a member is an accept: the same shared action the Accept button
      // calls, so they are in the group and through the gate in one step.
      await grantClientAccess(svc, {
        userId: targetId,
        groupId,
        actorId: user.id,
        rowId: held?.id || null,
      });

      await writeAudit(svc, {
        actor: user,
        action: 'ib_member_add',
        targetType: 'member',
        targetId,
        targetLabel: `${nameOf(target)} (${target.email || ''})`,
        before: { group_id: currentId, group_name: currentShaped?.name || null },
        after: { group_id: groupId, group_name: group.name, status: 'accepted' },
        detail: `Added to ${group.name} by ${nameOf(user)}.`,
      });

      return Response.json({
        ok: true,
        member: { user_id: targetId, name: nameOf(target), group_id: groupId, group_name: group.name },
        from: currentId ? { group_id: currentId, group_name: currentShaped?.name || null } : null,
      });
    }

    // ── Every sign-up code, matched to its group (owner only) ────────────────
    if (action === 'match_codes') {
      if (!net.isOwner) return Response.json({ error: 'Forbidden' }, { status: 403 });
      const matched = await matchByCode(svc, { apply: body?.apply === true });
      if (body?.apply === true && matched.applied_to.length) {
        await writeAudit(svc, {
          actor: user,
          action: 'group_code_match',
          targetType: 'setting',
          targetLabel: 'Sign-up code links',
          before: { matched: 0 },
          after: { matched: matched.applied_to.length },
          detail: `${matched.applied_to.length} member(s) linked to the group their sign-up code names.`,
        });
      }
      return Response.json({ ok: true, ...matched });
    }

    // ── Owner audit: who can see which client requests ───────────────────────
    if (action === 'audit_requests') {
      if (!net.isOwner) return Response.json({ error: 'Forbidden' }, { status: 403 });
      const ibList = await ibRows(svc);
      const targets = [
        ...ibList.map((r: any) => ({ id: String(r.user_id), kind: 'IB' })),
        ...net.users.filter((u: any) => u.role === 'admin').map((u: any) => ({ id: String(u.id), kind: 'Admin' })),
      ];
      const viewers: any[] = [];
      for (const t of targets) {
        const who = net.usersById[t.id];
        if (!who) continue;
        const sub = await resolveIbNetwork(svc, who);
        if (!sub.ok) {
          viewers.push({ user_id: t.id, name: nameOf(who), kind: t.kind, error: sub.error });
          continue;
        }
        const owned = sub.groups.filter((g: any) => String(g.owner_user_id || '') === t.id).map((g: any) => g.id);
        const page = owned.length
          ? await svc.entities.ClientRequest.filter({ group_id: { $in: owned } }, { limit: 300 }).catch(() => ({ items: [] }))
          : { items: [] };
        const rows = page?.items || [];
        viewers.push({
          user_id: t.id,
          name: nameOf(who),
          kind: t.kind,
          groups_owned: owned.length,
          requests_visible: rows.length,
          from_groups: [...new Set(rows.map((r: any) => r.group_name || r.group_id))],
          foreign: rows.filter((r: any) => !owned.includes(String(r.group_id))).length,
        });
      }
      return Response.json({ ok: true, viewers });
    }

    // ── Settle client links from existing data ───────────────────────────────
    if (action === 'repair') {
      const apply = body?.apply === true;
      const before = net.clients.length;
      const fixed: any[] = [];
      if (apply) {
        for (const row of net.repairable) {
          const ok = await svc.entities.User.update(row.user_id, { group_id: row.group_id }).then(() => true).catch(() => false);
          if (ok) fixed.push(row);
        }
        if (fixed.length) {
          await writeAudit(svc, {
            actor: user,
            action: 'ib_client_link_repair',
            targetType: 'setting',
            targetLabel: 'Client group links',
            before: { linked: before },
            after: { linked: before + fixed.length },
            detail: `${fixed.length} client link(s) settled from existing records.`,
          });
        }
      }
      return Response.json({
        ok: true,
        applied: apply,
        before,
        after: before + (apply ? fixed.length : net.repairable.length),
        candidates: net.repairable,
        fixed,
        unresolved: net.unresolved,
        ownerless: net.ownerless,
      });
    }

    // ── Owner only: settle the parent line on IB rows already stored ─────────
    // Reads the stored records, names who marked whom, and reparents only where
    // exactly one record proves it. Dry by default; `apply: true` writes.
    if (action === 'ib_link_repair') {
      if (!net.isOwner) return Response.json({ error: 'Forbidden' }, { status: 403 });
      const rows = await ibRows(svc);
      const audits = await read(
        () => svc.entities.AdminAuditLog.filter({}, { sort: '-at', limit: 300 }),
        { label: 'The audit log' },
      );
      const plan = planIbLinks({
        rows,
        audits: Array.isArray(audits) ? audits : audits?.items || [],
        usersById: net.usersById,
      });
      const fixed: any[] = [];
      if (body?.apply === true && plan.repairs.length) {
        for (const fix of plan.repairs) {
          await svc.entities.IbProfile.update(String(fix.row_id), {
            parent_user_id: fix.parent_user_id,
            parent_kind: fix.parent_kind,
          });
          fixed.push(fix);
        }
        clearIbCache(svc);
        await writeAudit(svc, {
          actor: user,
          action: 'ib_link_repair',
          targetType: 'setting',
          targetLabel: 'IB parent lines',
          before: { repairable: plan.repairs.length },
          after: { repaired: fixed.length },
          detail: `${fixed.length} IB parent line(s) settled from the stored records.`,
        });
      }
      return Response.json({ ok: true, applied: body?.apply === true, ...plan, fixed });
    }

    // ── Owner audit: what each IB's own portal really sees ───────────────────
    if (action === 'audit') {
      if (!net.isOwner) return Response.json({ error: 'Forbidden' }, { status: 403 });
      const rows = await ibRows(svc);
      const out: any[] = [];
      for (const row of rows) {
        const ibUser = net.usersById[String(row.user_id)];
        if (!ibUser) continue;
        const sub = await resolveIbNetwork(svc, ibUser);
        if (!sub.ok) {
          out.push({ user_id: String(row.user_id), name: nameOfUser(ibUser), error: sub.error });
          continue;
        }
        const subIds = networkIdsFrom(rows, String(row.user_id));
        const foreign = sub.clients.filter((c: any) => !subIds.includes(String(c.group_owner || ''))).length;
        out.push({
          user_id: String(row.user_id),
          name: nameOfUser(ibUser),
          email: ibUser.email || '',
          groups: sub.groups.length,
          group_names: sub.groups.map((g: any) => g.name),
          clients: sub.clients.length,
          sub_ibs: sub.subIbs.length,
          unresolved: sub.unresolved.length,
          repairable: sub.repairable.length,
          foreign,
        });
      }
      const plain = net.users.find((u: any) => u.role !== 'admin' && u.role !== 'ib' && !rows.some((r) => String(r.user_id) === String(u.id)));
      const memberProbe = plain ? await resolveIbNetwork(svc, plain) : null;
      const otherAdmin = net.users.find((u: any) => u.role === 'admin' && !isOwnerId(u.id));
      const adminProbe = otherAdmin ? await resolveIbNetwork(svc, otherAdmin) : null;
      return Response.json({
        ok: true,
        ibs: out,
        refusals: {
          member: memberProbe ? { ok: memberProbe.ok, status: memberProbe.status || 200, error: memberProbe.error || null } : null,
          admin_groups: adminProbe ? adminProbe.groups.length : null,
          admin_clients: adminProbe ? adminProbe.clients.length : null,
        },
        owner: { clients: net.clients.length, groups: net.groups.length, unresolved: net.unresolved.length, ownerless: net.ownerless },
      });
    }

    return Response.json({ error: 'Unknown action' }, { status: 400 });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'Could not load the IB portal' }, { status: 500 });
  }
}