// ── One client's real results, read the way Home reads them ─────────────────
//
// Balance, equity, open trades and every closed trade come from that client's
// OWN linked MT5 account, through the same read-only FXRelayer path the member's
// own Home uses — the stored session on their account, at the queue's background
// priority, so an IB reading their network can never take read budget from a
// member's chart, board or quotes.
//
// Nothing here opens, re-opens, rebinds or closes a session. If the stored
// session no longer answers, the client's own stored snapshot stands in and is
// labelled by its age — never presented as live. A client with no account gets
// "No account connected yet" and no numbers at all; nothing is ever invented.
//
// Real trading profit only: one row per position, and deposits, withdrawals,
// credit, bonuses and balance adjustments are excluded (shared/lounge/gain.ts is
// the single rule for that, so these figures agree with the leaderboard).
//
// Load is kept low three ways:
//   • one cache row per client, serving every screen for 60 seconds;
//   • a batch reads only the clients whose cache has expired, three at a time;
//   • a list screen reads account + positions, never history — the stored
//     history snapshot answers closed trades, so nothing is copied or stored.

import { fxSessionFetch } from "../fxrelayer/fxFetch.ts";
import { closedTradesFromDeals } from "../trades/memberStats.ts";
import { buildMemberTradeBook } from "../trades/memberStats.ts";
import { realCloses, r2, startingBalance, gainPct, tradeTime, rowKey } from "../lounge/gain.ts";
import { nameOf, maskedLogin } from "./network.ts";
import { readStates, applyStored } from "./history.ts";

const CACHE_PREFIX = "ib:res:";
const FRESH_MS = 60000;
const DAYS_KEPT = 120;
// How many clients one page may read from the broker at most. Everything else
// is answered from the cache or the stored snapshot.
export const MAX_LIVE_PER_CALL = 6;
const CONCURRENCY = 3;

// A number, or nothing at all. `Number(null)` is 0, which would quietly turn
// "no balance" into a zero balance and "not read yet" into zero profit — so a
// missing value stays missing here and every screen can tell the two apart.
const num = (v: any): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const side = (t: any) => (t === 0 || t === "0" ? "buy" : t === 1 || t === "1" ? "sell" : null);
const isoFromSeconds = (v: any) => (num(v) != null ? new Date(Number(v) * 1000).toISOString() : null);

// ── The client's linked account ─────────────────────────────────────────────
export async function pickAccount(svc: any, userId: string): Promise<any | null> {
  const page = await svc.entities.FxAccount
    .filter({ owner_user_id: userId }, { sort: "-created_date", limit: 10 })
    .catch(() => null);
  const list = Array.isArray(page) ? page : (page?.items || []);
  if (!list.length) return null;
  return (
    list.find((a: any) => a.active === true) ||
    list.find((a: any) => String(a.status) === "connected") ||
    list.find((a: any) => a.fx_session_id) ||
    list[0]
  );
}

async function approvedRequest(svc: any, userId: string): Promise<any | null> {
  const page = await svc.entities.MTAccessRequest
    .filter({ user_id: userId, status: "approved" }, { sort: "-session_synced_at", limit: 5 })
    .catch(() => null);
  const rows = Array.isArray(page) ? page : (page?.items || []);
  return rows.find((r: any) => r.fx_session_id) || rows[0] || null;
}

