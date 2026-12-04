// ── Every screen's figures, from the store, in a fixed number of reads ──────
//
// The dashboard, Trade History, Top Traders and the profit chart are drawn from
// ONE shaped result per client, and that result is built here from what is
// already stored for that client:
//
//   • IbHistoryState — their closed positions, day series, wins and losses
//     (the same row the trade-history backfill keeps complete, client by client)
//   • PnlCache       — their balance, equity and currency, with the time it was
//     read
//
// Nothing in this file talks to a broker. Opening a screen costs the same
// whether the network holds 100 clients or 1,000: the ids are asked for in
// batches of BATCH, so the reads rise by about one per 400 clients and not at
// all per client.
//
// The figures are the SAME figures as before, because they always came from
// these rows: applyStored() already laid the stored totals over every live read,
// which is why a list row, a client's own page and the leaderboard agreed. That
// layering now happens without the live read underneath it.

import { totalsOf } from './history.ts';
import { nameOf, maskedLogin } from './network.ts';
import { read } from '../db/read.ts';

// A stored result is "fresh" while its own updated stamp is inside this window.
// Beyond it the screen says "Last known" beside the figure instead of showing an
// old number as if it had just been read.
export const FRESH_RESULT_MS = 15 * 60_000;
// The ids per query. One read per 400 clients per entity — about three reads for
// a thousand-client board, never one per client.
export const BATCH = 400;

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
const isoFrom = (v: any) => (num(v) != null ? new Date(Number(v) * 1000).toISOString() : null);

async function chunkedFilter(svc: any, entity: string, field: string, ids: string[], label: string) {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const part = ids.slice(i, i + BATCH);
    const page = await read(
      () => svc.entities[entity].filter({ [field]: { $in: part } }, { limit: 500 }),
      { label },
    );
    out.push(...rowsOf(page));
  }
  return out;
}

// ── The stored inputs, once per board ────────────────────────────────────────
export async function storedInputs(svc: any, userIds: string[]) {
  const ids = [...new Set((userIds || []).map(str).filter(Boolean))];
  const states: Record<string, any> = {};
  const pnl: Record<string, any> = {};
  if (!ids.length) return { states, pnl };

  const [stateRows, pnlRows] = await Promise.all([
    chunkedFilter(svc, 'IbHistoryState', 'user_id', ids, 'The stored history'),
    chunkedFilter(svc, 'PnlCache', 'owner_user_id', ids, 'The stored balances'),
  ]);
  for (const row of stateRows) states[str(row.user_id)] = row;
  for (const row of pnlRows) pnl[str(row.owner_user_id)] = row;
  return { states, pnl };
}

// ── One client's shaped result, from the store only ──────────────────────────
export function storedResultFor(client: any, state: any, pnlRow: any) {
  const uid = str(client.user_id);
  const stored = totalsOf(state);
  const hasHistory = !!stored && (stored.trades > 0 || stored.complete === true);
  const balance = num(pnlRow?.balance);
  const equity = num(pnlRow?.equity);
  const asOf = isoFrom(pnlRow?.synced_at) || stored?.last_ok_at || null;
  const ageMs = asOf ? Date.now() - Date.parse(asOf) : null;
  // A client nothing has been stored for yet is "not read yet" — never a zero.
  const known = hasHistory || balance != null;

  const base = {
    user_id: uid,
    name: client.name || nameOf(client),
    group_name: client.group_name || null,
    connection: known ? 'stored' : 'unknown',
    source: known ? 'stored' : 'none',
    note: known ? null : 'Not read yet',
    as_of: asOf,
    updated_at: asOf,
    // Beyond the freshness window, or with the last read having failed, the
    // figure is labelled "Last known" instead of passing for a fresh one.
    last_known: !known || ageMs == null || ageMs > FRESH_RESULT_MS || str(state?.status) === 'waiting' || !!state?.last_error,
    login_masked: maskedLogin(client.mt5_login),
    currency: pnlRow?.currency || null,
    balance,
    equity,
    floating_pnl: num(pnlRow?.floating_pnl),
    open_count: num(pnlRow?.open_count) || 0,
    open: [] as any[],
    closed: [] as any[],
    totals: {
      profit: hasHistory ? stored!.profit_all : null,
      pips: null,
      trades: hasHistory ? stored!.trades : 0,
      wins: hasHistory ? stored!.wins : 0,
      losses: hasHistory ? stored!.losses : 0,
      breakeven: hasHistory ? stored!.breakeven : 0,
      win_rate: hasHistory ? stored!.win_rate : null,
    },
    daily: hasHistory
      ? (Array.isArray(state?.days) ? state.days : []).map((d: any) => ({
          date: str(d.date),
          profit: num(d.profit) || 0,
          trades: num(d.trades) || 0,
        }))
      : [],
    history: stored
      ? {
          status: stored.status,
          complete: stored.complete,
          positions: stored.trades,
          earliest: stored.earliest,
          latest: stored.latest,
          last_ok_at: stored.last_ok_at,
          last_error: stored.last_error,
          source: stored.source,
        }
      : null,
    cache: 'stored' as const,
  };
  return base;
}

export function storedResultsForClients(clients: any[], states: Record<string, any>, pnl: Record<string, any>) {
  return (clients || []).map((c: any) => storedResultFor(c, states[str(c.user_id)], pnl[str(c.user_id)]));
}