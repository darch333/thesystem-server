// ── The giveaway leaderboard, from stored results only ───────────────────────
//
// A row is built from what the app ALREADY stored for that member:
//   • IbHistoryState — their day-by-day profit, trades and wins (the same row the
//     trade-history backfill keeps), so a position is counted by the day it
//     closed and nothing has to be re-read from a broker.
//   • PnlCache       — their balance as last read, with the time it was read.
//   • IbCapitalMovement — the deposits and withdrawals inside the window, which
//     are excluded from profit and taken back out of the denominator.
//
// No broker is ever contacted on open, and nothing is written back to any
// member's figures: this board is its own stored row, shared by every viewer.
//
// The cost is fixed, not per member: entries are paged 500 at a time, the state
// and balance rows come two batches per 400 members, then the cash movements.
// For ten members that is four reads, for five hundred about a dozen.
import { read } from '../db/read.ts';
import { storedInputs } from '../ib/storedResults.ts';
import { readCapitalRows } from '../ib/capital.ts';
import {
  r2, windowDays, insideWindow, gainOn, compareRows, levelAfterBreaks, stateOf, windowOf,
} from './rules.ts';
import { autoEntrants } from './auto.ts';

export const BOARD_TTL_MS = 60_000;
const CLAIM_MS = 20_000;
const BATCH = 400;

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
const isoFrom = (v: any) => (num(v) != null ? new Date(Number(v) * 1000).toISOString() : null);

export const boardKey = (giveawayId: string) => `giveaway:${giveawayId}`;

// ── Who is in, read in pages of 500 ─────────────────────────────────────────
export async function optedInEntries(svc: any, giveawayId: string) {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 4; page += 1) {
    const res: any = await read(
      () => svc.entities.GiveawayEntry.filter(
        { giveaway_id: giveawayId, status: 'opted_in' },
        { limit: 500, sort: 'opted_in_at', ...(cursor ? { cursor } : {}) },
      ),
      { label: 'The giveaway entries' },
    );
    const rows = rowsOf(res);
    out.push(...rows);
    cursor = res?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }
  return { rows: out, reads: Math.max(1, Math.ceil(out.length / 500)) };
}

// ── When each member's counting starts ──────────────────────────────────────
//
// A member's results count from their OWN opt-in time, never from before it.
// The floor is the later of the window opening and the moment they opted in:
//
//   • opted in before the window opened → the floor is the window's own start,
//     so the whole window counts and no extra read is ever made;
//   • opted in inside the window → the floor is the opt-in instant. Days after
//     that date count in full from the stored day series, and the ONE day the
//     floor falls on is counted position by position, closed at or after the
//     opt-in instant, so a trade closed that morning before joining is not
//     counted while one closed that evening is.
export function optInFloorMs(g: any, entry: any): number {
  const { startMs } = windowOf(g);
  const optMs = Date.parse(str(entry?.opted_in_at));
  return Number.isFinite(optMs) && Number.isFinite(startMs) && optMs > startMs ? optMs : startMs;
}

// The UTC date the floor falls on, and whether that day has to be counted by
// the position rather than from the day series.
export function floorDays(g: any, entry: any) {
  const { startMs, endMs } = windowOf(g);
  const floorMs = optInFloorMs(g, entry);
  const midWindow = Number.isFinite(startMs) && floorMs > startMs;
  const firstDay = new Date(startMs).toISOString().slice(0, 10);
  const lastDay = new Date(endMs).toISOString().slice(0, 10);
  const floorDay = new Date(floorMs).toISOString().slice(0, 10);
  const boundaryDay = midWindow && floorDay >= firstDay && floorDay <= lastDay ? floorDay : null;
  return { floorMs, firstDay, lastDay, boundaryDay };
}

