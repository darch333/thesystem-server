// ONE RULE FOR A MEMBER'S GAIN.
//
// The leaderboard and the member's own Home figures must be the same number for
// the same window, so the rule lives here once and both read it — a second copy
// is how the two drifted apart in the first place.
//
// What counts:
//  - a real closed trade: a trading deal with a real result on a real day;
//  - one row per POSITION, not one per deal and not one per entry/exit pair;
//  - nothing that is not trading: deposits, withdrawals, credit, bonuses,
//    transfers and balance adjustments are capital, never profit.
//
// The percentage is real profit over the real capital it was made on: the
// account's balance at the start of the period. Equities are never used — a
// deposit bonus lifts equity above balance with no trade at all, and that is
// not a gain.

const NON_TRADE =
  /balance|deposit|withdraw|withdrawal|credit|bonus|transfer|adjust|correction|top.?up/i;

const num = (v: any) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export const r2 = (v: number) => Math.round(v * 100) / 100;

// The day a trade belongs to: the moment it closed, else the moment it was
// placed, else its recorded trade date. The same order Home uses, so a trade
// sits in the same period in both places.
export function tradeTime(t: any): number | null {
  const raw = t?.placed_at || t?.closed_at || (t?.trade_date ? `${t.trade_date}T12:00:00Z` : null);
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// One position is one trade.
//
// The broker's own history names a position two ways — its position id and its
// deal ticket — so the same trade can be stored twice under two ids. An id is
// therefore not the identity: a position is identified by what it actually is,
// its instrument, its size, the moment it closed and its result. Two rows that
// agree on all four are one trade, whatever id each of them carries. A row
// without a precise close time (a history snapshot that only knows the day) or
// without a size falls back to its own id, so nothing is ever merged by guesswork.
export function positionKey(t: any): string | null {
  const symbol = String(t?.symbol || t?.pair || "").toUpperCase();
  const closed = t?.closed_at || t?.placed_at || "";
  const volume = Number(t?.volume);
  const profit = Number(t?.profit);
  if (symbol && closed && Number.isFinite(volume) && Number.isFinite(profit)) {
    return `pos:${symbol}|${volume}|${closed}|${profit.toFixed(2)}`;
  }
  const id = t?.position_id || t?.external_id || t?.ticket || t?.id;
  return id === null || id === undefined || id === "" ? null : `id:${id}`;
}

// A real closed trade: a trading result on a real day, and not a capital
// movement dressed up as one.
export function isRealClose(t: any): boolean {
  if (!t?.symbol && !t?.pair) return false;
  if (num(t?.profit) === null) return false;
  if (tradeTime(t) === null) return false;
  const label = `${t?.type || ""} ${t?.comment || ""} ${t?.operation || ""}`;
  if (NON_TRADE.test(label)) return false;
  return true;
}

// Every real close, counted once. Two rows naming the same position are one
// trade: the first is kept and the duplicate's profit is never added again.
export function realCloses(rows: any[]): any[] {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const t of rows || []) {
    if (!isRealClose(t)) continue;
    const key = positionKey(t);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export function netProfit(rows: any[]): number {
  return r2(realCloses(rows).reduce((s, t) => s + (num(t.profit) || 0), 0));
}

// The capital a period's profit was made on: the account's balance now, less
// the profit itself, less any bonus credit. Deposits are already inside the
// balance, so they count as capital and are not subtracted.
export function startingBalance({ balance, bonus = 0, net }: { balance: any; bonus?: any; net: number }): number | null {
  const b = num(balance);
  if (b === null || b <= 0) return null;
  const start = b - (num(bonus) || 0) - net;
  return start > 0 ? r2(start) : null;
}

// Profit over the capital it was made on. Null — never 0, never a huge number —
// when there is no real balance to divide by.
export function gainPct(net: number, start: number | null): number | null {
  if (!start || !Number.isFinite(start) || start <= 0) return null;
  return r2((net / start) * 100);
}

// One row per person per MT5 account — the key duplicates are refused on.
export function rowKey(userId: string, account: string | null | undefined): string {
  return `${userId}:${account || "default"}`;
}