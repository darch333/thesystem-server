import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { read, cached } from '../../shared/db/read.ts';
import { resolveScope, memberGroupMap, isActive, ACTIVE_WINDOW_MS } from '../../shared/access/scope.ts';
import { buildMemberTradeBook } from '../../shared/trades/memberStats.ts';
import { isStarTraderServer } from '../../shared/mtaccess/broker.ts';
import { ibRows, networkIdsFrom, allGroups as readAllGroups, allUsers as readAllUsers } from '../../shared/access/ibnetwork.ts';
import { resolveIbNetwork } from '../../shared/ib/network.ts';

// ── Why this file now costs the same whether one admin opens it or ten ──────
// Assembling the client list means reading the same app-wide tables every time:
// journals, live positions, orders, the stored history, accounts, PnL, challenges,
// MT5 requests and IB labels — about a dozen reads. They do not depend on WHO is
// asking (scoping and filtering happen after the read), so they are shared for
// 60 seconds across invocations. A warm open therefore costs one or two reads
// instead of fourteen, which is what keeps the console from eating the app's
// per-minute allowance that the engine and the IB portal need.
const detailKey = (ids: string[]) => {
  // A short, stable fingerprint of the id set: the same viewer in the same scope
  // reuses the same cached block, a different scope never does.
  let h = 5381;
  for (const id of ids) for (let i = 0; i < id.length; i += 1) h = ((h * 33) ^ id.charCodeAt(i)) >>> 0;
  return `${ids.length}:${h.toString(36)}`;
};

import { groupDependencies, blockersByGroup } from '../../shared/groups/delete.ts';