// ── One member's row, from their own stored figures ─────────────────────────
export function rowFor(g: any, entry: any, state: any, pnlRow: any, capital: any[], boundaryPositions: any[] = []) {
  const name = str(entry.display_name) || 'Member';
  const { firstDay, lastDay, floorMs, boundaryDay } = floorDays(g, entry);
  const days = Array.isArray(state?.days) ? state.days : [];
  // Whole days from the first counted day, minus the floor's own day when that
  // day has to be counted position by position.
  const inWindow = days.filter(
    (d: any) => str(d.date) >= firstDay && str(d.date) <= lastDay && str(d.date) !== boundaryDay,
  );

  const closedAt = (p: any) => Date.parse(str(p?.closed_at));
  const boundaryRows = boundaryDay
    ? (boundaryPositions || []).filter((p: any) => {
        const ms = closedAt(p);
        return Number.isFinite(ms) && ms >= floorMs && new Date(ms).toISOString().slice(0, 10) === boundaryDay;
      })
    : [];

  const profit = r2(
    inWindow.reduce((sum: number, d: any) => sum + (num(d.profit) || 0), 0) +
      boundaryRows.reduce((sum: number, p: any) => sum + (num(p.profit) || 0), 0),
  );
  const trades =
    inWindow.reduce((sum: number, d: any) => sum + (num(d.trades) || 0), 0) + boundaryRows.length;
  const wins =
    inWindow.reduce((sum: number, d: any) => sum + (num(d.wins) || 0), 0) +
    boundaryRows.filter((p: any) => (num(p.profit) || 0) > 0).length;
  const mine = (capital || []).filter((c: any) => str(c.user_id) === str(entry.user_id));
  // The cash movements inside the window, kept apart, so the same row answers
  // both readings: the rule as it stands, and what it would be with the
  // deposits set aside.
  const cashIn = mine.filter((c: any) => insideWindow(g, c.moved_at));
  const netCapital = r2(cashIn.reduce((sum: number, c: any) => sum + (num(c.amount) || 0), 0));
  const depositsIn = r2(cashIn
    .filter((c: any) => (num(c.amount) || 0) > 0)
    .reduce((sum: number, c: any) => sum + (num(c.amount) || 0), 0));
  const withdrawalsIn = r2(cashIn
    .filter((c: any) => (num(c.amount) || 0) < 0)
    .reduce((sum: number, c: any) => sum + Math.abs(num(c.amount) || 0), 0));

  const balanceNow = num(pnlRow?.balance);
  const storedAny = !!state && ((num(state.positions) || 0) > 0 || state.complete === true);
  const asOf = isoFrom(pnlRow?.synced_at) || str(state?.last_ok_at) || null;

  const base = {
    user_id: str(entry.user_id),
    name,
    profit,
    trades,
    wins,
    // The moment this member's counting starts — their own opt-in, never earlier.
    counted_from: Number.isFinite(floorMs) ? new Date(floorMs).toISOString() : null,
    net_capital: netCapital,
    // What actually moved inside the window, so the figure can be read with and
    // without the deposits that funded the trades.
    cash_in_window: { deposits: depositsIn, withdrawals: withdrawalsIn, net: netCapital },
    currency: pnlRow?.currency || null,
    as_of: asOf,
    last_known: !asOf || Date.now() - Date.parse(asOf) > 15 * 60_000 || str(state?.status) === 'waiting' || !!state?.last_error,
    below_min: trades < (num(g?.min_trades) || 0),
  };

  // ── Exactly one state, and never a zero guessed from a missing read ───────
  // The stored row says why a member could not be read: a session that has
  // expired, a broker that did not answer, or nothing stored yet. Each is its
  // own state with its own reason in plain words. A member whose numbers cannot
  // be read is never shown as 0.00%.
  const err = str(state?.last_error);
  // A read only counts as FAILED when the stored row says so: status "waiting"
  // is a read that did not answer, and "none" with an error is an account that
  // was never readable. A row that is complete or partial carries real stored
  // trades and a real balance, so its old error text is history, not its state.
  const status = str(state?.status);
  const readFailed = status === 'waiting' || (status === 'none' && !!err);
  const sessionDead = readFailed && /no account connected|session|expired|re-?enter|login/i.test(err);
  const tempDown = readFailed && !sessionDead && /502|504|429|not answering|rate limit|timed out|could not be read/i.test(err);
  const unreadable = (stateKey: string, label: string, reason: string) => ({
    ...base,
    state: stateKey,
    state_label: label,
    reason,
    ranked: false,
    rank: null,
    gain_pct: null,
    start_balance: null,
    balance_now: balanceNow,
  });

  if (sessionDead) {
    return unreadable(
      'needs_reconnect',
      'Needs reconnect',
      'Their stored MT5 session has expired, so their trades cannot be read until they reconnect their account.',
    );
  }
  if (tempDown) {
    return unreadable(
      'temporarily_unavailable',
      'Temporarily unavailable',
      'The broker did not answer for this account in the last refresh. It is retried, never counted as zero.',
    );
  }
  if (readFailed && !tempDown) {
    // A read that failed for any other reason is still not a zero: the member's
    // account simply could not be read, and it is tried again.
    return unreadable(
      'temporarily_unavailable',
      'Temporarily unavailable',
      err || 'This account could not be read in the last refresh. It is retried, never counted as zero.',
    );
  }
  if (!storedAny || balanceNow == null) {
    return unreadable(
      'no_history',
      'No readable history',
      balanceNow == null
        ? 'No balance has been read for this account yet, so the opening balance cannot be worked out.'
        : 'No closed trades or complete history are stored for this account yet.',
    );
  }

  // A session that reads and stored history, with nothing closed in the window,
  // has simply not traded yet inside it: that is a trade count, never a missing
  // history.
  if (trades === 0) {
    return {
      ...base,
      state: 'not_enough_trades',
      state_label: 'Not enough trades (0)',
      reason: 'No positions have been closed inside the window yet.',
      ranked: false,
      rank: null,
      gain_pct: null,
      gain_pct_unadjusted: null,
      start_balance: null,
      start_source: null,
      deposits_in_window: depositsIn,
      denominator: null,
      adjusted_for_deposits: depositsIn > 0,
      balance_now: r2(balanceNow as number),
      history_complete: state?.complete === true,
    };
  }

  // ── The opening balance: the ledger first, the balance as the fallback ─────
  //
  // The ledger figure is the account's balance at the window's start, built from
  // its own stored entries: every cash movement before the window plus every
  // closed position's result before it. It is used only when the stored history
  // is complete AND the figures it implies — opening balance, window profit and
  // the cash moved inside the window — add back to the balance the account reads
  // now. When they do not, something is missing from the stored history and the
  // figure would be a guess, so the balance-derived value is used instead and the
  // row says which one it came from.
  const startMs = windowOf(g).startMs;
  const capitalBefore = r2(mine
    .filter((c: any) => {
      const ms = Date.parse(str(c.moved_at));
      return Number.isFinite(ms) && Number.isFinite(startMs) && ms < startMs;
    })
    .reduce((sum: number, c: any) => sum + (num(c.amount) || 0), 0));
  const profitAll = num(state?.profit_all);
  const ledgerStart = state?.complete === true && profitAll != null
    ? r2(profitAll - profit + capitalBefore)
    : null;
  const balanceStart = r2((balanceNow as number) - profit - netCapital);
  const reconciles = ledgerStart != null &&
    Math.abs(r2(ledgerStart + profit + netCapital - (balanceNow as number))) <=
      Math.max(1, Math.abs(balanceNow as number) * 0.01);
  const startBalance = reconciles ? (ledgerStart as number) : balanceStart;
  const startSource = reconciles ? 'ledger' : 'balance';

  // ── The denominator the owner has chosen ───────────────────────────────────
  //
  //   gain % = profit inside the window ÷ (opening balance + deposits inside it)
  //
  // Withdrawals are not subtracted. An account funded inside the window opens at
  // 0, so its denominator is its deposits — which is the point of the rule: a
  // member who joins with fresh money is measured against that money, never
  // against nothing (which is what made a $45 gain read as +4,365%).
  const denominator = startBalance == null ? null : r2(startBalance + depositsIn);
  const pct = gainOn(profit, denominator);
  // Kept for the owner's integrity sheet only: the same profit against the
  // opening balance alone, so the two readings can be compared side by side.
  const unadjusted = gainOn(profit, startBalance);
  const measured = {
    gain_pct: pct,
    gain_pct_unadjusted: unadjusted,
    start_balance: startBalance == null ? null : r2(startBalance),
    start_source: startSource,
    deposits_in_window: depositsIn,
    denominator,
    adjusted_for_deposits: depositsIn > 0,
    balance_now: r2(balanceNow as number),
    history_complete: state?.complete === true,
  };
  const checked = (reason: string) => ({
    ...base,
    state: 'needs_check',
    state_label: 'Needs check',
    reason,
    ranked: false,
    rank: null,
    ...measured,
  });

  // Nothing to measure against: an opening balance plus no deposit leaves a
  // denominator of zero or less, so no percentage could be true.
  if (denominator == null || !(denominator > 0)) {
    return checked(
      `Needs check: the opening balance ($${r2(startBalance ?? 0).toFixed(2)}) plus the $${depositsIn.toFixed(2)} deposited inside the window comes to $${r2(denominator ?? 0).toFixed(2)}, so there is nothing to measure the gain against.`,
    );
  }
  // A loss can never be deeper than the money that was there to lose.
  if (pct != null && pct < -100) {
    return checked(
      `Needs check: a loss of $${Math.abs(profit).toFixed(2)} is more than the $${denominator.toFixed(2)} the account had to trade with (opening $${r2(startBalance ?? 0).toFixed(2)} + $${depositsIn.toFixed(2)} deposited), which cannot be right.`,
    );
  }
  if (pct != null && pct > 1000) {
    return checked(
      `Needs check: ${pct.toFixed(2)}% on $${denominator.toFixed(2)} (opening $${r2(startBalance ?? 0).toFixed(2)} + $${depositsIn.toFixed(2)} deposited) is above the 1,000% sanity ceiling.`,
    );
  }
  const lastClose = Date.parse(str(state?.latest_closed_at));
  return {
    ...base,
    ...measured,
    last_close_ms: Number.isFinite(lastClose) ? lastClose : null,
    state: base.below_min ? 'not_enough_trades' : 'ranked',
    state_label: base.below_min ? 'Not enough trades' : 'Ranked',
    reason: base.below_min
      ? `${trades} of ${num(g?.min_trades) || 0} trades counted inside the window.`
      : null,
    ranked: !base.below_min,
    rank: null,
    // Flagged for the owner's own eye, never excluded: a gain above 100%.
    over_100: pct != null && pct > 100,
    history_complete: state?.complete === true,
  };
}

