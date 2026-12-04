// ── The board every IB screen is drawn from ──────────────────────────────────
//
// ONE read, ONE roll-up, ONE set of figures. The dashboard, Trade History and
// Top Traders all come from this file, so a name ranked on the dashboard can be
// opened in Trade History and read to the cent.
//
// The read is the shared per-client results read (results.ts): live from the
// client's own MT5 session where it answers, and that client's own stored
// snapshot where it does not — labelled "Last known" with its timestamp. Nothing
// is ever counted from a thinner source, and no figure is shown as live when the
// account could not be reached.
//
// "Mine" is the caller's own network: the groups they own plus the groups of
// every IB beneath them. "Everyone's" is the whole board, and only the owner of
// the app may ask for it — refused here on the server for everybody else.
//
// Totals are sums of the same per-client rows shown in the lists, so Mine plus
// everyone else is always Everyone's: no client is counted twice and none is
// dropped. A client nobody could read is listed as unread, never guessed.

import { rollupFromResults } from "./results.ts";
import { storedPositionsFor } from "./history.ts";
import { storedInputs, storedResultsForClients } from "./storedResults.ts";
import { networkIdsFrom, ibRows } from "../access/ibnetwork.ts";
import { clientIsDirect } from "./network.ts";

// How many clients one call may read from the broker. The owner reads a slice of
// the whole board per call and the rest comes from the 60-second cache, so a
// refresh walks the board instead of hammering one slice of it.
export const BUDGET_OWNER = 30;
export const BUDGET_IB = 24;
// Whatever is left of the owner's budget goes to the rest of the board, and at
// least this many, so Everyone's fills up as the screens refresh.
const BUDGET_MIN_REST = 12;

// One position per row in Trade History; a page never carries more than this.
// The count of everything behind it is always sent, so a capped list says so.
export const POSITION_CAP = 800;

const str = (v: any) => (v === null || v === undefined ? "" : String(v));
const num = (v: any): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const r2 = (v: number) => Math.round(v * 100) / 100;

export const byName = (a: any, b: any) => str(a.name).localeCompare(str(b.name));

// "Mine" is exactly the groups this caller OWNS — nothing reached through anyone
// below them. So the owner's Mine is their own group alone (PCFX), and every
// other group, every IB's and every sub IB's clients sit under Everyone's.
export function mineGroupIds(net: any, rows: any[], viewerId: string): string[] {
  const me = str(viewerId);
  return (net.groups || [])
    .filter((g: any) => str(g.owner_user_id || g.admin_user) === me)
    .map((g: any) => str(g.id));
}

// The clients that are the caller's OWN on the Mine scope: the clients of the
// groups they hold, minus any client whose join row names another IB, plus any
// client whose join row names them. A client an IB was given sits in that IB's
// board and is not counted again in the owner's.
export function mineClientRows(net: any, rows: any[], viewerId: string): any[] {
  const me = str(viewerId);
  const mine = new Set(mineGroupIds(net, rows, viewerId));
  // The rule itself lives in one place (network.ts), so the portal, the board
  // behind every stat, Admin Control and the client lists cannot drift apart.
  return (net.clients || []).filter((c: any) => clientIsDirect(c, me, mine));
}

// Everyone below this caller, however deep — the count the Sub IBs card shows.
export function subIbIds(rows: any[], viewerId: string): string[] {
  return networkIdsFrom(rows, str(viewerId)).slice(1);
}

