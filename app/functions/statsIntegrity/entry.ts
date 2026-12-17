import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { computeBoard } from '../../shared/giveaway/board.ts';
import { storedInputs } from '../../shared/ib/storedResults.ts';
import { resolveIbNetwork } from '../../shared/ib/network.ts';
import { buildTree, treeTotals, clientsOfPerson } from '../../shared/ib/tree.ts';
import { ibRows } from '../../shared/access/ibnetwork.ts';
import { read } from '../../shared/db/read.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { cashTotals } from '../../shared/ib/capitalClean.ts';

// STATS INTEGRITY — the owner's own evidence sheet.
//
// Read-only, and deliberately so: it reads stored rows through the SAME shared
// modules the screens use (giveaway/board.ts for the leaderboard, ib/network.ts
// for membership), makes no broker call, places no order, sends no message and
// writes nothing. A statistic is only trustworthy if it can be re-derived, so
// every figure here is re-derived from the store in front of you rather than
// taken from a screen.
//
// Owner only: everyone else is refused before a single row is read.

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const num = (v: any): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
const r2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

async function paged(svc: any, entity: string, query: any, sort = '-created_date', pages = 6): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < pages; i += 1) {
    const page: any = await read(
      () => svc.entities[entity].filter(query, { sort, limit: 500, ...(cursor ? { cursor } : {}) }),
      { label: `The ${entity} list` },
    );
    out.push(...rowsOf(page));
    if (Array.isArray(page) || !page?.has_more || !page?.next_cursor) break;
    cursor = page.next_cursor;
  }
  return out;
}