// The admin console's one data source, scoped on the server:
//  - an app admin — the owner included — sees and edits every group, member,
//    result, stat and audit entry. There is no owner-only tier: the owner is an
//    admin account, so both resolve to exactly this.
//  - a group lead (no app-admin role) sees only their own group's members,
//    results and stats, and edits only that group
//  - a member with neither sees nothing
// Member results come from the trade journal; open trades from the live
// positions and pending autocopy orders. Nothing here writes anything.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Unauthorised' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const svc = base44.asServiceRole;
    // The group tab needs the groups, their owners and their client counts —
    // not every client's trade record. Asking for just that turns a 15-read
    // load into three, so opening the tab (or several people opening it at
    // once) can never exhaust the app's read limit and empty the list.
    const groupsOnly = body?.groups_only === true;
    const scope = await resolveScope(svc, user);

    // ── The group list: one shared read, and never a false empty ────────────
    // This is the read that used to be caught into `[]`. When it was rate
    // limited, the console showed "No groups yet" while every group was still
    // there. It is now the same 60-second shared, retried read the IB portal
    // uses (all of them, no 100-row cap), and a read that still fails is SAID
    // instead of being drawn as an empty list.
    let allGroupRows: any[];
    try {
      allGroupRows = await readAllGroups(svc);
      allGroupRows = [...allGroupRows].sort((a, b) =>
        String(a?.created_date || '').localeCompare(String(b?.created_date || '')),
      );
    } catch (e: any) {
      return Response.json(
        {
          error:
            'Could not load groups — the app’s read limit was reached. Nothing has been lost; try again in a moment.',
          error_kind: 'groups',
        },
        { status: 503 },
      );
    }
    const allGroups = allGroupRows.map((g) => ({
      id: g.id,
      name: g.name,
      code: g.code || '',
      // Every extra code this group also answers to, added from Admin Control.
      extra_codes: Array.isArray(g.extra_codes) ? g.extra_codes : [],
      active: g.active !== false,
      lead_user_id: g.admin_user || null,
      created_date: g.created_date || null,
    }));
    // ── My people | Everyone ────────────────────────────────────────────────
    // "My people" is the caller's own network: their own groups, every IB
    // beneath them and those IBs' groups. "Everyone" is the whole platform: the
    // owner's view, and every admin's — any other caller asking for it is
    // refused here, even if they call this function directly.
    const requestedView = String(body?.view || '').toLowerCase();
    if (requestedView === 'all' && !scope.isAdmin) {
      return Response.json(
        { error: 'Everyone is the owner\u2019s view only. Your list is the people in your own network.' },
        { status: 403 },
      );
    }
    const peopleView = requestedView === 'people';
    const networkIdSet = peopleView
      ? new Set(networkIdsFrom(await ibRows(svc), String(user.id)).map(String))
      : null;
    const peopleGroupIds = networkIdSet
      ? new Set(
          allGroupRows
            .filter((g: any) => networkIdSet.has(String(g.admin_user || '')))
            .map((g: any) => g.id),
        )
      : null;

    // The owner reads every group. Everyone else — admin, IB or group lead —
    // reads only the groups in their own network, and edits only the ones they
    // own. There is no route here that hands an admin another admin's groups.
    // ── My people: the caller's OWN clients ─────────────────────────────────
    // My people is not the whole network. The groups the caller holds themselves
    // are their own; the clients of a group an IB beneath them owns count in
    // that IB's portal, and an IB account is never one of their own clients.
    // The group tabs keep their network-wide list below — only the people scope
    // narrows to these ids.
    const ownPeopleGroupIds = peopleView
      ? new Set(
          allGroupRows
            .filter((g: any) => String(g.admin_user || '') === String(user.id))
            .map((g: any) => g.id),
        )
      : null;
    // Who holds IB status, and whose client each join row says a member is.
    // Read once, here, because the people scope itself needs both: an IB is
    // never their own client, and a client whose join row names another IB
    // belongs to that IB — the join row is the IB link and the account's group
    // is the group link, two separate fields.
    const ibRoster = await ibRows(svc);
    const ibRosterIds = new Set(ibRoster.map((r) => String(r.user_id)));
    const joinPage = peopleView
      ? await cached('adm:joins', () => svc.entities.ClientRequest.filter({}, { sort: '-created_date', limit: 1000 })).catch(() => ({ items: [] }))
      : { items: [] };
    const attributedTo: Record<string, string> = {};
    for (const row of (joinPage.items || [])) {
      if (row?.user_id && row?.ib_user_id && !attributedTo[row.user_id]) attributedTo[row.user_id] = String(row.ib_user_id);
    }

    const groups = peopleGroupIds
      ? allGroups.filter((g) => peopleGroupIds.has(g.id))
      : scope.seesAll
        ? allGroups
        : allGroups.filter((g) => scope.networkGroupIds.includes(g.id));
    // The whole group records behind those summaries — signup code, lead,
    // Telegram room, channel ticks and owner profile — so the group cards read
    // from the same server-scoped answer as the member list, never from a
    // browser-side entity read the access rules could narrow.
    const groupRows = scope.seesAll
      ? allGroupRows
      : allGroupRows.filter((g) => scope.networkGroupIds.includes(g.id));
    // Only the owner edits any group; an admin or IB edits the groups they own.
    const editableIds = scope.canEditAll ? allGroups.map((g) => g.id) : scope.groupIds;

    // Which groups each account administers — an admin always sees themselves,
    // even before any client is assigned to their group.
    const adminOf: Record<string, string[]> = {};
    for (const g of allGroupRows) {
      if (!g.admin_user) continue;
      adminOf[g.admin_user] = [...(adminOf[g.admin_user] || []), g.name];
    }

    // Admin Control's own data source. A plain member sees nothing, and an IB
    // is refused outright — IBs read their network through the IB portal, never
    // through the console, whatever URL or call they try.
    if (scope.kind === 'member' || scope.kind === 'ib') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    // The User entity answers list() with a plain array (no page options). Read
    // through the retried read: a rate-limited client list used to come back as
    // "no clients", which is the same false-empty the group list had.
    let allUsers: any[];
    try {
      // The shared, retried, 60-second member read the IB portal already uses:
      // one read now serves both Admin Control tabs and every portal screen in
      // the same minute.
      allUsers = await readAllUsers(svc);
    } catch (e: any) {
      return Response.json(
        {
          error: 'Could not load clients — the app’s read limit was reached. Try again in a moment.',
          error_kind: 'members',
        },
        { status: 503 },
      );
    }
    const groupOf = await memberGroupMap(svc, allUsers);
    const groupName = Object.fromEntries(allGroups.map((g) => [g.id, g.name]));
    // Which groups have an owner, so a client in no group — or in a group nobody
    // owns — is marked as still needing their group code. A mark only.
    const groupOwner = Object.fromEntries(allGroupRows.map((g: any) => [g.id, g.admin_user || null]));

    // The one membership test every row below is filtered by: the owner sees
    // all, everyone else sees the members of their own network's groups (an IB
    // includes every sub IB below them) and never anyone else's client.
    const inScope = (uid, gid) => {
      // My people: only the people directly under the caller — the clients of
      // the groups they hold themselves, never the caller, never an IB, and
      // never a client another IB was given.
      if (peopleView && ownPeopleGroupIds) {
        const id = String(uid);
        if (id === String(user.id)) return false;
        if (ibRosterIds.has(id)) return false;
        const holder = attributedTo[id];
        if (holder && holder !== String(user.id)) return false;
        if (holder === String(user.id)) return true;
        return !!gid && ownPeopleGroupIds.has(String(gid));
      }
      if (scope.seesAll) return true;
      if (uid === user.id) return true;
      if (scope.ibIds.includes(String(uid))) return true;
      return !!gid && scope.networkGroupIds.includes(gid as string);
    };

    // The list itself, from the SAME membership the IB portal publishes: the
    // portal's client set (Everyone) or the caller's own clients (My people).
    // Both screens are therefore one number, down to the last client. If that
    // read could not be made the older per-row test still decides, so the
    // console never goes blank.
    const net = await resolveIbNetwork(svc, user).catch(() => null);
    const clientIdSet = new Set((net?.clients || []).map((c: any) => String(c.user_id)));
    const mineIdSet = new Set((net?.mine_client_ids || []).map(String));
    const members = net
      ? allUsers.filter((u) =>
          peopleView ? mineIdSet.has(String(u.id)) : clientIdSet.has(String(u.id)),
        )
      : allUsers.filter((u) => inScope(u.id, groupOf[u.id]));
    const ids = members.map((u) => u.id);
    // One stable key for this viewer's own set of clients: the shared 60-second
    // cache below is keyed by it, so an admin and the owner never share a block.
    const idsKey = detailKey(ids);
    const codeOf: Record<string, string> = Object.fromEntries(allGroups.map((g) => [g.id, g.code || '']));
    const loginOf: Record<string, string> = {};

    // Results: journal entries belong to a member by owner stamp, or by the
    // record's creator for hand-logged trades.
    let journals: any[] = [];
    if (!groupsOnly && ids.length) {
      const [byOwner, byCreator] = await Promise.all([
        cached(`adm:jr:o:${idsKey}`, () => svc.entities.TradeJournal.filter({ owner_user_id: { $in: ids } }, { limit: 1000 })).catch(() => ({ items: [] })),
        cached(`adm:jr:c:${idsKey}`, () => svc.entities.TradeJournal.filter({ created_by_id: { $in: ids } }, { limit: 1000 })).catch(() => ({ items: [] })),
      ]);
      const seen = new Set();
      for (const j of [...(byOwner.items || []), ...(byCreator.items || [])]) {
        if (seen.has(j.id)) continue;
        seen.add(j.id);
        journals.push(j);
      }
    }

    // Every real trade record a member can have: the broker's own fills (the
    // stored history snapshot), their platform orders, and their hand-logged
    // journal entries. Read only — nothing here writes anything.
    let positions: any[] = [];
    let orders: any[] = [];
    let history: any[] = [];
    let pnl: any[] = [];
    const currencyOf: Record<string, string> = {};
    // Connection and challenge state per client, carried as a summary only —
    // an account number, password, token or session is never read here.
    const connectionOf: Record<string, string> = {};
    const challengeOf: Record<string, any> = {};
    // The MT5 server each of a client's accounts sits on — server name and the
    // last four digits only, never a login, password or session. This is what
    // makes a client's broker readable at a glance, including one that is not
    // StarTrader's.
    const serversOf: Record<string, any[]> = {};
    // The phone number each client gave on their MT5 application — the one
    // detail an admin uses to reach them. Newest request wins.
    const phoneOf: Record<string, string> = {};
    const noteServer = (uid: string, server: string, login: string, state: string) => {
      const name = String(server || '').trim();
      if (!uid || !name) return;
      const tail = String(login || '').replace(/\s/g, '').slice(-4);
      const list = serversOf[uid] || (serversOf[uid] = []);
      const key = `${name}|${tail}`;
      if (list.some((s) => `${s.server}|${s.tail}` === key)) return;
      list.push({ server: name, tail, star: isStarTraderServer(name), state: state || null });
    };
    // Which client owns each linked broker account. A trade record can carry
    // its account instead of its member, so the account is a second way of
    // finding the client a trade belongs to.
    const accountOwner: Record<string, string> = {};
    if (!groupsOnly && ids.length) {
      const [posPage, ordPage, histPage, acctPage, autoPage, pnlPage, challengePage, reqPage] = await Promise.all([
        cached(`adm:pos:${idsKey}`, () => svc.entities.LivePosition.filter({ owner_user_id: { $in: ids } }, { limit: 500 })).catch(() => ({ items: [] })),
        cached(`adm:ord:${idsKey}`, () => svc.entities.AutoCopyOrder.filter({ owner_user_id: { $in: ids } }, { limit: 500 })).catch(() => ({ items: [] })),
        cached(`adm:hist:${idsKey}`, () => svc.entities.FxHistoryCache.filter({ owner_user_id: { $in: ids } }, { limit: 500 })).catch(() => ({ items: [] })),
        cached(`adm:acct:${idsKey}`, () => svc.entities.FxAccount.filter({ owner_user_id: { $in: ids } }, { limit: 300 })).catch(() => ({ items: [] })),
        cached(`adm:auto:${idsKey}`, () => svc.entities.AutoCopyAccount.filter({ owner_user_id: { $in: ids } }, { limit: 300 })).catch(() => ({ items: [] })),
        cached(`adm:pnl:${idsKey}`, () => svc.entities.PnlCache.filter({ owner_user_id: { $in: ids } }, { limit: 300 })).catch(() => ({ items: [] })),
        cached(`adm:chal:${idsKey}`, () => svc.entities.Challenge.filter({ owner_user_id: { $in: ids } }, { sort: '-created_date', limit: 400 })).catch(() => ({ items: [] })),
        cached(`adm:req:${idsKey}`, () => svc.entities.MTAccessRequest.filter({ user_id: { $in: ids } }, { sort: '-created_date', limit: 400 })).catch(() => ({ items: [] })),
      ]);
      // The server named on an application too, so a client whose only record is
      // their request still shows the broker they are on.
      for (const r of (reqPage.items || [])) {
        noteServer(r?.user_id, r?.mt5_server, r?.mt5_login, r?.status || null);
        const phone = String(r?.phone || '').trim();
        if (r?.user_id && phone && !phoneOf[r.user_id]) phoneOf[r.user_id] = phone;
        // Kept for SEARCH only — it is never returned to a screen. The row still
        // shows the last four digits, exactly as before.
        const login = String(r?.mt5_login || '').replace(/\s/g, '');
        if (r?.user_id && login && !loginOf[r.user_id]) loginOf[r.user_id] = login;
      }
      positions = posPage.items || [];
      orders = ordPage.items || [];
      history = histPage.items || [];
      pnl = pnlPage.items || [];
      // The account currency results are reported in; a live account wins. The
      // same pass notes the best connection state the client has.
      const rank = (s: string) => (s === 'connected' ? 4 : s === 'blocked' ? 3 : s === 'error' ? 2 : s === 'pending' ? 1 : 0);
      for (const a of [...(autoPage.items || []), ...(acctPage.items || [])]) {
        if (!a?.id || !a?.owner_user_id) continue;
        accountOwner[a.id] = a.owner_user_id;
        const state = a.status || (a.active ? 'connected' : 'pending');
        const login = String(a.mt5_login || a.login || '').replace(/\s/g, '');
        if (login && !loginOf[a.owner_user_id]) loginOf[a.owner_user_id] = login;
        if (rank(state) > rank(connectionOf[a.owner_user_id] || '')) connectionOf[a.owner_user_id] = state;
        noteServer(a.owner_user_id, a.mt5_server || a.server, a.mt5_login || a.login, state);
        if (!a?.currency) continue;
        const live = a.status === 'connected' || a.active;
        if (live || !currencyOf[a.owner_user_id]) currencyOf[a.owner_user_id] = a.currency;
      }
      // The newest challenge per client, as a status line — nothing more.
      for (const c of challengePage.items || []) {
        if (!c?.owner_user_id || challengeOf[c.owner_user_id]) continue;
        challengeOf[c.owner_user_id] = {
          month: c.month || null,
          status: c.status || null,
          multiple: typeof c.achieved_multiple === 'number' ? c.achieved_multiple : null,
        };
      }
    }

    // A record belongs to a client when it carries their user id, when it was
    // logged by them, or when it carries a broker account they own — a trade
    // is never lost because it was stamped with the account only.
    const ownedBy = (row: any, uid: string) => {
      if (!row) return false;
      if (row.owner_user_id === uid || row.user_id === uid) return true;
      const accountId = row.broker_account_id || row.account_id;
      return !!accountId && accountOwner[accountId] === uid;
    };

    // The IB label an admin set on a client. A label only — it is never read by
    // any access check, the access rule or the group assignment.
    const labelPage = !groupsOnly && ids.length
      ? await cached(`adm:lab:${idsKey}`, () => svc.entities.MemberLabel.filter({ user_id: { $in: ids } }, { limit: 1000 })).catch(() => ({ items: [] }))
      : { items: [] };
    const ibOf: Record<string, boolean> = {};
    for (const row of (labelPage.items || [])) {
      if (row?.user_id) ibOf[row.user_id] = !!row.is_ib;
    }
    // IB status is the label OR a live IB row — so the tag sits beside every
    // person who is really an IB, however they became one (labelled here, marked
    // from the network tree, or created as a sub IB). The live IB roster is read
    // once, further up: the My people scope needs it before the rows are built.

    // Which groups can be deleted, and exactly why the others cannot — computed
    // here, in the same response, so the owner's screen never has to ask per
    // group. Only the owner is shown this; the delete itself re-checks it.
    let deleteBlockers: Record<string, string[]> = {};
    if (scope.isOwner) {
      try {
        const deps = await groupDependencies(svc, allGroupRows, {
          users: allUsers,
          groupOf,
          ibs: ibRoster,
          allGroups: allGroupRows,
        });
        deleteBlockers = blockersByGroup(allGroupRows, deps);
      } catch {
        // A dependency read that failed leaves the reasons unknown; the delete
        // path re-reads them and refuses in words, so nothing is lost here.
        deleteBlockers = {};
      }
    }

    // ── The group tab's own answer ──────────────────────────────────────────
    // Groups, their owners, their codes and a client count each — and nothing
    // per client. The client rows here are names only, which is all the group
    // picker and the counts need; no trade, account or challenge is read.
    if (groupsOnly) {
      const light = members.map((u) => ({
        user_id: u.id,
        name: u.full_name || u.email || 'Member',
        email: u.email || '',
        role: u.role || 'user',
        is_ib: ibRosterIds.has(String(u.id)),
        group_id: groupOf[u.id] || null,
        group_name: groupOf[u.id] ? (groupName as any)[groupOf[u.id]] || null : null,
        is_self: u.id === user.id,
      }));
      const perGroupLight = groups.map((g: any) => ({
        group_id: g.id,
        name: g.name,
        count: light.filter((r) => r.group_id === g.id).length,
      }));
      return Response.json({
        scope: scope.kind,
        is_owner: scope.isOwner,
        can_see_everyone: scope.isAdmin,
        view: peopleView ? 'people' : 'all',
        is_admin: scope.isAdmin,
        is_ib: scope.isIb,
        sees_all: scope.seesAll,
        can_see_all_groups: scope.isOwner,
        groups,
        editable_groups: groups.filter((g) => editableIds.includes(g.id)),
        group_rows: groupRows,
        members: light.sort((a, b) => a.name.localeCompare(b.name)),
        total: light.length,
        next_offset: light.length,
        active: {
          total: light.length,
          per_group: perGroupLight,
          ungrouped: light.filter((r) => !r.group_id).length,
        },
        audit: [],
        groups_only: true,
        groups_total: groups.length,
        groups_all_total: allGroupRows.length,
        updated_at: new Date().toISOString(),
        delete_blockers: deleteBlockers,
      });
    }

    const now = Date.now();
    const rows = members.map((u) => {
      // The same reading the member's own journal makes: broker fills first, then
      // any closed order the snapshot does not carry, then hand-logged entries —
      // each counted once, and open trades kept out of the win/loss tallies.
      // Open trades come from the same stored positions the member's own board
      // reads, so nothing that is live is reported as closed or as a zero.
      const book = buildMemberTradeBook({
        history: history.filter((h) => ownedBy(h, u.id)),
        orders: orders.filter((o) => ownedBy(o, u.id)),
        journals: journals.filter((j) => ownedBy(j, u.id) || j.created_by_id === u.id),
        positions: positions.filter((p) => ownedBy(p, u.id)),
        pnl: pnl.filter((r) => ownedBy(r, u.id)),
      });
      const gid = groupOf[u.id] || null;
      return {
        user_id: u.id,
        name: u.full_name || u.email || 'Member',
        email: u.email || '',
        role: u.role || 'user',
        is_ib: !!ibOf[u.id] || ibRosterIds.has(String(u.id)),
        // The "details needed" mark an admin set, with the exact fields still
        // missing — a label on the row and the count at the top, nothing more.
        details_needed: u.details_needed === true,
        details_missing: Array.isArray(u.details_missing) ? u.details_missing : [],
        group_id: gid,
        group_name: gid ? (groupName as any)[gid] || null : null,
        // No group at all, or a group with no owner: this client is asked for
        // their group code on their next open.
        group_code_needed: gid ? !(groupOwner as any)[gid] : true,
        // What the search box matches against: name, email, phone, group, the
        // group's sign-up code, every MT5 server this client is on and the logins
        // they applied with. Only this one pre-joined string is used, so one tap
        // in the search box costs no read at all — the whole list is searched in
        // the browser, not just the page on screen.
        search_text: [
          u.full_name, u.email, phoneOf[u.id], (groupName as any)[gid], codeOf[gid],
          loginOf[u.id],
          ...(serversOf[u.id] || []).map((s: any) => `${s.server} ${s.tail}`),
        ].filter(Boolean).join(' ').toLowerCase(),
        // Edit rights are per group: an app admin (and the owner, who is an
        // admin) edits every group — and every client with no group at all,
        // so a new client can always be assigned. A group lead edits only the
        // group they lead.
        can_edit: gid ? editableIds.includes(gid) : scope.isOwner,
        joined_at: u.created_date || null,
        connection: connectionOf[u.id] || 'not_connected',
        // The MT5 server(s) this client is on: name, last four digits of the
        // login and whether it is one of StarTrader's servers.
        servers: serversOf[u.id] || [],
        // The request first, then the client's own record — where every save
        // writes the number as well, so Admin Control reads the same phone the
        // client's own screens hold.
        phone: phoneOf[u.id] || String(u.phone || '').trim(),
        challenge: challengeOf[u.id] || null,
        admin_of: adminOf[u.id] || [],
        access_status: u.access_status || 'active',
        revoked_at: u.access_revoked_at || null,
        last_active_at: u.last_active_at || null,
        active: isActive(u, now),
        is_self: u.id === user.id,
        stats: {
          available: book.available,
          has_closed: book.has_closed,
          trades: book.trades,
          wins: book.wins,
          losses: book.losses,
          breakeven: book.breakeven,
          open: book.open_count,
          pips: book.pips,
          pips_complete: book.pips_complete,
          profit: book.profit,
          profit_complete: book.profit_complete,
          currency: currencyOf[u.id] || null,
        },
        open_trades: book.open,
      };
    });

    // Search and paging run over the SAME scoped rows: a query narrows what the
    // caller may see, it can never widen it. Callers that only need the summary
    // pass clients: false and the member rows are never sent.
    const q = String(body?.q || '').trim().toLowerCase();
    const matched = q
      ? rows.filter((r) => r.search_text.includes(q) || String(r.name || '').toLowerCase().includes(q))
      : rows;
    const wantsClients = body?.clients !== false;
    // Paged, not capped: the first page comes back at once and the screen asks
    // for the rest straight after, so a short list can never be silent. `total`
    // is always every client this caller may see.
    const limit = Math.min(Math.max(Number(body?.limit) || 200, 1), 2000);
    const offset = Math.max(Number(body?.offset) || 0, 0);
    const visibleRows = wantsClients ? matched.slice(offset, offset + limit) : [];

    const activeMembers = rows.filter((r) => r.active);
    const perGroup = groups.map((g) => ({
      group_id: g.id,
      name: g.name,
      count: activeMembers.filter((r) => r.group_id === g.id).length,
    }));
    const ungrouped = activeMembers.filter((r) => !r.group_id).length;

    const auditPage = await cached('adm:audit', () => svc.entities.AccessAudit
      .filter({}, { sort: '-created_date', limit: 100 }))
      .catch(() => ({ items: [] }));
    const audit = (auditPage.items || [])
      .filter((a) => scope.seesAll
        || scope.groupIds.includes(a.group_id)
        || scope.groupIds.includes(groupOf[a.target_user_id]))
      .slice(0, 40)
      .map((a) => ({
        id: a.id,
        action: a.action,
        actor_name: a.actor_name,
        actor_role: a.actor_role,
        target_name: a.target_name,
        target_user_id: a.target_user_id,
        group_name: a.group_name,
        detail: a.detail,
        at: a.at || a.created_date,
      }));

    return Response.json({
      scope: scope.kind,
      // The owner alone sees every client and every group. These flags are what
      // the screens read; the server has already applied them to the data above,
      // so a screen that ignores them still cannot read another person's clients.
      is_owner: scope.isOwner,
      // Everyone is drawn for the owner and every admin; the server has already
      // refused the request for anyone else.
      can_see_everyone: scope.isAdmin,
      view: peopleView ? 'people' : 'all',
      is_admin: scope.isAdmin,
      is_ib: scope.isIb,
      sees_all: scope.seesAll,
      can_see_all_groups: scope.isOwner,
      // How many groups this answer carries, and when they were read — so a
      // short list is obvious on screen instead of having to be counted.
      groups_total: groups.length,
      groups_all_total: allGroupRows.length,
      updated_at: new Date().toISOString(),
      // Owner only: per group, the reasons it cannot be deleted, in words.
      // Empty for a group that can go.
      delete_blockers: deleteBlockers,
      window_minutes: Math.round(ACTIVE_WINDOW_MS / 60000),
      groups,
      // Only these groups may be edited (and only their members reassigned) by
      // this caller. Every other group is view-only.
      editable_groups: groups.filter((g) => editableIds.includes(g.id)),
      // Every group this caller may see, as the stored records.
      group_rows: groupRows,
      members: visibleRows.sort((a, b) => a.name.localeCompare(b.name)),
      // Every client this caller may see — not just the page — so the count at
      // the top of the screen is the real one.
      total: matched.length,
      // How many clients in this list still need details, for the count at the top.
      details_needed_count: rows.filter((r) => r.details_needed).length,
      // Who still has to enter a group code — in no group, or in a group whose
      // owner has gone — with the count the top of the screen shows.
      group_code_needed_count: rows.filter((r) => r.group_code_needed).length,
      group_code_needed: rows
        .filter((r) => r.group_code_needed)
        .map((r) => ({
          user_id: r.user_id,
          name: r.name,
          email: r.email,
          group_id: r.group_id,
          group_name: r.group_name,
          by_ib: r.admin_of && r.admin_of.length ? r.admin_of.join(', ') : null,
        })),
      next_offset: offset + visibleRows.length,
      has_more: offset + visibleRows.length < matched.length,
      active: {
        total: activeMembers.length,
        per_group: perGroup,
        ungrouped,
      },
      audit,
    });
  } catch {
    return Response.json({ error: 'Failed to load the member directory' }, { status: 500 });
  }
}