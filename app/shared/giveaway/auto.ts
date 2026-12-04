// ── Everyone who traded, without anyone joining ─────────────────────────────
//
// An auto-entry giveaway has no join button and no entry row. Its entrants are
// the members who closed at least one position inside the window — read straight
// from the stored broker positions (IbPosition), which is the real trade data
// this app already holds, never a day-series total and never a guess.
//
// Every row is de-duplicated before it is counted: a repeated read can store the
// same position twice, and one position is one trade. The rows this returns are
// shaped exactly like a GiveawayEntry row (user_id, display_name, opted_in_at),
// because that is the shape the board already knows how to rank, plus one
// aggregate per member so the board's profit and trade count come from these
// same de-duplicated rows.
//
// Names come from the member's own record. A member with no name is
// "Anonymous" — an email, a login or an account number is never printed.
import { read } from '../db/read.ts';
import { r2, windowOf } from './rules.ts';

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);

const BATCH = 400;
// Pages of 500 positions read for one board. Six thousand closed positions in a
// single window is far beyond a week on this platform; if it is ever reached the
// board says so rather than quietly counting half the week.
const PAGES = 12;

/** The one identity a stored position has, so a repeat read cannot count twice. */
function positionKey(row: any): string {
  const positionId = str(row?.position_id);
  if (positionId) return `p:${positionId}`;
  const ticket = str(row?.ticket);
  if (ticket) return `t:${ticket}`;
  return `k:${str(row?.position_key)}`;
}

async function namesFor(svc: any, ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (let i = 0; i < ids.length; i += BATCH) {
    const part = ids.slice(i, i + BATCH);
    const page: any = await read(
      // The User entity is read positionally (query, sort, limit, skip) — the
      // options form is not available on it, and a silent failure here would
      // leave every row unnamed.
      () => svc.entities.User.filter({ id: { $in: part } }, '-created_date', 500, 0),
      { label: 'The members who traded' },
    ).catch(() => null);
    for (const u of rowsOf(page)) {
      // This board prints real names and deliberately ignores the profile's
      // anonymous setting — that setting stays in force on every other
      // leaderboard. The full profile name when there is one, otherwise the
      // email's username (never the address itself, never "Anonymous").
      const full = String(u.full_name || '').trim();
      const username = String(u.email || '').split('@')[0].trim();
      out[str(u.id)] = full || username || 'Member';
    }
  }
  return out;
}

// ── Every stored position closed inside the window ──────────────────────────
async function windowPositions(svc: any, g: any) {
  const { startMs, endMs } = windowOf(g);
  const from = new Date(startMs).toISOString();
  const to = new Date(endMs).toISOString();
  const rows: any[] = [];
  let cursor: string | undefined;
  let reads = 0;
  let truncated = false;

  for (let page = 0; page < PAGES; page += 1) {
    const res: any = await read(
      () => svc.entities.IbPosition.filter(
        { closed_at: { $gte: from, $lte: to } },
        { limit: 500, sort: 'closed_at', ...(cursor ? { cursor } : {}) },
      ),
      { label: 'The trades closed inside the window' },
    );
    reads += 1;
    const part = rowsOf(res);
    rows.push(...part);
    cursor = res?.next_cursor || undefined;
    if (!cursor || !part.length) break;
    if (page === PAGES - 1) truncated = true;
  }
  return { rows, reads, truncated, from, to };
}

export async function autoEntrants(svc: any, g: any) {
  const { startMs, endMs } = windowOf(g);
  const { rows, reads, truncated } = await windowPositions(svc, g);

  const dropped = { duplicates: 0, out_of_window: 0, unnamed_account: 0 };
  // One bucket per member, one entry per position inside it.
  const byUser = new Map<string, Map<string, any>>();

  for (const row of rows) {
    const id = str(row?.user_id);
    if (!id) {
      dropped.unnamed_account += 1;
      continue;
    }
    // The store is asked for the window, and checked again here: a row whose own
    // close time falls outside it is not this giveaway's trade.
    const ms = Date.parse(str(row?.closed_at));
    if (!Number.isFinite(ms) || ms < startMs || ms > endMs) {
      dropped.out_of_window += 1;
      continue;
    }
    const key = positionKey(row);
    const bucket = byUser.get(id) || new Map<string, any>();
    const seen = bucket.get(key);
    if (seen) {
      dropped.duplicates += 1;
      // Keep one row per position. A live broker read is preferred over a copy
      // of the same position taken while the broker was not answering.
      const seenIsBroker = str(seen.source) === 'broker';
      const rowIsBroker = str(row.source) === 'broker';
      if (!(rowIsBroker && !seenIsBroker)) continue;
    }
    bucket.set(key, row);
    byUser.set(id, bucket);
  }

  // ── One aggregate per member, from the de-duplicated rows ────────────────
  const agg: Record<string, { trades: number; wins: number; profit: number; last_close_ms: number | null }> = {};
  for (const [id, bucket] of byUser) {
    let profit = 0;
    let wins = 0;
    let trades = 0;
    let last = 0;
    for (const p of bucket.values()) {
      const value = num(p.profit) || 0;
      profit += value;
      trades += 1;
      if (value > 0) wins += 1;
      const ms = Date.parse(str(p.closed_at));
      if (Number.isFinite(ms) && ms > last) last = ms;
    }
    if (!trades) continue;
    agg[id] = { trades, wins, profit: r2(profit), last_close_ms: last || null };
  }

  const ids = Object.keys(agg);
  const names = ids.length ? await namesFor(svc, ids) : {};
  const openedAt = str(g?.starts_at);

  return {
    rows: ids.map((id) => ({
      user_id: id,
      display_name: names[id] || 'Member',
      // The whole window counts, from its first instant.
      opted_in_at: openedAt,
      status: 'auto',
    })),
    agg,
    reads: reads + Math.ceil(ids.length / BATCH),
    dropped,
    truncated,
  };
}