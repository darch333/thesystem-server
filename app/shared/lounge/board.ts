// The lounge engine: who trades, how the boards are ranked, the badges and the
// winners.
//
// Only real closed trades count: a trade with a real result (a number in
// `profit`) on a real date. Rows still waiting for a result, sample data and
// anything without a recorded outcome are ignored. A trade belongs to its
// `owner_user_id` when it has one (synced from the broker) and to whoever
// logged it otherwise, so the owner of the account is always on their own row.
//
// Closed trades come from the two places a closed trade really lives: rows
// written to TradeJournal (a hand-logged trade, or the broker sync), and the
// FXRelayer closed deals the journal itself reads, which are stored per member
// in FxHistoryCache. The second source is what the journal is showing on a
// connected account, so the board ranks those same trades.
//
// Ranking is profit as a percent of the member's own account size, so a small
// account and a large one compete on the same scale.

import { dateIso, dateToMs, type Period, recentClosedPeriods } from "./periods.ts";
import { historyTrades } from "./history.ts";
import { gainPct, isRealClose, realCloses, rowKey, startingBalance, tradeTime } from "./gain.ts";

export const ACHIEVEMENTS = [
  { key: "first_trade", title: "First Trade", desc: "Closed your first real trade on a connected account.", icon: "flag" },
  { key: "first_win", title: "First Win", desc: "Banked your first winning trade.", icon: "trophy" },
  { key: "five_streak", title: "Five in a Row", desc: "Five consecutive winning trades.", icon: "flame" },
  { key: "ten_trades", title: "Ten Deep", desc: "Ten closed real trades.", icon: "layers" },
  { key: "fifty_trades", title: "Half Century", desc: "Fifty closed real trades.", icon: "medal" },
  { key: "profit_100", title: "First $100", desc: "Reached $100 in cumulative net profit.", icon: "dollar" },
  { key: "profit_1000", title: "Four Figures", desc: "Reached $1,000 in cumulative net profit.", icon: "gem" },
  { key: "golden_month", title: "Golden Month", desc: "A calendar month in net profit with at least 10 trades.", icon: "sun" },
  { key: "iron_discipline", title: "Iron Discipline", desc: "Risk discipline of 80+ across 20 or more trades in a month.", icon: "shield" },
];

const r2 = (v: number) => Math.round(v * 100) / 100;

export function isWin(t: any): boolean {
  if (t?.outcome === "win") return true;
  if (t?.outcome === "loss") return false;
  return (Number(t?.profit) || 0) > 0;
}

// A real closed trade: a recorded result on a recorded day. The rule itself
// lives in one place (gain.ts) so Home and the board can never disagree.
export function isRealClosed(t: any): boolean {
  return isRealClose({ ...t, pair: t?.pair ?? t?.symbol });
}

export function memberOf(t: any): string | null {
  return t?.owner_user_id || t?.created_by_id || null;
}

async function loadAll(entity: any, query: any, fields: string[], cap = 20000) {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 60 && out.length < cap; i++) {
    const page = await entity.filter(query, { limit: 500, cursor, fields });
    out.push(...(page?.items ?? page ?? []));
    if (!page?.has_more) break;
    cursor = page.next_cursor;
  }
  return out;
}


async function loadPages(entity: any, query: any, opts: any, cap: number) {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 40 && out.length < cap; i++) {
    const page = await entity.filter(query, { ...opts, ...(cursor ? { cursor } : {}) }).catch(() => null);
    if (!page) break;
    out.push(...(page?.items ?? (Array.isArray(page) ? page : [])));
    if (Array.isArray(page) || !page?.has_more || !page?.next_cursor) break;
    cursor = page.next_cursor;
  }
  return out;
}

const DAY = 86400000;
const dayMs = (v: any) => {
  const ms = Date.parse(String(v || "").slice(0, 10));
  return Number.isFinite(ms) ? ms : null;
};
const sigOf = (owner: string, symbol: any, volume: any, profit: any) =>
  `${owner}|${String(symbol || "").toUpperCase()}|${(Number(volume) || 0).toFixed(2)}|${(Number(profit) || 0).toFixed(2)}`;