// ── Ordering: ranked first, unranked below, never a tie left silent ─────────
export function rankRows(rows: any[]) {
  const ranked = rows.filter((r) => r.state === 'ranked').sort(compareRows);
  const below = rows
    .filter((r) => r.state === 'not_enough_trades')
    .sort((a, b) => (b.trades || 0) - (a.trades || 0) || str(a.name).localeCompare(str(b.name)));
  // Everyone who could not be counted, in one order: nothing readable first,
  // then the broker's silence, then a session that needs the member themselves.
  // Figures that cannot be a real return, with their own numbers and reason.
  const check = rows.filter((r) => r.state === 'needs_check');
  const none = rows.filter((r) => r.state === 'no_history');
  const temp = rows.filter((r) => r.state === 'temporarily_unavailable');
  const reconnect = rows.filter((r) => r.state === 'needs_reconnect');

  let rank = 0;
  let ties = 0;
  for (let i = 0; i < ranked.length; i += 1) {
    rank += 1;
    ranked[i].rank = rank;
    const prev = ranked[i - 1];
    if (prev && levelAfterBreaks(prev, ranked[i])) {
      prev.tie = true;
      ranked[i].tie = true;
      ties += 1;
    }
  }
  const ordered = [...ranked, ...below, ...check, ...none, ...temp, ...reconnect];
  return {
    rows: ordered,
    flagged: ordered.filter((r) => r.over_100).length,
    ties,
    ranked: ranked.length,
    // One count per state, so the board can never imply a zero it does not have.
    states: {
      ranked: ranked.length,
      not_enough_trades: below.length,
      needs_check: check.length,
      no_history: none.length,
      temporarily_unavailable: temp.length,
      needs_reconnect: reconnect.length,
    },
  };
}