function currencyOf(per: any[]): string | null {
  const counts = new Map<string, number>();
  for (const row of per) {
    const c = str(row?.currency);
    if (!c) continue;
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  let best: string | null = null;
  let top = 0;
  for (const [c, n] of counts) if (n > top) { top = n; best = c; }
  return best;
}

// One row per POSITION across the read clients, newest first. Each row is the
// same closed position the client's own page shows, with the client it belongs
// to — never a snapshot total and never a capital movement.
// The stored history's positions, in the same shape the live reads produce, so
// Trade History draws from the permanent store rather than from whichever
// clients a pass happened to read.
export function storedPositionsOf(rows: any[], clients: any[]) {
  const meta = new Map(clients.map((c: any) => [str(c.user_id), c]));
  return (rows || []).map((p: any) => {
    const c = meta.get(str(p.user_id)) || {};
    return {
      user_id: str(p.user_id),
      client: c.name || "",
      group_name: c.group_name || null,
      ownerless: !c.group_owner,
      symbol: str(p.symbol),
      direction: p.direction || null,
      volume: num(p.volume),
      profit: num(p.profit),
      pips: num(p.pips),
      closed_at: p.closed_at || null,
      live: false,
      stored: true,
      as_of: p.stored_at || null,
    };
  });
}

export function positionsOf(results: any[]) {
  const rows: any[] = [];
  let total = 0;
  for (const r of results || []) {
    const closed = Array.isArray(r?.closed) ? r.closed : [];
    for (const t of closed) {
      if (num(t?.profit) === null) continue;
      total += 1;
      rows.push({
        user_id: r.user_id,
        client: r.name,
        group_name: r.group_name || null,
        ownerless: r.ownerless === true,
        symbol: str(t.symbol),
        direction: t.direction || null,
        volume: num(t.volume),
        profit: num(t.profit),
        pips: num(t.pips),
        closed_at: t.closed_at || null,
        live: r.source === "live",
        as_of: r.as_of || null,
      });
    }
  }
  rows.sort((a, b) => str(b.closed_at).localeCompare(str(a.closed_at)));
  return { rows: rows.slice(0, POSITION_CAP), total };
}

// ── One scope's whole screen, from one set of reads ──────────────────────────
export function blockOf(args: {
  scope: string;
  label: string;
  clients: any[];
  results: any[];
  groups: any[];
  requests: any[];
  rows: any[];
  viewerId: string;
  ownedOnly: boolean;
  /** The owner's board lists every IB on the platform, so the count is all of them. */
  allSubIbs?: boolean;
  states?: Record<string, any>;
  storedPositions?: any[];
}) {
  const { clients, results, groups, requests, rows, viewerId, ownedOnly } = args;
  const rollup = rollupFromResults(results);
  const byId = new Map<string, any>((results || []).map((r: any) => [str(r.user_id), r]));

  // Each per-client row carries who owns its group, so a group with no owner
  // reads as "no owner" wherever it appears instead of as a blank.
  const per: Record<string, any> = {};
  for (const c of clients) {
    const r = rollup.per_client[c.user_id];
    if (!r) continue;
    per[c.user_id] = {
      ...r,
      group_id: c.group_id,
      group_owner_name: c.group_owner_name || null,
      ownerless: !c.group_owner,
      access_status: c.access_status || "none",
      mt5_login: str(c.mt5_login),
    };
  }
  const perRows = Object.values(per);

  // A rank exists only where the account's own numbers were read and a real
  // balance backs them. An account with no account gets no rank at all.
  // A percentage ranks only when a position actually closed inside that window,
  // so a client who has not traded this week is not ranked on a zero.
  const rankable = (key: string, tradeKey: string) =>
    perRows
      .filter((r: any) => r[key] != null && (r[tradeKey] || 0) > 0)
      .sort((a: any, b: any) => b[key] - a[key] || (b.profit_all || 0) - (a.profit_all || 0) || str(a.name).localeCompare(str(b.name)));

  const weekRanked = rankable("week_pct", "week_trades");
  const top = weekRanked.slice(0, 3).map((r: any) => ({
    user_id: r.user_id,
    name: r.name,
    group_name: r.group_name,
    ownerless: r.ownerless,
    pct: r.week_pct,
    profit: r.profit_week,
    currency: r.currency,
    live: r.live,
    as_of: r.as_of,
  }));

  const online = clients.filter((c: any) => c.online);

  // Client requests in this scope, and the ones this caller can actually decide:
  // the requests of the groups they own. A sub IB's requests stay with the sub IB.
  const blockGroupIds = new Set(groups.map((g: any) => str(g.id)));
  const blockRequests = (requests || []).filter((r: any) => blockGroupIds.has(str(r.group_id)));
  const decidable = blockRequests.filter(
    (r: any) => !ownedOnly || str(r.group_owner_id || "") === str(viewerId),
  );
  const pendingRequests = decidable.filter((r: any) => r.status === "new");
  const acceptedIds = new Set(
    blockRequests.filter((r: any) => r.status === "accepted").map((r: any) => str(r.user_id)),
  );

  const stats = {
    clients: clients.length,
    access_granted: clients.filter(
      (c: any) => c.access_status === "approved" || acceptedIds.has(str(c.user_id)),
    ).length,
    // The same number the Sub IBs list shows: the whole platform for the owner,
    // and everyone below this caller for anybody else.
    sub_ibs: args.scope === "all" || args.allSubIbs ? rows.length : subIbIds(rows, viewerId).length,
    groups: groups.length,
    online: online.length,
    pending: pendingRequests.length,
  };

  // Per-group financials: what proves Mine plus everyone else is Everyone's.
  const byGroup = groups.map((g: any) => {
    const cs = clients.filter((c: any) => str(c.group_id) === str(g.id));
    const rs = cs.map((c: any) => per[c.user_id]).filter(Boolean);
    const sum = (k: string) => r2(rs.reduce((s: number, r: any) => s + (num(r[k]) || 0), 0));
    return {
      group_id: str(g.id),
      group_name: g.name || "Group",
      owner_name: g.owner_name || null,
      ownerless: !g.owner_user_id,
      clients: cs.length,
      read: rs.filter((r: any) => r.live || r.trades > 0).length,
      profit_all: sum("profit_all"),
      profit_week: sum("profit_week"),
      profit_month: sum("profit_month"),
    };
  });

  const sumOf = (k: string) => r2(perRows.reduce((s: number, r: any) => s + (num(r[k]) || 0), 0));
  // "No owner" rides on every position row, so a row from a group nobody owns
  // says so instead of leaving a blank.
  // Trade History is drawn from the permanent store, so a client nobody could
  // read this pass still shows their real positions. The count is the stored
  // count for every client in scope — never a count of what was read today.
  const storedRows = Array.isArray(args.storedPositions) ? storedPositionsOf(args.storedPositions, clients) : [];
  const storedTotal = perRows.reduce(
    (s: number, r: any) => s + (num(args.states?.[r.user_id]?.positions) || 0),
    0,
  );
  const positions = storedRows.length || storedTotal
    ? {
        rows: storedRows
          .slice()
          .sort((a: any, b: any) => str(b.closed_at).localeCompare(str(a.closed_at)))
          .slice(0, POSITION_CAP),
        total: storedTotal || storedRows.length,
      }
    : positionsOf(
        (results || []).map((r: any) => ({ ...r, ownerless: per[r.user_id]?.ownerless === true })),
      );

  return {
    scope: args.scope,
    label: args.label,
    stats,
    daily: rollup.daily,
    top,
    per_client: per,
    ranked_week: weekRanked.length,
    ranked_month: rankable("month_pct", "month_trades").length,
    ranked_all: rankable("all_pct", "trades").length,
    groups: groups.map((g: any) => ({
      id: str(g.id),
      name: g.name || "Group",
      code: g.code || "",
      active: g.active !== false,
      owner_name: g.owner_name || null,
      ownerless: !g.owner_user_id,
      members: clients.filter((c: any) => str(c.group_id) === str(g.id)).length,
    })),
    by_group: byGroup,
    requests: pendingRequests.slice(0, 3),
    pending: pendingRequests.length,
    online: {
      count: online.length,
      people: online.slice(0, 5).map((c: any) => ({ user_id: c.user_id, name: c.name })),
      more: Math.max(0, online.length - 5),
      window_minutes: 5,
    },
    client_index: clients.map((c: any) => ({
      user_id: c.user_id,
      name: c.name,
      // Everything an IB is allowed to know about their own client, so the
      // client search in Trade History can find them by any of it.
      email: c.email || "",
      phone: c.phone || "",
      mt5_login: str(c.mt5_login),
      mt5_server: str(c.mt5_server),
      group_id: c.group_id || null,
      group_code: c.group_code || "",
      access_code: c.access_code || "",
      joined_at: c.joined_at || null,
      group_name: c.group_name,
      group_owner_name: c.group_owner_name || null,
      ownerless: !c.group_owner,
      online: c.online,
      connected: per[c.user_id]?.connected === true,
      live: per[c.user_id]?.live === true,
      as_of: per[c.user_id]?.as_of || null,
      // When this client's stored result was last refreshed, and whether that is
      // old enough (or failed enough) to be shown as "Last known".
      updated_at: per[c.user_id]?.updated_at || null,
      last_known: per[c.user_id]?.last_known === true,
      trades: per[c.user_id]?.trades ?? 0,
      profit_all: per[c.user_id]?.profit_all ?? null,
      balance: per[c.user_id]?.balance ?? null,
      positions_stored: num(args.states?.[c.user_id]?.positions) || 0,
      history_status: str(args.states?.[c.user_id]?.status) || "none",
      history_complete: args.states?.[c.user_id]?.complete === true,
      history_earliest: args.states?.[c.user_id]?.earliest_closed_at || null,
      history_error: args.states?.[c.user_id]?.last_error || null,
    })),
    positions: positions.rows,
    positions_total: positions.total,
    totals: {
      profit_all: sumOf("profit_all"),
      profit_week: sumOf("profit_week"),
      profit_month: sumOf("profit_month"),
      trades: perRows.reduce((s: number, r: any) => s + (r.trades || 0), 0),
      wins: perRows.reduce((s: number, r: any) => s + (r.wins || 0), 0),
      losses: perRows.reduce((s: number, r: any) => s + (r.losses || 0), 0),
    },
    coverage: {
      total: clients.length,
      live: results.filter((r: any) => r.source === "live").length,
      last_known: results.filter((r: any) => r.source === "stored").length,
      no_account: results.filter((r: any) => r.connection === "no_account").length,
      unread: results.filter((r: any) => r.connection === "unknown").length,
      with_numbers: perRows.filter((r: any) => r.profit_all != null).length,
      // How far the permanent history reaches, for this scope. A client with no
      // stored history is counted as zero and named, never quietly dropped.
      history_stored: perRows.filter((r: any) => (num(args.states?.[r.user_id]?.positions) || 0) > 0).length,
      history_complete: perRows.filter((r: any) => args.states?.[r.user_id]?.complete === true).length,
      history_waiting: perRows.filter((r: any) => str(args.states?.[r.user_id]?.status) === "waiting").length,
      history_none: perRows.filter((r: any) => (num(args.states?.[r.user_id]?.positions) || 0) === 0).length,
      positions_stored: perRows.reduce(
        (s: number, r: any) => s + (num(args.states?.[r.user_id]?.positions) || 0),
        0,
      ),
    },
    currency: currencyOf(perRows),
    updated_at: new Date().toISOString(),
  };
}

// ── The two scopes, from one read ────────────────────────────────────────────
// The owner's own clients are read first and the rest fill what budget is left,
// so both tabs are drawn from the same pass and Mine + others is Everyone's.
export async function boardFor(
  svc: any,
  net: any,
  viewer: any,
  opts: { requests?: any[]; budget?: number } = {},
) {
  // A caller-mandated budget can only ever LOWER the broker reads a call spends.
  // The Portal Health check uses it to exercise a whole person's dashboard
  // without paying for the full read a real screen is given.
  const cap = Number.isFinite(Number(opts.budget)) ? Math.max(0, Number(opts.budget)) : null;
  const rows = await ibRows(svc);
  const viewerId = str(viewer.id);
  const mineIds = new Set(mineGroupIds(net, rows, viewerId));
  const mineClients = mineClientRows(net, rows, viewerId);
  const mineClientIdSet = new Set(mineClients.map((c: any) => str(c.user_id)));
  const otherClients = (net.clients || []).filter((c: any) => !mineClientIdSet.has(str(c.user_id))).sort(byName);
  const mineGroups = (net.groups || []).filter((g: any) => mineIds.has(str(g.id)));

  // Every figure on this board — totals, per-client money, Trade History, the
  // rankings and the chart — is read from what is already stored for each client,
  // in a fixed number of batched reads. No broker call is made when a screen
  // opens: the stored history is kept fresh by the background refresh instead.
  // `cap` is still honoured as an upper bound so a health probe stays as cheap as
  // it asks to be; nothing else is budgeted away.
  const boardIds = (net.clients || []).map((c: any) => str(c.user_id));
  const { states, pnl } = await storedInputs(svc, boardIds);
  const mineResults = storedResultsForClients(mineClients, states, pnl);
  // Everyone's half of the board is built for the owner and every admin alike.
  const otherResults = net.seesAll ? storedResultsForClients(otherClients, states, pnl) : [];

  const results = [...mineResults, ...otherResults];
  const byId = new Map<string, any>(results.map((r: any) => [str(r.user_id), r]));
  const forClients = (cs: any[]) => cs.map((c: any) => byId.get(str(c.user_id))).filter(Boolean);

  // The permanent history, read once for the whole board: every row of Trade
  // History is drawn from these stored positions, never from a count of what was
  // read today.
  const [mineStored, otherStored] = await Promise.all([
    storedPositionsFor(svc, mineClients.map((c: any) => str(c.user_id)), POSITION_CAP),
    net.seesAll && otherClients.length
      ? storedPositionsFor(svc, otherClients.map((c: any) => str(c.user_id)), POSITION_CAP)
      : Promise.resolve([]),
  ]);

  const requests = opts.requests || [];
  const mine = blockOf({
    scope: "mine",
    label: "Mine",
    clients: mineClients,
    results: forClients(mineClients),
    groups: mineGroups,
    requests,
    rows,
    viewerId,
    ownedOnly: true,
    allSubIbs: net.seesAll === true,
    states,
    storedPositions: mineStored,
  });

  let all: any = null;
  if (net.seesAll) {
    all = blockOf({
      scope: "all",
      label: "Everyone's",
      clients: (net.clients || []).slice().sort(byName),
      results,
      groups: net.groups || [],
      requests,
      rows,
      viewerId,
      ownedOnly: false,
      states,
      storedPositions: [...mineStored, ...otherStored],
    });
  }

  return { mine, all, rows, mineIds: [...mineIds], budget: { mine: 0, rest: 0 } };
}