// IB-stored closed positions that no other source already holds. A position
// counts once: it is skipped when its ticket is already known, or when the same
// member already has the same instrument, size and result on that day or the
// day either side (a trade can close after midnight). Matching is by count, so
// two genuinely identical trades are both kept when both sources hold both.
export function ibOnlyTrades(ibRows: any[], known: any[]): any[] {
  const ids = new Set<string>();
  const counts = new Map<string, number>();
  for (const t of known) {
    for (const id of [t?.external_id, t?.position_id, t?.ticket]) if (id) ids.add(String(id));
    const owner = memberOf(t);
    if (!owner) continue;
    const d = dayMs(t?.trade_date || t?.closed_at || t?.placed_at);
    if (d === null) continue;
    const key = `${sigOf(owner, t?.symbol || t?.pair, t?.volume, t?.profit)}|${d}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const out: any[] = [];
  for (const r of ibRows || []) {
    const owner = r?.user_id;
    const closed = r?.closed_at;
    if (!owner || !closed || !r?.symbol || r?.profit === null || r?.profit === undefined || !Number.isFinite(Number(r?.profit))) continue;
    const idHit = [r.ticket, r.position_id].some((id) => id && ids.has(String(id)));
    if (idHit) continue;
    const d = dayMs(closed);
    if (d === null) continue;
    const base = sigOf(owner, r.symbol, r.volume, r.profit);
    let matched = false;
    for (const off of [0, -DAY, DAY]) {
      const key = `${base}|${d + off}`;
      const n = counts.get(key) || 0;
      if (n > 0) { counts.set(key, n - 1); matched = true; break; }
    }
    if (matched) continue;
    const profit = Number(r.profit);
    out.push({
      owner_user_id: owner,
      external_id: r.ticket || r.position_id || null,
      symbol: r.symbol,
      volume: Number(r.volume) || 0,
      profit,
      outcome: profit > 0 ? "win" : profit < 0 ? "loss" : "breakeven",
      trade_date: String(closed).slice(0, 10),
      closed_at: closed,
      source: "ib",
    });
  }
  return out;
}

function listOf(page: any): any[] {
  return page?.items ?? (Array.isArray(page) ? page : []) ?? [];
}

// Risk discipline for a set of trades — sizing consistency plus loss control.
function disciplineOf(trades: any[]): number {
  const vols = trades.map((t) => Number(t.volume)).filter((v) => v > 0);
  let consistency = 1;
  if (vols.length >= 2) {
    const mean = vols.reduce((s, v) => s + v, 0) / vols.length;
    const variance = vols.reduce((s, v) => s + (v - mean) ** 2, 0) / vols.length;
    consistency = mean > 0 ? Math.max(0, Math.min(1, 1 - Math.sqrt(variance) / mean)) : 1;
  }
  let grossWin = 0, wins = 0, maxLoss = 0;
  for (const t of trades) {
    const p = Number(t.profit) || 0;
    if (p > 0) { grossWin += p; wins++; } else if (p < 0 && -p > maxLoss) maxLoss = -p;
  }
  const avgWin = wins ? grossWin / wins : 0;
  let lossControl = 0.5;
  if (maxLoss === 0 && trades.length > 0) lossControl = 1;
  else if (maxLoss > 0 && avgWin > 0) lossControl = Math.max(0.2, Math.min(1, 1 - Math.max(0, maxLoss / avgWin - 1.5) / 3.5));
  return Math.round(100 * (0.5 * consistency + 0.5 * lossControl));
}

// Everything the engine needs, read once.
export async function loadLounge(svc: any) {
  const t0 = Date.now();
  const timed = <T>(label: string, p: Promise<T>): Promise<T> =>
    p.then((v: any) => { console.log("loungeStats.load", label, Date.now() - t0, "ms", Array.isArray(v) ? v.length : ""); return v; });
  const [usersPage, journalRows, historyRows, accountRows, awardRows, winnerRows, ibRows, pnlRows] = await Promise.all([
    timed("users", svc.entities.User.list().catch(() => [])),
    // Every field the one gain rule reads: the close moment (a position's
    // identity), the account it was taken on, and the ids a duplicate can hide
    // behind. Without these the rule cannot tell one position from two copies of
    // it, and a trade stored twice would be counted twice.
    timed("journal", loadAll(svc.entities.TradeJournal, {}, [
      "owner_user_id",
      "created_by_id",
      "symbol",
      "outcome",
      "profit",
      "volume",
      "trade_date",
      "closed_at",
      "placed_at",
      "external_id",
      "position_id",
      "ticket",
      "broker_account_id",
      "broker_login_masked",
    ])),
    timed("history", loadPages(svc.entities.FxHistoryCache, {}, { sort: "-synced_at", limit: 200 }, 2000)),
    timed("accounts", loadAll(svc.entities.FxAccount, {}, ["owner_user_id", "balance", "currency", "active", "synced_at", "updated_date"], 1000)),
    svc.entities.AchievementAward
      .filter({}, { limit: 5000, fields: ["award_key", "owner_user_id", "achievement_key", "earned_at"] })
      .then(listOf)
      .catch(() => []),
    svc.entities.LoungeWinner.filter({}, { limit: 500 }).then(listOf).catch(() => []),
    // The durable closed positions the IB reader stores. A member whose history
    // snapshot is stale (broker not answering, session closed) still has their
    // closed trades here, so the board no longer misses them.
    timed("ibpositions", loadAll(svc.entities.IbPosition, {}, ["user_id", "ticket", "position_id", "symbol", "volume", "profit", "closed_at", "opened_at"], 50000).catch(() => [])),
    // The balance each member's account last read, from the store the giveaway
    // board uses. Used only where the account row itself holds no real balance.
    timed("pnl", loadAll(svc.entities.PnlCache, {}, ["owner_user_id", "balance", "currency", "synced_at"], 5000).catch(() => [])),
  ]);

  // The journal's own closed trades: the rows it stored, plus the FXRelayer
  // deals it shows from the stored history. Each deal is counted once, and a
  // deal already written to TradeJournal is never counted twice.
  const stored = new Set(
    journalRows.map((t: any) => t?.external_id).filter(Boolean).map(String)
  );
  const fromHistory = historyTrades(historyRows).filter(
    (t: any) => !t.external_id || !stored.has(String(t.external_id))
  );
  const known = [...journalRows, ...fromHistory];
  const tradeRows = [...known, ...ibOnlyTrades(ibRows, known)];

  const members = new Map<string, any>();
  for (const u of listOf(usersPage)) {
    members.set(u.id, {
      name: u.username || u.full_name || (u.email ? String(u.email).split("@")[0] : "Member"),
      avatar_uri: u.avatar_uri || "",
      is_admin: u.role === "admin",
      private: u.leaderboard_visible === false,
      anonymous: u.leaderboard_anonymous === true,
    });
  }

  // Every MT5 account each member has, kept apart: a member with two accounts
  // has two rows and neither one borrows the other's figures. Nothing is merged
  // and nothing is dropped here — the board decides per account.
  const accountsByOwner = new Map<string, any[]>();
  for (const a of accountRows) {
    const owner = a?.owner_user_id;
    if (!owner) continue;
    if (!accountsByOwner.has(owner)) accountsByOwner.set(owner, []);
    accountsByOwner.get(owner)!.push({
      id: a.id,
      login: a.mt5_login ? String(a.mt5_login) : null,
      balance: a.balance,
      bonus: (a as any).bonus || 0,
      currency: a.currency || "USD",
      active: a.active === true,
      synced: Number(a.synced_at || Date.parse(a.updated_date) || 0) || 0,
    });
  }
  // Newest stored balance per member, and where an account row has none (a
  // wiped-to-zero read, or no account row at all) that balance stands in.
  const msOfSync = (v: any) => { const n = Number(v); return Number.isFinite(n) ? (n > 1e12 ? n : n * 1000) : 0; };
  const pnlByOwner = new Map<string, any>();
  for (const row of pnlRows || []) {
    const o = row?.owner_user_id;
    if (!o) continue;
    const prev = pnlByOwner.get(o);
    if (!prev || msOfSync(row.synced_at) >= msOfSync(prev.synced_at)) pnlByOwner.set(o, row);
  }
  for (const [owner, row] of pnlByOwner) {
    const bal = Number(row?.balance);
    if (!Number.isFinite(bal) || bal <= 0) continue;
    const list = accountsByOwner.get(owner);
    if (!list || !list.length) {
      accountsByOwner.set(owner, [{ id: "", login: null, balance: bal, bonus: 0, currency: row.currency || "USD", active: true, synced: msOfSync(row.synced_at) }]);
    } else if (!(Number(list[0].balance) > 0) && list.every((a: any) => !(Number(a.balance) > 0))) {
      for (const a of list) a.balance = bal;
    }
  }
  for (const list of accountsByOwner.values()) {
    list.sort((x, y) => (x.active === y.active ? y.synced - x.synced : x.active ? -1 : 1));
  }

  const byMember = new Map<string, any[]>();
  for (const t of tradeRows) {
    if (!isRealClosed(t)) continue;
    const owner = memberOf(t);
    if (!owner) continue;
    if (!byMember.has(owner)) byMember.set(owner, []);
    byMember.get(owner)!.push(t);
  }
  for (const list of byMember.values()) {
    list.sort((a, b) => {
      const da = dateToMs(a.trade_date) ?? 0;
      const db = dateToMs(b.trade_date) ?? 0;
      return da - db || String(a.created_date || "").localeCompare(String(b.created_date || ""));
    });
  }

  return { members, accountsByOwner, byMember, awards: awardRows, winners: winnerRows, trades: tradeRows };
}

// One board for one period: ONE ROW PER PERSON PER MT5 ACCOUNT.
//
// A row is keyed by the member and their account, and that key is what makes a
// second copy of the same account impossible — a refresh replaces a row, it
// never adds another. Profit is the real trading result counted once per
// position (gain.ts), and the percentage is that profit over the account's real
// starting balance; a member whose account has no real balance recorded gets no
// percentage at all rather than an invented one.
export function buildBoard(ctx: any, period: Period) {
  const rows: any[] = [];
  for (const [userId, trades] of ctx.byMember) {
    const member = ctx.members.get(userId);
    if (member?.private) continue;
    const accounts = ctx.accountsByOwner.get(userId) || [];

    // Which of the member's accounts a trade belongs to: the account it was
    // taken on, else the one its masked login names, else their main account.
    const accountOf = (t: any) => {
      const direct = accounts.find((a: any) => a.id === String(t?.broker_account_id || ""));
      if (direct) return direct;
      const masked = String(t?.broker_login_masked || "");
      if (masked) {
        const byLogin = accounts.find((a: any) => a.login && a.login.slice(-masked.length) === masked);
        if (byLogin) return byLogin;
      }
      return accounts[0] || null;
    };

    const buckets = new Map<string, any>();
    for (const t of realCloses(trades)) {
      const account = accountOf(t);
      const bucketKey = account?.id || "default";
      if (!buckets.has(bucketKey)) buckets.set(bucketKey, { account, all: [] });
      buckets.get(bucketKey).all.push(t);
    }

    for (const [bucketKey, bucket] of buckets) {
      const inPeriod = bucket.all.filter((t: any) => {
        const ms = tradeTime(t);
        return ms !== null && ms >= period.starts_ms && ms < period.ends_ms;
      });
      if (!inPeriod.length) continue;
      const net = inPeriod.reduce((s: number, t: any) => s + (Number(t.profit) || 0), 0);
      // Only accounts in profit for the period are shown on the board.
      if (!(r2(net) > 0)) continue;
      const allNet = bucket.all.reduce((s: number, t: any) => s + (Number(t.profit) || 0), 0);
      const wins = inPeriod.filter(isWin).length;
      const account = bucket.account;
      // The capital this period's profit was made on — the same rule Home reads.
      let start = startingBalance({ balance: account?.balance, bonus: account?.bonus, net: r2(allNet) });
      // A member who has withdrawn profit holds a balance below their all-time
      // profit, so the rule above has nothing to divide by and the row lost its
      // percentage. Fall back to the capital at the start of THIS period: the
      // balance now, less what the period itself (and anything since) made.
      if (start === null) {
        const since = bucket.all
          .filter((t: any) => { const ms = tradeTime(t); return ms !== null && ms >= period.starts_ms; })
          .reduce((s: number, t: any) => s + (Number(t.profit) || 0), 0);
        start = startingBalance({ balance: account?.balance, bonus: account?.bonus, net: r2(since) });
      }
      // An anonymous member keeps their row, rank and figures; only the name and
      // picture are replaced, by a stable alias so two anonymous rows never read
      // as the same person.
      const anonymous = member?.anonymous === true;
      rows.push({
        row_key: rowKey(userId, bucketKey === "default" ? null : bucketKey),
        user_id: userId,
        account_id: bucketKey === "default" ? null : bucketKey,
        name: anonymous ? `Anonymous #${String(userId).slice(-4)}` : member?.name || "Member",
        avatar_uri: anonymous ? "" : member?.avatar_uri || "",
        is_admin: Boolean(member?.is_admin),
        trades: inPeriod.length,
        wins,
        win_rate: Math.round((wins / inPeriod.length) * 100),
        net_profit: r2(net),
        account_size: start,
        currency: account?.currency || "USD",
        profit_pct: gainPct(r2(net), start),
      });
    }
  }

  // One row per person per account, whatever the trades did: the first row for a
  // key stands and any later copy of it is discarded, so the board cannot list
  // the same account twice however many times it is rebuilt.
  const byKey = new Map<string, any>();
  for (const row of rows) if (!byKey.has(row.row_key)) byKey.set(row.row_key, row);
  const unique = Array.from(byKey.values());

  // Percent first, biggest profit next, name last so ties always settle.
  unique.sort((a, b) => {
    const pa = a.profit_pct === null ? -Infinity : a.profit_pct;
    const pb = b.profit_pct === null ? -Infinity : b.profit_pct;
    return pb - pa || b.net_profit - a.net_profit || a.name.localeCompare(b.name);
  });
  unique.forEach((row, i) => { row.rank = i + 1; });
  return unique;
}

