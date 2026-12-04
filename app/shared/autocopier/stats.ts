// ONE ACCOUNT'S NUMBERS, FROM THE BROKER'S OWN DEALS.
//
// Shared by the autocopier's stats read and the 10x Challenge's account read, so
// both landing pages compute balance, closed trades, net P&L in money and pips,
// win rate and the open positions the same way — and neither can ever mix its
// figures with the other account's.
//
// Nothing here reads or writes an entity: it takes the broker's raw deals and
// positions and returns the shapes the screens draw.

import { signalPipSize } from '../tracking/pips.ts';

const round = (n: number) => Math.round(n * 100) / 100;

export function toIso(t: any): string | null {
  if (t === null || t === undefined) return null;
  if (typeof t === 'number') {
    const ms = t < 1e12 ? t * 1000 : t;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(t);
  return isNaN(d.getTime()) ? String(t) : d.toISOString();
}

function entryKind(e: any) {
  if (e === 0 || e === '0' || e === 'in') return 'in';
  if (e === 2 || e === '2' || e === 'inout') return 'inout';
  return 'out'; // 1, 3, 'out', 'out_by'
}

function sideOf(t: any) {
  const s = typeof t === 'string' ? t.toLowerCase() : t;
  if (s === 0 || s === '0' || s === 'buy') return 'buy';
  if (s === 1 || s === '1' || s === 'sell') return 'sell';
  return null;
}

// The signed pips from entry to exit, on the desk's one pip size.
export function pipsBetween(symbol: any, direction: any, entry: any, exit: any): number | null {
  const size = signalPipSize(String(symbol || ''));
  const a = Number(entry);
  const b = Number(exit);
  if (!size || !Number.isFinite(a) || !Number.isFinite(b)) return null;
  const dir = direction === 'sell' ? -1 : 1;
  return Number((((b - a) / size) * dir).toFixed(1));
}

// The closed trades: each position's entry deal paired with its last exit deal,
// its money from the sum of every deal on that position, its pips from entry to
// exit. Open positions are never counted here.
export function closedFromDeals(deals: any[], balance: number | null) {
  const groups = new Map<string, any[]>();
  for (const d of deals || []) {
    if (!d || typeof d !== 'object') continue;
    const pid = d.position_id ?? d.ticket;
    if (pid === null || pid === undefined) continue;
    const key = String(pid);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(d);
  }

  const closed: any[] = [];
  for (const [pid, ds] of groups) {
    const ins = ds.filter((d) => ['in', 'inout'].includes(entryKind(d.entry)));
    const outs = ds.filter((d) => entryKind(d.entry) === 'out');
    if (!ins.length || !outs.length) continue;
    const inDeal = ins[0];
    const sorted = [...outs].sort((a, b) => (toIso(a.time) || '').localeCompare(toIso(b.time) || ''));
    const exitDeal = sorted[sorted.length - 1];
    const profit = round(
      ds.reduce((sum, d) => sum + (Number(d.profit) || 0) + (Number(d.commission) || 0) + (Number(d.swap) || 0), 0),
    );
    const direction = sideOf(inDeal.type);
    closed.push({
      ticket: pid,
      symbol: inDeal.symbol ?? null,
      direction,
      volume: inDeal.volume ?? null,
      entry_price: inDeal.price ?? null,
      sl: inDeal.sl ?? null,
      tp: inDeal.tp ?? null,
      exit_price: exitDeal.price ?? null,
      profit,
      pips: pipsBetween(inDeal.symbol, direction, inDeal.price, exitDeal.price),
      outcome: profit > 0 ? 'win' : profit < 0 ? 'loss' : 'breakeven',
      risk_pct: profit < 0 && balance && balance > 0 ? Math.round((Math.abs(profit) / balance) * 10000) / 100 : null,
      opened_at: toIso(inDeal.time),
      closed_at: toIso(exitDeal.time),
    });
  }
  closed.sort((a, b) => (b.closed_at || '').localeCompare(a.closed_at || ''));
  return closed;
}

export function openFromPositions(positions: any[]) {
  return (positions || []).map((p) => ({
    ticket: p?.ticket ?? null,
    symbol: p?.symbol ?? null,
    type: sideOf(p?.type),
    volume: p?.volume ?? null,
    open_price: p?.open_price ?? p?.price_open ?? null,
    current_price: p?.current_price ?? p?.price_current ?? null,
    sl: p?.sl ?? null,
    tp: p?.tp ?? null,
    profit: p?.profit ?? null,
  }));
}

// Everything a landing page shows for one account.
export function computeAccountStats({
  deals,
  positions,
  balance,
  riskPercent = null,
  currency = null,
}: {
  deals: any[];
  positions: any[] | null;
  balance: number | null;
  riskPercent?: number | null;
  currency?: string | null;
}) {
  const closeList = closedFromDeals(deals, balance);
  const open = openFromPositions(positions || []);

  const wins = closeList.filter((t) => t.outcome === 'win').length;
  const losses = closeList.filter((t) => t.outcome === 'loss');
  const lossPcts = losses.map((t) => t.risk_pct).filter((v) => v !== null);
  const pipsTotal = closeList.reduce((sum, t) => sum + (Number(t.pips) || 0), 0);
  const floating = Array.isArray(positions)
    ? round(positions.reduce((sum, p) => sum + (Number(p?.profit) || 0) + (Number(p?.swap) || 0), 0))
    : null;

  const stats = {
    total_trades: closeList.length,
    closed: closeList.length,
    open_count: open.length,
    risk_percent: riskPercent,
    wins,
    losses: losses.length,
    breakeven: closeList.filter((t) => t.outcome === 'breakeven').length,
    win_rate: closeList.length ? Math.round((wins / closeList.length) * 100) : null,
    net_profit: round(closeList.reduce((sum, t) => sum + (Number(t.profit) || 0), 0)),
    pips_total: round(pipsTotal),
    avg_risk_pct: lossPcts.length
      ? Math.round((lossPcts.reduce((a: number, b: any) => a + Number(b), 0) / lossPcts.length) * 100) / 100
      : null,
    floating_pnl: floating,
    currency,
  };

  return { stats, open, trades: closeList };
}