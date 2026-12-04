// One reading of a member's real trades, shared by every screen that shows
// their results — the admin console's client rows included.
//
// The trades are the broker's own fills, exactly as the member's journal reads
// them: a closed trade is a deal that exits a position (entry 1 or 3) on a real
// symbol, its direction and entry price taken from the deal that opened the
// same position. Where no broker snapshot is stored for the member, the closed
// platform orders and the member's hand-logged journal entries stand in, each
// counted once by its ticket so nothing is double-counted.
//
// The outcome rule is the desk's: a closed trade in profit is a win, one at a
// loss is a loss, exactly flat is break-even, and an open trade is counted as
// open — never as a win or a loss. A figure that is genuinely not stored is
// reported as unavailable (a null total), never as zero.

import { signalPipSize } from '../tracking/highWater.ts';

const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const round1 = (v: number) => Math.round(v * 10) / 10;
const round2 = (v: number) => Math.round(v * 100) / 100;

// The move from entry to exit in pips, signed in the trade's direction.
export function tradePips(symbol: any, direction: any, entry: any, exit: any): number | null {
  const a = num(entry);
  const b = num(exit);
  if (a == null || b == null || a <= 0 || b <= 0) return null;
  const size = signalPipSize(String(symbol || '')) || 1;
  const move = (b - a) / size;
  const signed = direction === 'sell' ? -move : move;
  return round1(signed);
}

// How a closed trade is classed: the money it made decides, and a hand-logged
// trade with no money figure falls back to the outcome the member recorded.
function outcomeOf(t: any): 'win' | 'loss' | 'breakeven' | null {
  if (t.profit != null) return t.profit > 0 ? 'win' : t.profit < 0 ? 'loss' : 'breakeven';
  if (t.outcome === 'win' || t.outcome === 'loss' || t.outcome === 'breakeven') return t.outcome;
  return null;
}

const isoFromSeconds = (t: any) => (num(t) != null ? new Date(Number(t) * 1000).toISOString() : null);

