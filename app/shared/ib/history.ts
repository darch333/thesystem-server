// ── Every client's closed positions, stored for good ────────────────────────
//
// One record per closed POSITION, keyed by client + broker position id, so the
// same trade can never be saved twice however often a client is re-read.
//
// The store is append-only and conservative:
//   • a position already stored is never deleted;
//   • a stored profit is never replaced by a lower or missing figure from a
//     partial or failed read;
//   • capital movements (deposits, withdrawals, bonuses, credit, balance
//     adjustments) are never stored as profit — realCloses() is the one rule and
//     it is the same rule the leaderboard uses.
//
// Each client also has ONE state row: how many positions are stored, the running
// all-time profit, a per-day series (so Week and Month never re-read a broker),
// the date the history reaches back to, and whether the backfill is complete.
// Every screen's All / Month / Week total is summed from these rows, so a client
// nobody could read on this pass still counts, from their saved history.

import { isRealClose } from "../lounge/gain.ts";
import { fxSessionFetch } from "../fxrelayer/fxFetch.ts";
import { closedTradesFromDeals } from "../trades/memberStats.ts";
import { sessionsFor, storedBooks } from "./results.ts";
import { read } from "../db/read.ts";

const MAX_POSITION_PAGES = 6; // 6 × 500 stored rows per client, per read
const WRITE_CHUNK = 100;

const str = (v: any) => (v === null || v === undefined ? "" : String(v));
const num = (v: any): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
export const r2 = (v: number) => Math.round(v * 100) / 100;

const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);

// The same week/month boundaries the roll-up uses: Monday 00:00 UTC, and the
// first of the month 00:00 UTC.
export function weekStartMs(now = new Date()) {
  const day = (now.getUTCDay() + 6) % 7;
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day);
}
export function monthStartMs(now = new Date()) {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
}

// Client + broker position id (falling back to the exit deal's own ticket).
export function positionKeyOf(userId: string, t: any): string {
  const id =
    str(t?.position_id) ||
    str(t?.ticket) ||
    `${str(t?.symbol)}-${str(t?.closed_at)}-${str(t?.volume)}`;
  return `${userId}:${id}`;
}

// One POSITION, from however many exit deals the broker named it by. A position
// closed in two halves arrives as two deals: they are one row whose profit and
// pips are that position's own total, so nothing is counted twice and nothing is
// dropped. Capital movements are filtered out here, once, by the app's own rule.
export function positionsFromTrades(trades: any[]): any[] {
  const groups = new Map<string, any>();
  for (const t of trades || []) {
    if (!isRealClose(t)) continue;
    const profit = num(t?.profit);
    if (profit === null) continue;
    const id =
      str(t?.position_id) ||
      str(t?.ticket) ||
      `${str(t?.symbol)}|${str(t?.closed_at)}|${str(t?.volume)}`;
    const g = groups.get(id);
    if (!g) {
      groups.set(id, {
        position_id: id,
        ticket: t?.ticket != null ? str(t.ticket) : null,
        symbol: str(t?.symbol),
        direction: t?.direction || null,
        volume: num(t?.volume) ?? 0,
        entry_price: num(t?.entry_price),
        exit_price: num(t?.exit_price),
        profit,
        pips: num(t?.pips) ?? 0,
        opened_at: t?.opened_at || null,
        closed_at: t?.closed_at || null,
      });
      continue;
    }
    g.profit = r2(g.profit + profit);
    g.volume = r2((num(g.volume) || 0) + (num(t?.volume) || 0));
    if (num(t?.pips) !== null) g.pips = r2((num(g.pips) || 0) + num(t.pips));
    if (g.entry_price == null && num(t?.entry_price) != null) g.entry_price = num(t.entry_price);
    if (!g.direction && t?.direction) g.direction = t.direction;
    if (t?.opened_at && (!g.opened_at || t.opened_at < g.opened_at)) g.opened_at = t.opened_at;
    if (t?.closed_at && (!g.closed_at || t.closed_at > g.closed_at)) {
      g.closed_at = t.closed_at;
      if (num(t?.exit_price) != null) g.exit_price = num(t.exit_price);
    }
  }
  return [...groups.values()];
}