// Which stored session a client's own records name, from lists already read.
function sessionFrom(accounts: any[], requests: any[]) {
  const account =
    accounts.find((a: any) => a.active === true) ||
    accounts.find((a: any) => String(a.status) === "connected") ||
    accounts.find((a: any) => a.fx_session_id) ||
    accounts[0] ||
    null;
  // Every id this login's records hold. A read probes them in this order and
  // adopts the first that answers, so a stale first id no longer fails a read.
  const ids: string[] = [];
  for (const a of accounts) if (a?.fx_session_id && !ids.includes(String(a.fx_session_id))) ids.push(String(a.fx_session_id));
  for (const r of requests) if (r?.fx_session_id && !ids.includes(String(r.fx_session_id))) ids.push(String(r.fx_session_id));
  if (account?.fx_session_id) {
    return { sessionId: String(account.fx_session_id), account, currency: account.currency || null, ids };
  }
  const request = requests.find((r: any) => r.fx_session_id) || requests[0] || null;
  if (request?.fx_session_id) {
    return {
      sessionId: String(request.fx_session_id),
      account: account || request,
      currency: account?.currency || request.currency || null,
      ids,
    };
  }
  return { sessionId: null, account, currency: account?.currency || null, ids };
}

// The stored sessions for a whole page of clients in TWO reads rather than two
// per client: the entity rate limit is shared by every screen in the app, so a
// per-client lookup here is what empties it.
export async function sessionsFor(svc: any, userIds: string[]) {
  if (!userIds.length) return {} as Record<string, any>;
  const [acctPage, reqPage] = await Promise.all([
    svc.entities.FxAccount
      .filter({ owner_user_id: { $in: userIds } }, { sort: "-created_date", limit: 500 })
      .catch(() => ({ items: [] })),
    svc.entities.MTAccessRequest
      .filter({ user_id: { $in: userIds }, status: "approved" }, { sort: "-session_synced_at", limit: 500 })
      .catch(() => ({ items: [] })),
  ]);
  const rowsOf = (p: any) => (Array.isArray(p) ? p : p?.items || []);
  const accounts: Record<string, any[]> = {};
  for (const a of rowsOf(acctPage)) {
    const key = String(a?.owner_user_id || "");
    if (!key) continue;
    (accounts[key] ||= []).push(a);
  }
  const requests: Record<string, any[]> = {};
  for (const r of rowsOf(reqPage)) {
    const key = String(r?.user_id || "");
    if (!key) continue;
    (requests[key] ||= []).push(r);
  }
  const out: Record<string, any> = {};
  for (const uid of userIds) out[uid] = sessionFrom(accounts[uid] || [], requests[uid] || []);
  return out;
}

// The stored session for one client. Never created here.
async function sessionOf(svc: any, userId: string) {
  const sessions = await sessionsFor(svc, [userId]);
  return sessions[userId];
}

async function tryRead(sessionId: string, path: string) {
  try {
    const payload = await fxSessionFetch(sessionId, path, { retries: 0, timeoutMs: 7000 });
    return { ok: true as const, payload };
  } catch (error: any) {
    return { ok: false as const, status: Number(error?.status) || 502 };
  }
}

// ── The stored snapshot, for every client at once ───────────────────────────
// One read per entity for the whole page of clients — the same stored records
// the admin console reads, so an IB's figures and the console's agree.
export async function storedBooks(svc: any, userIds: string[]) {
  const books: Record<string, any> = {};
  if (!userIds.length) return books;
  const [histPage, pnlPage, ordPage, acctPage] = await Promise.all([
    svc.entities.FxHistoryCache.filter({ owner_user_id: { $in: userIds } }, { limit: 500 }).catch(() => ({ items: [] })),
    svc.entities.PnlCache.filter({ owner_user_id: { $in: userIds } }, { limit: 500 }).catch(() => ({ items: [] })),
    svc.entities.AutoCopyOrder.filter({ owner_user_id: { $in: userIds } }, { limit: 500 }).catch(() => ({ items: [] })),
    svc.entities.FxAccount.filter({ owner_user_id: { $in: userIds } }, { limit: 500 }).catch(() => ({ items: [] })),
  ]);
  const rowsOf = (p: any) => (Array.isArray(p) ? p : p?.items || []);
  const history = rowsOf(histPage);
  const pnl = rowsOf(pnlPage);
  const orders = rowsOf(ordPage);
  const accounts = rowsOf(acctPage);
  const accountOwner: Record<string, string> = {};
  for (const a of accounts) if (a?.id && a?.owner_user_id) accountOwner[String(a.id)] = String(a.owner_user_id);

  for (const uid of userIds) {
    const mine = (row: any) =>
      String(row?.owner_user_id || "") === uid ||
      !!row?.broker_account_id && accountOwner[String(row.broker_account_id)] === uid;
    books[uid] = buildMemberTradeBook({
      history: history.filter(mine),
      orders: orders.filter(mine),
      positions: [],
      pnl: pnl.filter(mine),
      journals: [],
    });
    const pnlRow = pnl.filter((r: any) => String(r?.owner_user_id) === uid)[0] || null;
    books[uid].balance = num(pnlRow?.balance);
    books[uid].equity = num(pnlRow?.equity);
    books[uid].floating = num(pnlRow?.floating_pnl);
    books[uid].currency = pnlRow?.currency || null;
    books[uid].as_of = num(pnlRow?.synced_at) ? new Date(Number(pnlRow.synced_at)).toISOString() : null;
  }
  return books;
}