function monthOf(t: any): string {
  return String(t.trade_date || "").slice(0, 7);
}

// Every badge a member's real trades have earned, dated by the trade that
// earned it — so a badge awarded today for a trade from last March reads March.
export function evaluateAchievements(tradesAsc: any[]) {
  const out: Record<string, string> = {};
  if (!tradesAsc.length) return out;
  const at = (t: any) => dateIso(t.trade_date) || "";

  out.first_trade = at(tradesAsc[0]);
  const firstWin = tradesAsc.find(isWin);
  if (firstWin) out.first_win = at(firstWin);

  let streak = 0;
  for (const t of tradesAsc) {
    if (isWin(t)) {
      streak += 1;
      if (streak === 5 && !out.five_streak) out.five_streak = at(t);
    } else streak = 0;
  }
  if (tradesAsc.length >= 10) out.ten_trades = at(tradesAsc[9]);
  if (tradesAsc.length >= 50) out.fifty_trades = at(tradesAsc[49]);

  let cumulative = 0;
  for (const t of tradesAsc) {
    cumulative += Number(t.profit) || 0;
    if (cumulative >= 100 && !out.profit_100) out.profit_100 = at(t);
    if (cumulative >= 1000 && !out.profit_1000) out.profit_1000 = at(t);
  }

  // Per-month reads, in date order.
  const months = new Map<string, any[]>();
  for (const t of tradesAsc) {
    const key = monthOf(t);
    if (!key) continue;
    if (!months.has(key)) months.set(key, []);
    months.get(key)!.push(t);
  }
  for (const list of months.values()) {
    const last = list[list.length - 1];
    const net = list.reduce((s, t) => s + (Number(t.profit) || 0), 0);
    if (!out.golden_month && list.length >= 10 && net > 0) out.golden_month = at(last);
    if (!out.iron_discipline && list.length >= 20 && disciplineOf(list) >= 80) out.iron_discipline = at(last);
    if (out.golden_month && out.iron_discipline) break;
  }
  return out;
}