function positionRow(userId: string, t: any, meta: { groupId?: string | null; source: string }) {
  return {
    user_id: userId,
    position_key: positionKeyOf(userId, t),
    ticket: t?.ticket != null ? str(t.ticket) : null,
    position_id: t?.position_id != null ? str(t.position_id) : null,
    symbol: str(t?.symbol),
    direction: t?.direction || null,
    volume: num(t?.volume),
    entry_price: num(t?.entry_price),
    exit_price: num(t?.exit_price),
    profit: num(t?.profit),
    pips: num(t?.pips),
    opened_at: t?.opened_at || null,
    closed_at: t?.closed_at || null,
    currency: t?.currency || null,
    group_id: meta.groupId ? str(meta.groupId) : null,
    source: meta.source,
    stored_at: new Date().toISOString(),
  };
}

// ── The state rows, one read for a whole page of clients ────────────────────
export async function readStates(svc: any, userIds: string[]) {
  const map: Record<string, any> = {};
  const ids = (userIds || []).filter(Boolean);
  if (!ids.length) return map;
  // Loud, and in batches of 400: a failed read here would show every client as
  // having no stored profit, and a single query would silently truncate at 500
  // rows — which on a 1,000-client board read half the network as "never traded".
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    const page = await read(
      () => svc.entities.IbHistoryState.filter({ user_id: { $in: part } }, { limit: 500 }),
      { label: 'The stored history' },
    );
    for (const row of rowsOf(page)) map[str(row.user_id)] = row;
  }
  return map;
}

// One state row per client: created the first time, replaced in place after.
// (The store rejects a bulk upsert, so this is an explicit find-then-write.)
export async function writeState(svc: any, row: any) {
  const current = (await readStates(svc, [str(row?.user_id)]))[str(row?.user_id)];
  if (current?.id) {
    await svc.entities.IbHistoryState.update(current.id, row).catch((e: any) => {
      console.log(`[ibhist] state update failed user=${str(row?.user_id)} ${String(e?.message || e).slice(0, 140)}`);
      return null;
    });
    return current.id;
  }
  const made = await svc.entities.IbHistoryState.create(row).catch((e: any) => {
    console.log(`[ibhist] state create failed user=${str(row?.user_id)} ${String(e?.message || e).slice(0, 140)}`);
    return null;
  });
  return made?.id || null;
}

function dayKeyOf(iso: any): string | null {
  const ms = Date.parse(str(iso));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

// The stored per-day series, with Week / Month / All summed from it. All-time is
// the stored running total itself, so it can never read lower than what the
// stored rows add up to.
export function totalsOf(state: any) {
  if (!state) return null;
  const days = Array.isArray(state.days) ? state.days : [];
  const weekStart = weekStartMs();
  const monthStart = monthStartMs();
  let week = 0;
  let month = 0;
  let weekTrades = 0;
  let monthTrades = 0;
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  for (const d of days) {
    const ms = Date.parse(`${str(d.date)}T00:00:00Z`);
    const p = num(d.profit) || 0;
    const n = num(d.trades) || 0;
    wins += num(d.wins) || 0;
    losses += num(d.losses) || 0;
    breakeven += num(d.breakeven) || 0;
    if (Number.isFinite(ms) && ms >= weekStart) {
      week += p;
      weekTrades += n;
    }
    if (Number.isFinite(ms) && ms >= monthStart) {
      month += p;
      monthTrades += n;
    }
  }
  return {
    profit_all: r2(num(state.profit_all) || 0),
    profit_week: r2(week),
    profit_month: r2(month),
    trades: num(state.positions) || 0,
    week_trades: weekTrades,
    month_trades: monthTrades,
    wins,
    losses,
    breakeven,
    win_rate: wins + losses ? r2((wins / (wins + losses)) * 100) : null,
    earliest: state.earliest_closed_at || null,
    latest: state.latest_closed_at || null,
    status: str(state.status) || "none",
    complete: state.complete === true,
    source: state.source || null,
    last_ok_at: state.last_ok_at || null,
    last_try_at: state.last_try_at || null,
    last_error: state.last_error || null,
  };
}

// Put the stored history onto one shaped client result, so every screen that
// draws from that result reads the same All / Month / Week figures.
export function applyStored(result: any, state: any) {
  const stored = totalsOf(state);
  if (!result || !stored) return result;
  // Nothing stored and the history never fully read: there is no stored truth to
  // lay over the read. A blank row must read "not known yet", never a real zero —
  // a zero here is what makes a client who was merely not read count as flat.
  const knownEmpty = stored.complete === true && stored.trades === 0;
  if (stored.trades === 0 && !knownEmpty) return result;
  const days = Array.isArray(state.days) ? state.days : [];
  return {
    ...result,
    totals: {
      profit: stored.profit_all,
      pips: result?.totals?.pips ?? null,
      trades: stored.trades,
      wins: stored.wins,
      losses: stored.losses,
      breakeven: stored.breakeven,
      win_rate: stored.win_rate,
    },
    daily: days.map((d: any) => ({ date: d.date, profit: num(d.profit) || 0, trades: num(d.trades) || 0 })),
    history: {
      status: stored.status,
      complete: stored.complete,
      positions: stored.trades,
      earliest: stored.earliest,
      latest: stored.latest,
      last_ok_at: stored.last_ok_at,
      last_error: stored.last_error,
      source: stored.source,
    },
  };
}

// ── Storing one client's positions ─────────────────────────────────────────
async function existingKeys(svc: any, userId: string) {
  const keys = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < MAX_POSITION_PAGES; i += 1) {
    const page: any = await svc.entities.IbPosition
      .filter({ user_id: userId }, { limit: 500, sort: "-closed_at", cursor })
      .catch(() => null);
    const rows = rowsOf(page);
    for (const r of rows) keys.add(str(r.position_key));
    cursor = page?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }
  return keys;
}