// A stored closed row becomes the two broker deals it stands for — the entry
// that opened it and the exit that closed it — so the direction, the entry price
// and the pips are read exactly as they are from a live history read. A row with
// no usable entry price carries only its exit, so a pip figure is never invented.
function dealsFromStored(closed: any[]) {
  const out: any[] = [];
  for (const c of closed || []) {
    const openMs = c.opened_at ? Math.floor(new Date(c.opened_at).getTime() / 1000) : null;
    const closeMs = c.closed_at ? Math.floor(new Date(c.closed_at).getTime() / 1000) : null;
    const type = c.direction === "sell" ? 1 : 0;
    const position = c.ticket ?? `${c.symbol}-${c.closed_at}`;
    const entryPrice = num(c.entry_price);
    if (entryPrice != null && entryPrice > 0) {
      out.push({
        ticket: null,
        symbol: c.symbol,
        entry: 0,
        type,
        position_id: position,
        volume: num(c.volume),
        price: entryPrice,
        time: openMs,
      });
    }
    out.push({
      ticket: c.ticket,
      symbol: c.symbol,
      entry: 1,
      type,
      position_id: position,
      volume: num(c.volume),
      price: num(c.exit_price),
      profit: num(c.profit),
      time: closeMs,
    });
  }
  return out;
}

// ── One row per POSITION ────────────────────────────────────────────────────
// The broker names a position once per exit deal, so a partial close arrives as
// two deals of one position. An IB's figures count POSITIONS: a position with two
// partial exits is one row whose profit and pips are that position's own total.
// Two genuinely different positions that merely share an instrument, a size, a
// second and a result are never merged — that would make real trades and real
// money disappear from the numbers.
function positionsFromDeals(deals: any[]) {
  const out: any[] = [];
  const idx = new Map<string, number>();
  for (const f of closedTradesFromDeals(deals || [])) {
    const key = String(f.position_id || f.ticket || f.key);
    const at = idx.get(key);
    if (at === undefined) {
      idx.set(key, out.length);
      out.push({ ...f, exits: 1 });
      continue;
    }
    const row = out[at];
    row.exits += 1;
    if (f.profit != null) row.profit = (num(row.profit) ?? 0) + f.profit;
    if (f.pips != null) row.pips = (num(row.pips) ?? 0) + f.pips;
    if (f.closed_at && (!row.closed_at || String(f.closed_at) > String(row.closed_at))) row.closed_at = f.closed_at;
  }
  return out;
}

// ── Shaping ─────────────────────────────────────────────────────────────────
function dailyFrom(closed: any[]) {
  const map = new Map<string, any>();
  for (const t of closed) {
    const ms = tradeTime(t);
    if (ms == null) continue;
    const date = new Date(ms).toISOString().slice(0, 10);
    const row = map.get(date) || { date, profit: 0, trades: 0, wins: 0, losses: 0 };
    const p = num(t.profit) || 0;
    row.profit = r2(row.profit + p);
    row.trades += 1;
    if (p > 0) row.wins += 1;
    else if (p < 0) row.losses += 1;
    map.set(date, row);
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-DAYS_KEPT);
}