export default async function (req: Request): Promise<Response> {
  const base44 = createClientFromRequest(req);
  const me = await base44.auth.me().catch(() => null);
  if (!me?.id) return Response.json({ error: 'Unauthorised' }, { status: 401 });
  if (!isOwnerId(me.id)) return Response.json({ error: 'This check belongs to the app owner.' }, { status: 403 });

  const svc = base44.asServiceRole;

  // ── PART 1: the giveaway, entrant by entrant ─────────────────────────────
  const giveaways = rowsOf(await read(() => svc.entities.Giveaway.filter({ active: true }, { sort: '-created_date', limit: 5 }), { label: 'The giveaways' }));
  const g = giveaways[0] || null;
  let giveaway: any = null;

  if (g) {
    // The leaderboard itself, from the one function that builds it.
    const board = await computeBoard(svc, g);
    const rows = board.rows || [];
    const ids = rows.map((r: any) => str(r.user_id)).filter(Boolean);

    const entries = await paged(svc, 'GiveawayEntry', { giveaway_id: g.id, status: 'opted_in' }, 'opted_in_at', 2);
    const optedInAt: Record<string, string> = {};
    for (const e of entries) optedInAt[str(e.user_id)] = str(e.opted_in_at);

    // The member list, read the way the rest of the app reads it (the User
    // entity answers a plain list, never a filtered one).
    const users = rowsOf(await read(() => svc.entities.User.list(), { label: 'The member list' })).filter((u: any) => !!u?.id);
    const usersById: Record<string, any> = {};
    for (const u of users) usersById[str(u.id)] = u;

    // Their own last successful read, from the same store the board reads.
    const { states } = await storedInputs(svc, ids);

    // The raw stored trades inside the window, straight from the store — the
    // positions themselves, not a total and not a daily roll-up.
    const rawRows = await paged(
      svc,
      'IbPosition',
      { user_id: { $in: ids }, closed_at: { $gte: g.starts_at, $lte: g.ends_at } },
      '-closed_at',
      6,
    );

    const startsMs = Date.parse(str(g.starts_at));
    const endsMs = Date.parse(str(g.ends_at));
    const rawByUser: Record<string, any[]> = {};
    for (const p of rawRows) {
      const uid = str(p.user_id);
      (rawByUser[uid] = rawByUser[uid] || []).push(p);
    }

    // Their stored cash movements, ignored rows INCLUDED: the clean-up is read
    // back the same way the board reads the ledger, so what was ignored and what
    // it changed can both be checked against the rows themselves.
    const cashRows = await paged(svc, 'IbCapitalMovement', { user_id: { $in: ids } }, '-moved_at', 4);
    const cashByUser: Record<string, any[]> = {};
    for (const row of cashRows) {
      const uid = str(row.user_id);
      (cashByUser[uid] = cashByUser[uid] || []).push(row);
    }

    const READABLE = new Set(['ranked', 'not_enough_trades']);
    const now = Date.now();
    const entrants = rows.map((r: any) => {
      const uid = str(r.user_id);
      const state = states[uid] || null;
      const u = usersById[uid] || null;
      // A member who opted in after the window opened is only counted from
      // their own opt-in, so the raw count uses the same floor the board does.
      const optMs = Date.parse(str(optedInAt[uid] || ''));
      const floorMs = Number.isFinite(optMs) && optMs > startsMs ? optMs : startsMs;
      const raw = (rawByUser[uid] || []).filter((p) => Date.parse(str(p.closed_at)) >= floorMs);
      const rawTrades = raw.length;
      const boardTrades = num(r.trades) || 0;
      const counted = READABLE.has(str(r.state));
      const noAccount = /no account/i.test(str(r.reason));
      const lastOkAt = str(state?.last_ok_at) || null;
      const ageMin = lastOkAt ? Math.round((now - Date.parse(lastOkAt)) / 60000) : null;

      // The clean-up, row by row, and the cash totals either side of it.
      const cash = cashByUser[uid] || [];
      const keptCash = cash.filter((c) => c.ignored !== true);
      const ignoredCash = cash.filter((c) => c.ignored === true);

      // The reconciliation the owner asked for: opening + window profit + cash
      // moved inside the window must land on the balance the account reads now,
      // within max($1, 1%). Computed both ways — every stored row, and only the
      // rows that count — so the clean-up's effect is visible, not asserted.
      const profitAll = num(state?.profit_all);
      const balNow = num(r.balance_now);
      const windowProfit = num(r.profit) || 0;
      const reconcileWith = (rows: any[]) => {
        if (profitAll == null || balNow == null) return { ok: false, opening: null, gap: null };
        let beforeWin = 0;
        let netIn = 0;
        for (const c of rows) {
          const ms = Date.parse(str(c.moved_at));
          if (!Number.isFinite(ms)) continue;
          if (ms < startsMs) beforeWin += num(c.amount) || 0;
          else if (ms <= endsMs) netIn += num(c.amount) || 0;
        }
        const opening = r2(profitAll - windowProfit + beforeWin);
        const gap = r2(opening + windowProfit + netIn - (balNow as number));
        return { ok: Math.abs(gap) <= Math.max(1, Math.abs(balNow as number) * 0.01), opening, gap };
      };
      const reconBefore = reconcileWith(cash);
      const reconNow = reconcileWith(keptCash);

      let cls = 'no_data';
      if (counted) {
        if (boardTrades === rawTrades && boardTrades > 0) cls = 'match';
        else if (boardTrades === 0 && rawTrades === 0) cls = 'not_trading';
        else cls = 'disagree';
      } else if (rawTrades > 0) cls = 'not_counted';
      else if (noAccount) cls = 'no_data';
      else cls = 'no_data';

      return {
        user_id: uid,
        name: str(r.name) || str(u?.full_name) || str(u?.email) || 'Member',
        email: str(u?.email),
        state: str(r.state),
        state_label: str(r.state_label),
        board_trades: boardTrades,
        raw_trades: rawTrades,
        difference: boardTrades - rawTrades,
        gain_pct: r.gain_pct ?? null,
        rank: r.rank ?? null,
        last_ok_at: lastOkAt,
        last_ok_age_min: ageMin,
        history_status: str(state?.status) || 'none',
        history_complete: state?.complete === true,
        reason: str(r.reason),
        // The unadjusted reading, kept here for comparison: the same profit
        // against the opening balance alone (gain_pct above is the published one).
        gain_pct_unadjusted: r.gain_pct_unadjusted ?? null,
        opening_balance: r.start_balance ?? null,
        opening_source: r.start_source || null,
        deposits_in_window: r.deposits_in_window ?? 0,
        denominator: r.denominator ?? null,
        adjusted_for_deposits: !!r.adjusted_for_deposits,
        // Reconciliation, before and after the cash clean-up.
        reconciles_now: reconNow.ok,
        reconciles_before: reconBefore.ok,
        ledger_opening: reconNow.opening,
        ledger_gap: reconNow.gap,
        cash_before: cashTotals(cash),
        cash_after: cashTotals(keptCash),
        ignored_cash: ignoredCash.map((c) => ({
          id: str(c.id),
          moved_at: c.moved_at || null,
          kind: str(c.kind),
          amount: num(c.amount),
          entry_label: str(c.entry_label),
          rule: str(c.ignore_rule) || 'duplicate_key',
          reason: str(c.ignore_reason),
        })),
        cls,
      };
    });

    const LABEL: Record<string, string> = {
      match: 'Counted and matches',
      disagree: 'Counted but the figures disagree',
      not_counted: 'Trading, not counted',
      not_trading: 'Not trading',
      no_data: 'No data',
    };
    const ORDER = ['not_counted', 'disagree', 'match', 'not_trading', 'no_data'];
    entrants.sort((a: any, b: any) => ORDER.indexOf(a.cls) - ORDER.indexOf(b.cls) || str(a.name).localeCompare(str(b.name)));

    const counts: Record<string, number> = {};
    for (const k of ORDER) counts[k] = entrants.filter((e: any) => e.cls === k).length;

    // The reconciliation count, before and after the clean-up, for everyone and
    // for the ranked members the ledger would actually be used for.
    const rankedRows = entrants.filter((e: any) => e.state === 'ranked');
    const reconcile = {
      before: entrants.filter((e: any) => e.reconciles_before).length,
      now: entrants.filter((e: any) => e.reconciles_now).length,
      ranked_before: rankedRows.filter((e: any) => e.reconciles_before).length,
      ranked_now: rankedRows.filter((e: any) => e.reconciles_now).length,
      ranked: rankedRows.length,
      entrants: entrants.length,
      on_ledger: rankedRows.filter((e: any) => e.opening_source === 'ledger').length,
      on_balance: rankedRows.filter((e: any) => e.opening_source !== 'ledger').length,
    };
    const ignoredRowsTotal = entrants.reduce((n: number, e: any) => n + e.ignored_cash.length, 0);

    giveaway = {
      id: str(g.id),
      name: str(g.name),
      min_trades: num(g.min_trades) || 0,
      starts_at: g.starts_at,
      ends_at: g.ends_at,
      snapshot_at: board.at,
      frozen_at: g.board_frozen_at || null,
      board_states: board.states || {},
      entrants_total: entrants.length,
      counts,
      labels: LABEL,
      reconcile,
      ignored_cash_rows: ignoredRowsTotal,
      chase: entrants
        .filter((e: any) => e.cls === 'not_counted' || e.cls === 'disagree')
        .map((e: any) => ({ name: e.name, email: e.email, cls: e.cls, label: LABEL[e.cls], reason: e.reason, board_trades: e.board_trades, raw_trades: e.raw_trades })),
      entrants,
    };
  }

  // ── PART 2: membership, counted two ways ─────────────────────────────────
  const net = await resolveIbNetwork(svc, me);
  if (!net.ok) return Response.json({ error: net.error || 'The owner scope could not be read.' }, { status: net.status || 500 });

  const mineIds = new Set<string>(net.mine_client_ids || []);
  const ibIds = new Set<string>(net.ibIds || []);
  const groupOwner: Record<string, string> = {};
  for (const gr of net.groups || []) if (gr.owner_user_id) groupOwner[str(gr.id)] = str(gr.owner_user_id);

  // Each client is placed independently of the Mine list: the IB named on their
  // join row first, then the owner of the group they actually sit in. A client
  // that lands in an IB's bucket AND in the Mine list is a double count, and is
  // reported rather than quietly resolved.
  const ibCount: Record<string, number> = {};
  let attributed = 0;
  let doubleCounted = 0;
  let unassigned = 0;
  for (const c of net.clients || []) {
    const uid = str(c.user_id);
    const holder = str(c.attributed_ib);
    const gOwner = groupOwner[str(c.group_id)] || '';
    const bucket =
      holder && holder !== str(me.id)
        ? holder
        : gOwner && gOwner !== str(me.id)
          ? gOwner
          : '';
    if (bucket) {
      ibCount[bucket] = (ibCount[bucket] || 0) + 1;
      attributed += 1;
      if (mineIds.has(uid)) doubleCounted += 1;
    } else if (!mineIds.has(uid)) {
      unassigned += 1;
    }
  }
  const everyone = (net.clients || []).length;
  const ownerOwned = new Set((net.groups || []).filter((x: any) => str(x.owner_user_id) === str(me.id)).map((x: any) => str(x.id)));

  const perIb = (net.subIbs || []).map((s: any) => ({
    user_id: str(s.user_id),
    name: str(s.name),
    email: str(s.email),
    clients: ibCount[str(s.user_id)] || 0,
    own_groups: (net.groups || []).filter((x: any) => str(x.owner_user_id) === str(s.user_id)).length,
  }));
  // A holder of clients who is not on the IB list (a group owner of another
  // kind) still has to be shown, or the buckets would not add up.
  const known = new Set(perIb.map((r: any) => r.user_id));
  for (const uid of Object.keys(ibCount)) {
    if (known.has(uid)) continue;
    const u = net.usersById?.[uid] || null;
    perIb.push({
      user_id: uid,
      name: str(u?.full_name) || str(u?.email) || 'Client holder',
      email: str(u?.email),
      clients: ibCount[uid],
      own_groups: (net.groups || []).filter((x: any) => str(x.owner_user_id) === uid).length,
    });
  }
  perIb.sort((a: any, b: any) => b.clients - a.clients || str(a.name).localeCompare(str(b.name)));

  // Alex, read through his OWN portal scope, so his drop-down number is
  // compared with what his own screen computes rather than with itself.
  const alex = (net.subIbs || []).find((s: any) => /alextavengwa7@gmail\.com/i.test(str(s.email))) || null;
  let alexCheck: any = null;
  if (alex) {
    const alexUser = net.usersById?.[str(alex.user_id)] || null;
    const own = alexUser ? await resolveIbNetwork(svc, alexUser) : null;
    alexCheck = {
      name: str(alex.name),
      email: str(alex.email),
      drop_down: ibCount[str(alex.user_id)] || 0,
      own_portal: own?.ok ? (own.mine_client_ids || []).length : null,
      own_groups: own?.ok ? (own.groups || []).length : null,
      own_error: own?.ok ? null : own?.error || 'His own scope could not be read.',
    };
  }

  // ── PART 2b: the tree, walked exactly as the Mine screen walks it ────────
  //
  // Built with the same shared module the portal draws with, so a branch in the
  // report is a branch on the screen. Four things are proved, and every one of
  // them is a count rather than a claim:
  //   • the totals line equals direct + the sub IBs' clients;
  //   • nothing from another IB's branch appears under Mine;
  //   • a sub IB under a sub IB is nested below them, not flattened;
  //   • a client attributed to a sub IB never also sits in my direct list.
  const treeRows = await ibRows(svc);
  const treeMine = buildTree({
    rows: treeRows,
    viewerId: str(me.id),
    isOwner: net.seesAll,
    scope: 'mine',
    groups: net.groups,
    clients: net.clients,
    usersById: net.usersById,
  });
  const totalsMine = treeTotals({
    rows: treeRows,
    groups: net.groups,
    clients: net.clients,
    viewerId: str(me.id),
  });
  const myLine = new Set<string>(totalsMine.sub_ib_ids);
  const walked: { user_id: string; name: string; depth: number; clients: number }[] = [];
  const walkTree = (list: any[], depth: number) =>
    list.forEach((n: any) => {
      if (n.kind === 'ib') walked.push({ user_id: str(n.user_id), name: str(n.name), depth, clients: Number(n.clients_direct) || 0 });
      walkTree(n.children || [], depth + 1);
    });
  walkTree(treeMine, 0);
  const foreignBranches = walked.filter((n) => n.user_id && n.user_id !== str(me.id) && !myLine.has(n.user_id));
  const nestedBranches = walked.filter((n) => n.depth >= 2);
  // A branch that IS one of mine but sits under another of mine must be drawn
  // nested below it, not flattened beside its parent.
  const lineSet = new Set<string>([str(me.id), ...totalsMine.sub_ib_ids]);
  const nestedExpected = treeRows.filter(
    (r) =>
      lineSet.has(str(r.user_id)) &&
      lineSet.has(str(r.parent_user_id)) &&
      str(r.parent_user_id) !== str(me.id),
  ).length;
  const directIds = new Set(clientsOfPerson(net.clients, net.groups, str(me.id)).map((c: any) => str(c.user_id)));
  const overlap = totalsMine.sub_ib_ids.flatMap((id) =>
    clientsOfPerson(net.clients, net.groups, id)
      .map((c: any) => str(c.user_id))
      .filter((cid) => directIds.has(cid)),
  );
  const tree = {
    direct: totalsMine.direct,
    sub_clients: totalsMine.sub_clients,
    total: totalsMine.total,
    sum_ok: totalsMine.total === totalsMine.direct + totalsMine.sub_clients,
    sub_ibs: totalsMine.sub_ibs,
    direct_names: clientsOfPerson(net.clients, net.groups, str(me.id)).map((c: any) => str(c.name)),
    sub_list: totalsMine.sub_ib_ids.map((id) => {
      const node = walked.find((n) => n.user_id === id);
      return {
        user_id: id,
        name: node?.name || (net.usersById?.[id] ? str(net.usersById[id].full_name || net.usersById[id].email) : 'IB'),
        clients: clientsOfPerson(net.clients, net.groups, id).length,
        depth: node?.depth ?? 1,
      };
    }),
    branches: walked.filter((n) => n.user_id !== str(me.id)).map((n) => n.name),
    foreign: foreignBranches.map((n) => n.name),
    foreign_count: foreignBranches.length,
    nested: nestedBranches.map((n) => n.name),
    nested_count: nestedBranches.length,
    nested_expected: nestedExpected,
    nested_ok: nestedBranches.length === nestedExpected,
    overlap: [...new Set(overlap)].length,
    // The whole board the Everyone's tab draws: every active IB on the platform.
    everyone_ibs: (net.subIbs || []).length,
  };

  return Response.json({
    ok: true,
    at: new Date().toISOString(),
    giveaway,
    tree,
    portal: {
      me: { id: str(me.id), email: str(me.email) },
      mine: mineIds.size,
      everyone,
      attributed_to_ibs: attributed,
      unassigned,
      unresolved: (net.unresolved || []).length,
      ownerless_groups: (net.ownerless || []).length,
      double_counted: doubleCounted,
      mine_group_ids: (net.mine_group_ids || []).map((x: any) => str(x)).filter(Boolean),
      owner_owned_group_ids: [...ownerOwned],
      mine_groups: (net.groups || []).filter((x: any) => (net.mine_group_ids || []).includes(str(x.id))).map((x: any) => ({
        id: str(x.id),
        name: str(x.name),
        owner_user_id: str(x.owner_user_id),
        members: (net.clients || []).filter((c: any) => str(c.group_id) === str(x.id)).length,
      })),
      per_ib: perIb,
      alex: alexCheck,
      sub_ib_total: (net.subIbs || []).length,
    },
  });
}