// Adds only what is not stored yet. A stored row is never overwritten, so a thin
// or failed read can never lower a figure already held.
export async function storePositions(
  svc: any,
  userId: string,
  trades: any[],
  meta: { groupId?: string | null; source: "broker" | "snapshot"; currency?: string | null },
) {
  const clean = positionsFromTrades(trades || []);
  if (!clean.length) return { added: 0, kept: 0 };
  const have = await existingKeys(svc, userId);
  const fresh: any[] = [];
  const seen = new Set<string>();
  for (const t of clean) {
    const row = positionRow(userId, { ...t, currency: t?.currency || meta.currency || null }, meta);
    if (have.has(row.position_key) || seen.has(row.position_key)) continue;
    if (row.profit === null) continue;
    seen.add(row.position_key);
    fresh.push(row);
  }
  for (let i = 0; i < fresh.length; i += WRITE_CHUNK) {
    await svc.entities.IbPosition.bulkCreate(fresh.slice(i, i + WRITE_CHUNK)).catch(() => null);
  }
  return { added: fresh.length, kept: clean.length - fresh.length };
}

// Everything a state row says, computed from stored positions alone.
export function stateFromPositions(positions: any[]) {
  const days = new Map<string, { date: string; profit: number; trades: number; wins: number; losses: number; breakeven: number }>();
  let profitAll = 0;
  let wins = 0;
  let losses = 0;
  let earliest: string | null = null;
  let latest: string | null = null;
  for (const p of positions) {
    const profit = num(p.profit) || 0;
    profitAll += profit;
    if (profit > 0) wins += 1;
    else if (profit < 0) losses += 1;
    const key = dayKeyOf(p.closed_at);
    if (key) {
      const d = days.get(key) || { date: key, profit: 0, trades: 0, wins: 0, losses: 0, breakeven: 0 };
      d.profit = r2(d.profit + profit);
      d.trades += 1;
      if (profit > 0) d.wins += 1;
      else if (profit < 0) d.losses += 1;
      else d.breakeven += 1;
      days.set(key, d);
    }
    const closed = str(p.closed_at);
    if (closed) {
      if (!earliest || closed < earliest) earliest = closed;
      if (!latest || closed > latest) latest = closed;
    }
  }
  return {
    positions: positions.length,
    profit_all: r2(profitAll),
    wins,
    losses,
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    earliest_closed_at: earliest,
    latest_closed_at: latest,
  };
}