function shape(client: any, args: {
  connection: string;
  source: string;
  asOf?: string | null;
  balance?: number | null;
  equity?: number | null;
  currency?: string | null;
  positions?: any[];
  deals?: any[];
  note?: string | null;
  login?: string | null;
}) {
  const closed = positionsFromDeals(args.deals || []);
  const profitKnown = closed.filter((t) => num(t.profit) != null);
  const pipsKnown = closed.filter((t) => num(t.pips) != null);
  const wins = closed.filter((t) => (num(t.profit) || 0) > 0).length;
  const losses = closed.filter((t) => (num(t.profit) || 0) < 0).length;
  const breakeven = closed.length - wins - losses;
  const open = (args.positions || []).map((p: any) => ({
    ticket: p?.ticket != null ? String(p.ticket) : null,
    symbol: String(p?.symbol || ""),
    direction: side(p?.type),
    volume: num(p?.volume),
    profit: num(p?.profit),
    opened_at: isoFromSeconds(p?.open_time ?? p?.time),
  }));
  const hasClosed = closed.length > 0;
  return {
    user_id: client.user_id,
    name: client.name || nameOf(client),
    group_name: client.group_name || null,
    connection: args.connection,
    source: args.source,
    note: args.note || null,
    as_of: args.asOf || null,
    login_masked: maskedLogin(args.login),
    currency: args.currency || null,
    balance: num(args.balance),
    equity: num(args.equity),
    floating_pnl: open.reduce((s, p) => s + (num(p.profit) || 0), 0) || null,
    open_count: open.length,
    open,
    closed: closed.map((t: any) => ({
      ticket: t.ticket || null,
      position_id: t.position_id != null ? String(t.position_id) : null,
      symbol: t.symbol || "",
      direction: t.direction || null,
      volume: num(t.volume),
      entry_price: num(t.entry_price),
      exit_price: num(t.exit_price),
      profit: num(t.profit),
      pips: num(t.pips),
      opened_at: t.opened_at || null,
      closed_at: t.closed_at || null,
    })),
    totals: {
      // A figure that is genuinely not known is null — never zero.
      profit: hasClosed && profitKnown.length ? r2(profitKnown.reduce((s, t) => s + (num(t.profit) || 0), 0)) : null,
      pips: hasClosed && pipsKnown.length ? r2(pipsKnown.reduce((s, t) => s + (num(t.pips) || 0), 0)) : null,
      trades: closed.length,
      wins,
      losses,
      breakeven,
      win_rate: wins + losses ? r2((wins / (wins + losses)) * 100) : null,
    },
    daily: dailyFrom(closed),
  };
}

function noAccount(client: any) {
  return shape(client, { connection: "no_account", source: "none", note: "No account connected yet" });
}

// A client this page has not read yet. No numbers at all, because none are known:
// a stale count in a list row is exactly what made the list disagree with the
// client's own page. The screen offers to read them, and reading them fills the
// shared cache every other screen draws from.
export function pendingRead(client: any) {
  return { ...shape(client, { connection: "unknown", source: "none", note: "Not read yet" }), cache: "none" };
}