// ── The one day a member's floor falls on, read position by position ────────
//
// Only members who opted in INSIDE the window need this, and only for that one
// date, so the cost is one extra read for the whole board (none at all when
// everybody joined before the window opened) rather than a read per member.
async function boundaryPositions(svc: any, g: any, entries: any[]) {
  const byUser: Record<string, any[]> = {};
  const need: { id: string; floorMs: number; day: string }[] = [];
  for (const e of entries) {
    const { floorMs, boundaryDay } = floorDays(g, e);
    if (!boundaryDay) continue;
    need.push({ id: str(e.user_id), floorMs, day: boundaryDay });
  }
  if (!need.length) return byUser;
  const ids = [...new Set(need.map((n) => n.id))].slice(0, BATCH);
  const from = new Date(Math.min(...need.map((n) => n.floorMs))).toISOString();
  const to = new Date(Math.max(...need.map((n) => Date.parse(`${n.day}T23:59:59.999Z`)))).toISOString();
  const page: any = await read(
    () => svc.entities.IbPosition.filter({ user_id: { $in: ids }, closed_at: { $gte: from, $lte: to } }, { limit: 500 }),
    { label: 'The trades closed since opting in' },
  );
  for (const row of rowsOf(page)) {
    const id = str(row.user_id);
    (byUser[id] = byUser[id] || []).push(row);
  }
  return byUser;
}

