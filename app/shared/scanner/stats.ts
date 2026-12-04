// Performance arithmetic, in one place.
//
// The backtester, the forward tracker and the performance page all report the
// same numbers, so they are computed the same way — from a list of closed trades
// carrying an R multiple.

export interface TradeOutcomeRow {
  r_multiple: number | null;
  status: string;
  opened_at: string;
}

export interface PerformanceStats {
  trades: number;
  wins: number;
  losses: number;
  expired: number;
  win_rate: number | null;
  avg_win: number | null;
  avg_loss: number | null;
  expectancy: number | null;
  profit_factor: number | null;
  max_drawdown: number | null;
  net_r: number;
  equity: { index: number; r: number; cumulative: number }[];
}

const round = (n: number, dp = 2) => Number(n.toFixed(dp));

export function performanceStats(rows: TradeOutcomeRow[]): PerformanceStats {
  const closed = rows
    .filter((r) => Number.isFinite(Number(r.r_multiple)) && r.status !== "active")
    .sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));

  const wins = closed.filter((r) => r.status === "won");
  const losses = closed.filter((r) => r.status === "lost");
  const expired = closed.filter((r) => r.status === "expired");

  const grossWin = wins.reduce((a, r) => a + Math.abs(Number(r.r_multiple)), 0);
  const grossLoss = losses.reduce((a, r) => a + Math.abs(Number(r.r_multiple)), 0);

  // Expired trades are settled at whatever they were worth when the window ran
  // out, so they count in the expectancy but not as a win or a loss.
  const netR = closed.reduce((a, r) => a + Number(r.r_multiple), 0);

  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  const equity = closed.map((r, i) => {
    cumulative += Number(r.r_multiple);
    peak = Math.max(peak, cumulative);
    maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
    return { index: i + 1, r: round(Number(r.r_multiple)), cumulative: round(cumulative) };
  });

  const decisive = wins.length + losses.length;

  return {
    trades: closed.length,
    wins: wins.length,
    losses: losses.length,
    expired: expired.length,
    win_rate: decisive ? round((wins.length / decisive) * 100, 1) : null,
    avg_win: wins.length ? round(grossWin / wins.length) : null,
    avg_loss: losses.length ? round(-grossLoss / losses.length) : null,
    expectancy: closed.length ? round(netR / closed.length) : null,
    profit_factor: grossLoss > 0 ? round(grossWin / grossLoss) : grossWin > 0 ? null : null,
    max_drawdown: closed.length ? round(maxDrawdown) : null,
    net_r: round(netR),
    equity,
  };
}

// Group a set of trades by one of their fields and report each group's stats.
export function groupStats<T extends TradeOutcomeRow>(
  rows: T[],
  keyOf: (row: T) => string | null | undefined,
): { key: string; stats: PerformanceStats }[] {
  const buckets = new Map<string, T[]>();
  rows.forEach((r) => {
    const k = keyOf(r);
    if (!k) return;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k)!.push(r);
  });
  return [...buckets.entries()]
    .map(([key, list]) => ({ key, stats: performanceStats(list) }))
    .sort((a, b) => (b.stats.expectancy ?? -99) - (a.stats.expectancy ?? -99));
}