// ── The one read ────────────────────────────────────────────────────────────
// mode: "full"  — account, positions and history read live (one client).
//       "light" — account and positions live; closed trades from the snapshot.
async function readClient(
  svc: any,
  client: any,
  opts: { book?: any; session?: any; state?: any } = {},
) {
  const session = opts.session || (await sessionOf(svc, client.user_id));
  if (!session.sessionId) {
    // Nothing to read: say so plainly rather than borrowing anyone else's data.
    return noAccount(client);
  }

  const account = await tryRead(session.sessionId, "account");
  if (!account.ok) {
    const stored = opts.book || (await storedBooks(svc, [client.user_id]))[client.user_id];
    if (!stored || (!stored.available && stored.balance == null)) {
      return shape(client, {
        connection: account.status === 404 ? "expired" : "unreachable",
        source: "none",
        note: account.status === 404 ? "Session expired — no fresh numbers" : "Account could not be read",
        login: session.account?.mt5_login,
        currency: session.currency,
      });
    }
    // The stored snapshot stands in — labelled by its age, never as live.
    return shape(client, {
      connection: account.status === 404 ? "expired" : "unreachable",
      source: "stored",
      asOf: stored.as_of || null,
      balance: stored.balance,
      equity: stored.equity,
      currency: stored.currency || session.currency,
      positions: (stored.open || []).filter((o: any) => o.kind === "position"),
      deals: dealsFromStored(stored.closed),
      note: "Last known figures — the account cannot be reached right now",
      login: session.account?.mt5_login,
    });
  }

  const acct = account.payload?.data || account.payload || {};
  const posRead = await tryRead(session.sessionId, "positions");
  const positions = Array.isArray(posRead.ok ? posRead.payload?.data?.positions : null)
    ? posRead.payload.data.positions
    : [];

  // Closed trades come from the client's OWN stored history, not from a fresh
  // deal-history read on every screen open. What is live here is what genuinely
  // moves — balance, equity and the open positions — and the permanent record
  // answers the rest, so a list open no longer pays a full history read per
  // client. Only a client whose history has never been stored is asked for it,
  // once; from then on it is read from the store.
  const stored = opts.book || (await storedBooks(svc, [client.user_id]))[client.user_id];
  const storedKnown = Number(opts.state?.positions) > 0 || opts.state?.complete === true;
  let deals: any[] = dealsFromStored(stored?.closed);
  if (!deals.length && !storedKnown) {
    const hist = await tryRead(session.sessionId, "history");
    if (hist.ok) {
      const list = hist.payload?.data?.history ?? hist.payload?.data?.deals ?? hist.payload?.history ?? hist.payload?.deals;
      deals = Array.isArray(list) ? list : [];
    }
  }

  return shape(client, {
    connection: "connected",
    source: "live",
    asOf: new Date().toISOString(),
    balance: num(acct.balance),
    equity: num(acct.equity),
    currency: acct.currency || session.currency,
    positions,
    deals,
    note: positions.length && !posRead.ok ? "Open trades could not be read" : null,
    login: session.account?.mt5_login,
  });
}

// One client, with their STORED history laid over the live read: All, Month and
// Week are the sum of their stored positions, so the figure a list shows and the
// figure their page shows are one number, and neither moves because a read was
// thinner this time.
export async function clientResults(
  svc: any,
  client: any,
  opts: { book?: any; session?: any; state?: any } = {},
) {
  const state = opts.state || (await readStates(svc, [client.user_id]))[client.user_id];
  const result = await readClient(svc, client, { ...opts, state });
  return applyStored(result, state);
}

// ── The cache ───────────────────────────────────────────────────────────────
export async function readCache(svc: any) {
  const page = await svc.entities.RuntimeCache
    .filter({ key: { $regex: `^${CACHE_PREFIX}` } }, { limit: 400 })
    .catch(() => null);
  const rows = Array.isArray(page) ? page : (page?.items || []);
  const map: Record<string, { at: number; data: any }> = {};
  for (const row of rows) {
    try {
      const parsed = JSON.parse(String(row.payload || "{}"));
      if (parsed?.data) map[String(row.key)] = { at: Number(parsed.at) || 0, data: parsed.data };
    } catch {
      // a corrupt row costs one read, nothing more
    }
  }
  return map;
}

export async function writeCache(svc: any, rows: any[]) {
  if (!rows.length) return;
  await svc.entities.RuntimeCache.upsert(
    rows.map((r) => ({
      key: `${CACHE_PREFIX}${r.user_id}`,
      payload: JSON.stringify({ at: Date.now(), data: r }),
      saved_at: new Date().toISOString(),
    })),
    { key: "key" },
  ).catch(() => null);
}