// ── The balance each member's account last read ─────────────────────────────
//
// One member can hold more than one stored balance row. The one that counts is
// the NEWEST read — never whichever row happened to be written last in the page,
// which is how an old balance could stand in for the live one and turn a real
// return into an impossible one. One read for the whole board.
async function newestBalances(svc: any, ids: string[]) {
  const out: Record<string, any> = {};
  if (!ids.length) return out;
  const msOf = (v: any) => {
    const n = num(v);
    if (n == null) return 0;
    return n > 1e12 ? n : n * 1000;
  };
  let cursor: string | undefined;
  for (let page = 0; page < 2; page += 1) {
    const res: any = await read(
      () => svc.entities.PnlCache.filter(
        { owner_user_id: { $in: ids } },
        { limit: 500, ...(cursor ? { cursor } : {}) },
      ),
      { label: 'The stored balances' },
    );
    for (const row of rowsOf(res)) {
      const id = str(row.owner_user_id);
      if (!out[id] || msOf(row.synced_at) >= msOf(out[id].synced_at)) out[id] = row;
    }
    cursor = res?.next_cursor || undefined;
    if (!cursor) break;
  }
  return out;
}

// ── The window's figures, straight from the stored positions ────────────────
//
// rowFor is left exactly as it is: it is handed one day's worth of already
// counted, de-duplicated trades, so the auto board and the opt-in board rank
// with the very same code. The store's own `complete` and `profit_all` are kept,
// so the ledger check still reconciles against the app's real totals.
export function stateFromTrades(real: any, agg: any, g: any) {
  if (!agg || !(agg.trades > 0)) return real;
  const { firstDay } = windowDays(g);
  return {
    ...(real || {}),
    days: [{ date: firstDay, profit: agg.profit, trades: agg.trades, wins: agg.wins }],
    positions: agg.trades,
    latest_closed_at: agg.last_close_ms
      ? new Date(agg.last_close_ms).toISOString()
      : (real?.latest_closed_at ?? null),
  };
}

// ── Never an estimate ───────────────────────────────────────────────────────
//
// A figure that cannot be confirmed from the stored broker data is not printed:
// the row reads "Pending", it carries no percentage, and it stays out of the
// ranking. Only a row that reconciled is ranked, so the top three are always
// confirmed figures.
export function pendingUnlessRanked(row: any) {
  if (row?.state === 'ranked') return row;
  return {
    ...row,
    state_label: 'Pending',
    gain_pct: null,
    reason: row?.reason || 'Their figures cannot be confirmed from the stored broker data yet.',
  };
}

// ── One computation for the whole app ───────────────────────────────────────
export async function computeBoard(svc: any, g: any) {
  // ── Who is in ─────────────────────────────────────────────────────────────
  // An auto-entry giveaway has no entry rows at all: its entrants are the
  // members whose own stored broker positions show a trade inside the window.
  // Every line below this one is the single ranking both kinds of board share,
  // so the two can never calculate differently.
  const auto = g?.auto_enter === true;
  const entries = auto ? await autoEntrants(svc, g) : await optedInEntries(svc, g.id);
  const ids = entries.rows.map((e: any) => str(e.user_id)).filter(Boolean);
  const { states, pnl } = await storedInputs(svc, ids);
  // The newest balance read for each member, so a stale row can never stand in.
  const balances = await newestBalances(svc, ids);
  const capital = ids.length ? await readCapitalRows(svc, ids, 600) : [];
  const boundary = await boundaryPositions(svc, g, entries.rows);
  const raw = entries.rows.map((e: any) => {
    const id = str(e.user_id);
    // The auto board counts the member's own de-duplicated positions; the
    // opt-in board keeps reading the store exactly as it always has.
    const state = auto ? stateFromTrades(states[id], (entries as any).agg?.[id], g) : states[id];
    const row = rowFor(g, e, state, balances[id] || pnl[id], capital, boundary[id] || []);
    return auto ? pendingUnlessRanked(row) : row;
  });
  const ranked = rankRows(raw);
  const inputsReads = Math.max(1, Math.ceil(ids.length / BATCH)) * 2;
  return {
    // Every entrant on this board is scored from this one snapshot, and the
    // board prints it, so no two figures come from different moments.
    at: new Date().toISOString(),
    rows: ranked.rows,
    states: ranked.states,
    flagged: ranked.flagged,
    ties: ranked.ties,
    entrants: entries.rows.length,
    reads: entries.reads + (ids.length ? inputsReads : 0) + (ids.length ? Math.max(1, Math.ceil(ids.length / BATCH)) : 0) +
      (ids.length ? 1 : 0),
  };
}