// Closed trades out of a broker deal list, read exactly like the journal does.
export function closedTradesFromDeals(deals: any[]): any[] {
  const entryByPosition: Record<string, any> = {};
  for (const d of deals || []) {
    if (d?.entry !== 0 || d?.position_id == null) continue;
    if (!entryByPosition[d.position_id]) entryByPosition[d.position_id] = d;
  }
  const seen = new Set<string>();
  const out: any[] = [];
  for (const d of deals || []) {
    if (!d?.symbol) continue;
    if (d.entry !== 1 && d.entry !== 3) continue;
    // Snapshots overlap — the same exit deal can appear in several of them.
    const key = `pos:${d.position_id ?? d.ticket}:${d.time ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const open = d.position_id != null ? entryByPosition[d.position_id] : null;
    const direction = open?.type === 0 ? 'buy' : open?.type === 1 ? 'sell' : null;
    out.push({
      key,
      ticket: d.ticket != null ? String(d.ticket) : null,
      // The broker's position id — what a platform order stores as its ticket,
      // so an order and its fill are recognisably the same trade.
      position_id: d.position_id != null ? String(d.position_id) : null,
      symbol: String(d.symbol || ''),
      direction,
      opened_at: isoFromSeconds(open?.time),
      closed_at: isoFromSeconds(d.time),
      entry_price: num(open?.price),
      exit_price: num(d.price),
      volume: num(d.volume),
      pips: tradePips(d.symbol, direction, open?.price, d.price),
      profit: num(d.profit),
      outcome: null,
      source: 'mt5',
    });
  }
  return out;
}

export type MemberTradeBook = {
  available: boolean;
  closed: any[];
  open: any[];
  has_closed: boolean;
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  open_count: number;
  pips: number | null;
  pips_complete: boolean;
  profit: number | null;
  profit_complete: boolean;
};

// Everything known about one member's trading, from stored records only.
export function buildMemberTradeBook(args: {
  history?: any[];
  orders?: any[];
  journals?: any[];
  positions?: any[];
  // The member's stored P&L snapshot (PnlCache) — it carries their live
  // positions, which is where their own board reads open trades from.
  pnl?: any[];
}): MemberTradeBook {
  const history = args.history || [];
  const orders = args.orders || [];
  const journals = args.journals || [];
  const positions = args.positions || [];
  const pnl = args.pnl || [];

  const deals: any[] = [];
  for (const row of history) {
    if (Array.isArray(row?.payload?.deals)) deals.push(...row.payload.deals);
  }

  const fills = closedTradesFromDeals(deals);
  const closed = [...fills];
  // A fill is known by its own deal ticket AND by its position id — a platform
  // order carries the position id as its ticket.
  const known = new Set<string>();
  for (const t of fills) {
    if (t.ticket) known.add(String(t.ticket));
    if (t.position_id) known.add(String(t.position_id));
  }

  // Closed platform orders whose position the broker snapshot does not carry.
  for (const o of orders) {
    if (String(o?.status || '') !== 'closed') continue;
    const ticket = o?.broker_ticket != null ? String(o.broker_ticket) : null;
    if (ticket && known.has(ticket)) continue;
    if (ticket) known.add(ticket);
    closed.push({
      key: `order:${o.id}`,
      ticket,
      symbol: String(o.pair || ''),
      direction: o.direction || null,
      opened_at: o.broker_confirmed_at || o.swipe_received_at || null,
      closed_at: o.closed_at || null,
      entry_price: num(o.entry_min),
      exit_price: null,
      volume: num(o.volume),
      pips: null,
      profit: num(o.realised_pnl),
      outcome: null,
      source: 'order',
    });
  }

  // Hand-logged journal entries — the member's own record — only while the
  // broker has no fills of theirs to read. Synced ones arrive as broker deals.
  for (const j of journals) {
    if (j?.external_id) continue;
    if (fills.length > 0) continue;
    closed.push({
      key: `journal:${j.id}`,
      ticket: null,
      symbol: String(j.symbol || ''),
      direction: j.direction || null,
      opened_at: j.placed_at || null,
      closed_at: j.placed_at || j.trade_date || null,
      entry_price: num(j.entry_price),
      exit_price: num(j.exit_price),
      volume: num(j.volume),
      pips: num(j.pips),
      profit: num(j.profit),
      outcome: j.outcome || null,
      source: 'manual',
    });
  }

  // A trade is open or closed, never both: every position the broker has
  // already closed is collected first and kept out of the open list, so one
  // trade can never be counted in the closed tally and as an open trade too.
  const closedKeys = new Set<string>();
  for (const t of [...fills, ...closed.filter((c) => c.source === 'order')]) {
    if (t.ticket) closedKeys.add(String(t.ticket));
    if (t.position_id) closedKeys.add(String(t.position_id));
  }

  const open: any[] = [];
  const seenOpen = new Set<string>();
  const pushOpen = (row: any) => {
    if (row.ticket != null) {
      const key = String(row.ticket);
      // Already listed, or the broker has already closed it.
      if (seenOpen.has(key) || closedKeys.has(key)) return;
      seenOpen.add(key);
    }
    open.push(row);
  };

  // Live positions come from the same two stored places the member's own board
  // reads: the positions ledger, then the P&L snapshot.
  for (const p of positions) {
    pushOpen({
      kind: 'position',
      label: p.symbol,
      direction: p.direction,
      volume: p.volume,
      ticket: p.ticket,
      profit: p.profit,
      opened_at: p.open_time || null,
    });
  }
  for (const row of pnl) {
    for (const p of (Array.isArray(row?.positions) ? row.positions : [])) {
      pushOpen({
        kind: 'position',
        label: p.symbol,
        direction: p.direction,
        volume: p.volume,
        ticket: p.ticket,
        profit: p.profit,
        opened_at: null,
      });
    }
  }
  // Orders that have not closed yet. Open trades are never classed as a win
  // or a loss.
  for (const o of orders) {
    if (!['queued', 'sent'].includes(String(o?.status || ''))) continue;
    pushOpen({
      kind: 'order',
      label: o.pair,
      direction: o.direction,
      volume: o.volume,
      ticket: o.broker_ticket,
      profit: null,
      opened_at: o.broker_confirmed_at || o.swipe_received_at || null,
    });
  }

  const classes = closed.map(outcomeOf);
  const wins = classes.filter((c) => c === 'win').length;
  const losses = classes.filter((c) => c === 'loss').length;
  const breakeven = classes.filter((c) => c === 'breakeven').length;

  const pipsKnown = closed.map((t) => t.pips).filter((v) => v != null) as number[];
  const profitKnown = closed.map((t) => t.profit).filter((v) => v != null) as number[];
  const pips_complete = closed.every((t) => t.pips != null);
  const profit_complete = closed.every((t) => t.profit != null);

  // Nothing stored for this member at all: their results cannot be known, and
  // saying "zero" would be a claim the records do not support.
  const available = history.length > 0 || orders.length > 0 || journals.length > 0 || positions.length > 0;

  // With closed trades the totals add up every figure that IS stored, and
  // `*_complete` says whether any closed trade had to be left out — never
  // silently presented as whole. A member with records but nothing closed yet
  // gets no total at all: zero would be a result they have not made.
  const hasClosed = closed.length > 0;

  return {
    available,
    closed,
    open,
    has_closed: hasClosed,
    trades: closed.length,
    wins,
    losses,
    breakeven,
    open_count: open.length,
    pips: !available || !hasClosed ? null : pipsKnown.length ? round1(pipsKnown.reduce((a, b) => a + b, 0)) : null,
    pips_complete: !available || !hasClosed ? false : pips_complete,
    profit: !available || !hasClosed ? null : profitKnown.length ? round2(profitKnown.reduce((a, b) => a + b, 0)) : null,
    profit_complete: !available || !hasClosed ? false : profit_complete,
  };
}