export const fresh = (entry: any) => !!entry && Date.now() - Number(entry.at || 0) < FRESH_MS;

// Read a page of clients: the shared cache first, then the exact per-client read
// for as many as the caller's budget allows, three at a time. A client with no
// budget left gets no numbers rather than a snapshot count — a stale tally in a
// list row is what made the list disagree with the client's own page. Every read
// fills the cache, so the next screen (and the chart) sees the same figures.
export async function resultsForClients(
  svc: any,
  clients: any[],
  opts: { budget?: number } = {},
) {
  const cache = await readCache(svc);
  const out = new Map<string, any>();
  const toRead: { client: any; at: number }[] = [];

  for (const client of clients) {
    const entry = cache[`${CACHE_PREFIX}${client.user_id}`];
    if (fresh(entry)) out.set(client.user_id, { ...entry.data, cache: "cache" });
    else toRead.push({ client, at: Number(entry?.at) || 0 });
  }
  // Never read, then the stalest first: a refresh walks the board instead of
  // re-reading the same few clients every time and leaving the rest unread.
  toRead.sort((a, b) => a.at - b.at);

  let left = Math.max(0, Number(opts.budget ?? MAX_LIVE_PER_CALL));
  const toWrite: any[] = [];

  // Everything the reads need, prefetched once for the whole page: the stored
  // sessions (two reads) and the last-known books (four reads). Without this a
  // page of twenty-four clients costs fifty entity reads and trips the app-wide
  // rate limit.
  // Nothing to read means nothing to prefetch: six entity reads spent on clients
  // this call is not going to touch is exactly the waste that tripped the limit.
  const budgetIds = left <= 0
    ? []
    : toRead.slice(0, Math.min(toRead.length, left + CONCURRENCY)).map((x) => x.client.user_id);
  const ids = clients.map((c) => c.user_id);
  // The stored history is read alongside the sessions and books — it decides
  // both what a row counts and whether the broker's own deal history has to be
  // asked for at all, so it is in hand BEFORE the per-client reads start.
  const [sessions, books, states] = await Promise.all([
    budgetIds.length ? sessionsFor(svc, budgetIds) : Promise.resolve({}),
    budgetIds.length ? storedBooks(svc, budgetIds) : Promise.resolve({}),
    readStates(svc, ids),
  ]);

  for (let i = 0; i < toRead.length; i += CONCURRENCY) {
    const chunk = toRead.slice(i, i + CONCURRENCY).map((x) => x.client);
    const settled = await Promise.all(
      chunk.map(async (client) => {
        if (left <= 0) return pendingRead(client);
        left -= 1;
        const result = await readClient(svc, client, {
          session: sessions[client.user_id],
          book: books[client.user_id],
          state: states[client.user_id],
        });
        toWrite.push(result);
        return result;
      }),
    );
    for (const result of settled) out.set(result.user_id, result);
  }

  await writeCache(svc, toWrite);

  // The stored history is laid over every row — read ones and not-read ones
  // alike — so a client nobody could reach still counts from their saved trades.
  return clients.map((c) => applyStored(out.get(c.user_id) || pendingRead(c), states[c.user_id]));
}