async function getBoard(svc: any, giveawayId: string) {
  const page = await read(
    () => svc.entities.GiveawayBoard.filter({ key: boardKey(giveawayId) }, { limit: 5, sort: '-at' }),
    { label: 'The giveaway board' },
  );
  const rows = rowsOf(page);
  // A frozen snapshot always wins. Two people opening a brand-new giveaway in
  // the same second can each leave a row behind, and an empty duplicate must
  // never stand in front of the board that was frozen at the close.
  return rows.find((r: any) => r.frozen === true) || rows[0] || null;
}

// The one invocation allowed to recompute claims the board for twenty seconds.
// Everyone else — including ten members opening it in the same second — is
// served the row already stored, so a busy minute costs one computation, not ten.
async function claimBoard(svc: any, giveawayId: string, board: any) {
  const now = new Date().toISOString();
  if (!board) {
    await svc.entities.GiveawayBoard.create({ key: boardKey(giveawayId), giveaway_id: giveawayId, computing_at: now, rows: [], waiting: 0, flagged: 0, frozen: false }).catch(() => null);
    const check = await getBoard(svc, giveawayId);
    return str(check?.computing_at) === now;
  }
  const claimedAt = Date.parse(str(board.computing_at));
  if (Number.isFinite(claimedAt) && Date.now() - claimedAt < CLAIM_MS) return false;
  await svc.entities.GiveawayBoard.update(board.id, { computing_at: now }).catch(() => null);
  const check = await getBoard(svc, giveawayId);
  return str(check?.computing_at) === now;
}

export async function readBoard(svc: any, g: any, opts: { force?: boolean } = {}) {
  const board = await getBoard(svc, g.id);
  if (board?.frozen && Array.isArray(board.rows) && board.rows.length) return { board, computed: false, frozen: true };
  const fresh = board?.at && Date.now() - Date.parse(str(board.at)) < BOARD_TTL_MS;
  // A member pressing Refresh asks for the board as it stands, so the saved copy
  // is skipped for that one call. The board's own minute-long schedule is
  // untouched — nothing but that press ever asks for a fresh computation early.
  if (fresh && !opts.force) return { board, computed: false, frozen: false };
  if (stateOf(g) === 'upcoming') {
    // Nothing to rank before the window opens, so nothing is computed either.
    return { board, computed: false, frozen: false };
  }
  const claimed = await claimBoard(svc, g.id, board);
  if (!claimed) return { board, computed: false, frozen: false };

  const next = await computeBoard(svc, g);
  const finished = stateOf(g) === 'finished';
  const payload = {
    at: next.at,
    computing_at: null,
    rows: next.rows,
    waiting: next.waiting,
    flagged: next.flagged,
    reads: next.reads,
    frozen: finished,
  };
  if (board) await svc.entities.GiveawayBoard.update(board.id, payload).catch(() => null);
  else await svc.entities.GiveawayBoard.create({ key: boardKey(g.id), giveaway_id: g.id, ...payload }).catch(() => null);
  if (finished && !str(g.board_frozen_at)) {
    await svc.entities.Giveaway.update(g.id, { board_frozen_at: next.at }).catch(() => null);
  }
  return { board: { ...(board || {}), ...payload }, computed: true, frozen: finished, ties: next.ties, entrants: next.entrants };
}

// Opting in or out changes the board at once; the next open recomputes instead
// of waiting for the minute to run out.
export async function markBoardStale(svc: any, giveawayId: string) {
  await svc.entities.GiveawayBoard.updateMany(
    { key: boardKey(giveawayId), frozen: { $ne: true } },
    { $set: { at: '2000-01-01T00:00:00.000Z' } },
  ).catch(() => null);
}

export async function freezeBoard(svc: any, g: any) {
  const next = await computeBoard(svc, g);
  const payload = {
    at: next.at,
    computing_at: null,
    rows: next.rows,
    waiting: next.waiting,
    flagged: next.flagged,
    reads: next.reads,
    frozen: true,
  };
  const board = await getBoard(svc, g.id);
  if (board) await svc.entities.GiveawayBoard.update(board.id, payload).catch(() => null);
  else await svc.entities.GiveawayBoard.create({ key: boardKey(g.id), giveaway_id: g.id, ...payload }).catch(() => null);
  await svc.entities.Giveaway.update(g.id, { board_frozen_at: next.at }).catch(() => null);
  return { ...payload, ties: next.ties, entrants: next.entrants };
}