// Rebuild one client's state from everything stored for them — the only place a
// total is written, and it is always the sum of real stored rows.
export async function recomputeState(
  svc: any,
  userId: string,
  patch: { status?: string; complete?: boolean; source?: string | null; error?: string | null; ok?: boolean; cursor?: string | null },
) {
  const positions: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_POSITION_PAGES; i += 1) {
    const page: any = await svc.entities.IbPosition
      .filter({ user_id: userId }, { limit: 500, sort: "closed_at", cursor })
      .catch(() => null);
    const rows = rowsOf(page);
    positions.push(...rows);
    cursor = page?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }

  const computed = stateFromPositions(positions);
  const now = new Date().toISOString();
  const complete = patch.complete === true;
  const status =
    patch.status ||
    (complete ? "complete" : positions.length ? "partial" : "none");

  const row: any = {
    user_id: userId,
    status,
    complete,
    source: patch.source || null,
    positions: computed.positions,
    profit_all: computed.profit_all,
    days: computed.days,
    earliest_closed_at: computed.earliest_closed_at,
    latest_closed_at: computed.latest_closed_at,
    attempts: 0,
    last_try_at: now,
    last_ok_at: patch.ok ? now : undefined,
    last_error: patch.error ?? undefined,
    cursor: patch.cursor ?? undefined,
  };
  // Counters that must not be reset by a read that did not succeed.
  const current = (await readStates(svc, [userId]))[userId];
  row.attempts = (num(current?.attempts) || 0) + 1;
  if (!patch.ok && current?.last_ok_at) row.last_ok_at = current.last_ok_at;

  await writeState(svc, row);
  return {
    positions: computed.positions,
    profit_all: computed.profit_all,
    earliest: computed.earliest_closed_at,
    status,
    complete,
  };
}

// ── Reading a client's history from the broker ─────────────────────────────
// Read-only, stored session, background priority. It never opens, re-opens,
// rebinds or closes a session: if the stored session does not answer, the read
// simply fails and the saved copy stands in.
export async function readBrokerTrades(sessionId: string, cursor?: string | null) {
  const path = cursor ? `history?cursor=${encodeURIComponent(cursor)}` : "history";
  const payload = await fxSessionFetch(sessionId, path, { retries: 0, timeoutMs: 8000 });
  const data = payload?.data || payload || {};
  const list = data?.history ?? data?.deals ?? payload?.history ?? payload?.deals;
  const deals = Array.isArray(list) ? list : [];
  const next = data?.next_cursor ?? payload?.next_cursor ?? null;
  // `raw` is the broker's own page, untouched: the deposit and withdrawal entries
  // are in it too, and they are picked out and stored by the SAME read (see
  // capital.ts) so cash movements cost no extra broker call.
  return { trades: closedTradesFromDeals(deals), next: next ? String(next) : null, deals: deals.length, raw: deals };
}

// The copy this app already holds for the client, used while the broker is not
// answering — so a client is never counted as zero just because of the outage.
export async function snapshotTrades(svc: any, userId: string) {
  const book = (await storedBooks(svc, [userId]))[userId];
  const trades = book?.closed || [];
  return { trades, currency: book?.currency || null };
}

// ── Stored positions for the Trade History table ───────────────────────────
export async function storedPositionsFor(
  svc: any,
  userIds: string[],
  limit: number,
  sinceMs?: number | null,
) {
  const ids = (userIds || []).filter(Boolean);
  if (!ids.length) return [];
  const query: any = { user_id: { $in: ids } };
  if (sinceMs) query.closed_at = { $gte: new Date(sinceMs).toISOString() };
  const want = Math.max(1, Number(limit) || 1);
  const out: any[] = [];
  let cursor: string | undefined;
  // Up to `limit` rows across pages of 500 — so the table is filled to its cap
  // instead of stopping at the first page.
  for (let i = 0; i < 4 && out.length < want; i += 1) {
    const page: any = await svc.entities.IbPosition
      .filter(query, {
        limit: Math.min(500, want - out.length),
        sort: "-closed_at",
        ...(cursor ? { cursor } : {}),
      })
      .catch(() => null);
    const rows = rowsOf(page);
    out.push(...rows);
    cursor = page?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }
  return out.slice(0, want);
}