// ── One roll-up, drawn from the exact per-client reads ──────────────────────
// The chart and the rankings are built from the same shaped results the client
// pages show, so a name in the Top 3 can be opened and read to the cent. Capital
// movements are already excluded by the read; a client nobody has read yet is
// not counted at all rather than counted from an older, thinner snapshot.
export function rollupFromResults(results: any[]) {
  const perClient: Record<string, any> = {};
  const daily = new Map<string, { date: string; profit: number }>();
  const now = new Date();
  const weekStart = (() => {
    const day = (now.getUTCDay() + 6) % 7; // Monday = 0
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day);
  })();
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);

  for (const r of results || []) {
    const allNet = num(r?.totals?.profit);
    let weekNet = 0;
    let monthNet = 0;
    let weekTrades = 0;
    let monthTrades = 0;
    for (const row of r?.daily || []) {
      const ms = Date.parse(`${row.date}T00:00:00Z`);
      if (!Number.isFinite(ms)) continue;
      const p = num(row.profit) || 0;
      const n = num(row.trades) || 0;
      if (ms >= weekStart) {
        weekNet += p;
        weekTrades += n;
      }
      if (ms >= monthStart) {
        monthNet += p;
        monthTrades += n;
      }
      const day = daily.get(row.date) || { date: row.date, profit: 0 };
      day.profit = r2(day.profit + p);
      daily.set(row.date, day);
    }
    const balance = num(r?.balance);
    const start = startingBalance({ balance, net: allNet ?? 0 });
    const read = r?.source === "live";
    // A percentage exists whenever the account's own numbers were read — live, or
    // from that client's own last-known snapshot. An account with no real balance,
    // or no closed trades at all, gets no percentage rather than an invented one.
    const known = allNet != null;
    perClient[r.user_id] = {
      user_id: r.user_id,
      name: r.name,
      group_name: r.group_name || null,
      key: rowKey(r.user_id, null),
      read,
      open_count: num(r?.open_count) || 0,
      trades: num(r?.totals?.trades) || 0,
      wins: num(r?.totals?.wins) || 0,
      losses: num(r?.totals?.losses) || 0,
      profit_all: allNet,
      profit_month: allNet == null ? null : r2(monthNet),
      profit_week: allNet == null ? null : r2(weekNet),
      // How many positions actually closed inside each window. A client with no
      // trade this week has no weekly percentage to rank — not a zero.
      week_trades: allNet == null ? null : weekTrades,
      month_trades: allNet == null ? null : monthTrades,
      balance,
      equity: num(r?.equity),
      currency: r?.currency || null,
      live: read,
      connection: r?.connection || "unknown",
      week_pct: known ? gainPct(r2(weekNet), start) : null,
      month_pct: known ? gainPct(r2(monthNet), start) : null,
      all_pct: known ? gainPct(r2(allNet ?? 0), start) : null,
      connected: r?.connection === "connected",
      as_of: r?.as_of || null,
    };
  }

  return {
    per_client: perClient,
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-DAYS_KEPT),
  };
}

// The stored-snapshot roll-up that used to sit here is gone on purpose: it was a
// SECOND rule for the same figures, and it disagreed with the per-client read by
// thousands. There is one roll-up now — rollupFromResults, above — fed by the
// one shared read.

export { FRESH_MS, CACHE_PREFIX, startingBalance, gainPct, realCloses };
// ── How each trade was taken ────────────────────────────────────────────────
// Matches a client's trades to the platform's own order records (AutoCopyOrder):
//   "swipe"  — an order made from a signal card (has a signal), market or limit;
//   "market" — an order placed from the app with no signal (chart / trade panel);
//   "mt5"    — no platform order exists: the client placed it themselves in MT5
//              (a "Reconciled" backfill means the platform only found it on the broker).
// First by broker ticket; an order whose ticket was never saved is matched by
// instrument + direction + opening time (within 5 minutes), each order used once.
export type HowTaken = "swipe" | "market" | "mt5";
const PAGE = 500, MAX_PAGES = 20;
const norm = (v: any) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const ms = (v: any) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; };

async function allRows(svc: any, entity: string, query: any, sort: string) {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const page: any = await svc.entities[entity].filter(query, { limit: PAGE, sort, ...(cursor ? { cursor } : {}) }).catch(() => null);
    const rows: any[] = Array.isArray(page) ? page : page?.items || [];
    out.push(...rows);
    cursor = (!Array.isArray(page) && page?.next_cursor) || undefined;
    if (!cursor || !rows.length) break;
  }
  return out;
}