// Badges held in the database, merged with what the trades now prove. The
// stored value always wins for the date, so nothing is ever re-dated.
export function mergeAwards(storedRows: any[], computed: Map<string, Record<string, string>>) {
  const merged = new Map<string, Record<string, string>>();
  const put = (userId: string, key: string, earnedAt: string) => {
    if (!userId || !key) return;
    if (!merged.has(userId)) merged.set(userId, {});
    if (!merged.get(userId)![key]) merged.get(userId)![key] = earnedAt;
  };
  for (const row of storedRows) put(row.owner_user_id, row.achievement_key, row.earned_at || "");
  for (const [userId, keys] of computed) {
    for (const [key, earnedAt] of Object.entries(keys)) put(userId, key, earnedAt);
  }
  return merged;
}

// Persist anything newly proven, so a badge is written once and keeps its date.
export async function persistAwards(svc: any, storedRows: any[], computed: Map<string, Record<string, string>>) {
  const have = new Set(storedRows.map((a: any) => a.award_key));
  const fresh: any[] = [];
  for (const [userId, keys] of computed) {
    for (const [key, earnedAt] of Object.entries(keys)) {
      const award_key = `${userId}:${key}`;
      if (have.has(award_key)) continue;
      have.add(award_key);
      fresh.push({
        award_key,
        achievement_key: key,
        owner_user_id: userId,
        earned_at: earnedAt || new Date().toISOString(),
        month_key: (earnedAt || "").slice(0, 7),
      });
    }
  }
  if (fresh.length) {
    await svc.entities.AchievementAward.bulkCreate(fresh).catch(() => null);
  }
  return fresh.length;
}

// Crown the winner of every recently finished period that has no winner yet.
// A period with no closed trade crowns nobody, and a recorded winner is never
// touched again.
export async function recordWinners(svc: any, ctx: any, nowMs: number, weeks = 8, months = 6) {
  const existing = new Set(ctx.winners.map((w: any) => w.period_key));
  const fresh: any[] = [];
  const stamp = new Date(nowMs).toISOString();

  for (const [board, count] of [["weekly", weeks], ["monthly", months]] as [string, number][]) {
    for (const period of recentClosedPeriods(board as any, nowMs, count)) {
      if (existing.has(period.key)) continue;
      const best = buildBoard(ctx, period)[0];
      if (!best) continue;
      existing.add(period.key);
      fresh.push({
        period_key: period.key,
        board,
        period_label: period.label,
        starts_at: period.starts_at,
        ends_at: period.ends_at,
        user_id: best.user_id,
        name: best.name,
        avatar_uri: best.avatar_uri,
        profit_pct: best.profit_pct,
        trades: best.trades,
        win_rate: best.win_rate,
        recorded_at: stamp,
      });
    }
  }

  if (fresh.length) {
    await svc.entities.LoungeWinner.bulkCreate(fresh).catch(() => null);
  }
  return fresh;
}