// Every stored closed position for the client, back to the first one on record.
async function storedClosed(svc: any, userId: string) {
  const rows = await allRows(svc, "IbPosition", { user_id: userId }, "-closed_at");
  return rows.map((r: any) => ({
    ticket: r.ticket || null, position_id: r.position_id || null, symbol: r.symbol || "", direction: r.direction || null,
    volume: num(r.volume), entry_price: num(r.entry_price), exit_price: num(r.exit_price), profit: num(r.profit), pips: num(r.pips),
    opened_at: r.opened_at || null, closed_at: r.closed_at || null,
  }));
}

export async function tagHowTaken(svc: any, userId: string, result: any) {
  if (!result) return result;
  // Backdate: lay the client's whole stored history over the short live list.
  const stored = await storedClosed(svc, userId).catch(() => []);
  if (stored.length) {
    const have = new Set<string>();
    for (const t of result.closed || []) { if (t.position_id) have.add(String(t.position_id)); if (t.ticket) have.add(String(t.ticket)); }
    const extra = stored.filter((t: any) => !(t.position_id && have.has(String(t.position_id))) && !(t.ticket && have.has(String(t.ticket))));
    result.closed = [...(result.closed || []), ...extra].sort((a: any, b: any) => String(b.closed_at || "").localeCompare(String(a.closed_at || "")));
  }
  if (!result.closed?.length && !result.open?.length) return result;

  const orders = await allRows(svc, "AutoCopyOrder", { owner_user_id: userId }, "-created_date");
  const byTicket = new Map<string, any>();
  const loose: any[] = [];
  // A real order beats a "Reconciled" backfill of the same position, and a limit that was set from a signal card
  // is found by the ticket of the pending order, which becomes the position's ticket when it fills.
  const put = (t: string, o: any) => {
    if (!t) return;
    const cur = byTicket.get(t);
    if (!cur || (String(cur.tag || "") === "Reconciled" && String(o.tag || "") !== "Reconciled")) byTicket.set(t, o);
  };
  for (const o of orders) {
    put(o?.order_ticket != null ? String(o.order_ticket) : "", o);
    const t = o?.broker_ticket != null ? String(o.broker_ticket) : "";
    if (t) put(t, o); else if (String(o.status || "") !== "failed") loose.push(o);
  }
  const used = new Set<any>();
  const verdict = (o: any) => {
    if (String(o.tag || "") === "Reconciled") return { how: "mt5" as HowTaken, limit: false };
    const isSwipe = !!o.signal_id || String(o.tag || "") === "Signal copy";
    return { how: (isSwipe ? "swipe" : "market") as HowTaken, limit: isSwipe && String(o.order_type || "") === "Limit" };
  };
  const howOf = (t: any, ...ids: any[]) => {
    for (const id of ids) { const o = id != null ? byTicket.get(String(id)) : null; if (o) return verdict(o); }
    const at = ms(t.opened_at); const sym = norm(t.symbol);
    if (at != null && sym) {
      let best: any = null, gap = 5 * 60 * 1000;
      for (const o of loose) {
        if (used.has(o) || (o.direction && t.direction && o.direction !== t.direction)) continue;
        const p = norm(o.pair); if (!p || !(sym.startsWith(p) || p.startsWith(sym))) continue;
        const ot = ms(o.broker_confirmed_at) ?? ms(o.swipe_received_at) ?? ms(o.created_date); if (ot == null) continue;
        const d = Math.abs(ot - at); if (d <= gap) { gap = d; best = o; }
      }
      if (best) { used.add(best); return verdict(best); }
    }
    return { how: "mt5" as HowTaken, limit: false };
  };
  for (const t of result.closed || []) Object.assign(t, howOf(t, t.position_id, t.ticket));
  for (const t of result.open || []) Object.assign(t, howOf(t, t.ticket));
  return result;
}
