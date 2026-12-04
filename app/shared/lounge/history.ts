// Closed trades from the broker's own history snapshot.
//
// A journal's closed trades are the FXRelayer deals it reads: a deal that exits
// a position (entry 1 or 3) on a real symbol, with a real profit and a real
// time. Those same deals are stored per session in FxHistoryCache by the
// journal's own history read, so the lounge ranks from that stored snapshot
// instead of asking the broker anything: one stored read, no calls, no polling.
//
// One snapshot per member is used — the most recently refreshed one. An older
// snapshot is the same history seen through an earlier session and would count
// every deal it still holds a second time.

const isExit = (d: any) =>
  Boolean(d?.symbol) &&
  (d?.entry === 1 || d?.entry === 3) &&
  Boolean(d?.time) &&
  Number.isFinite(Number(d?.profit));

export function historyTrades(cacheRows: any[]): any[] {
  const newest = new Map<string, any>();
  for (const row of cacheRows || []) {
    const owner = row?.owner_user_id;
    if (!owner) continue;
    const prev = newest.get(owner);
    if (!prev || Number(row?.synced_at || 0) > Number(prev?.synced_at || 0)) newest.set(owner, row);
  }

  const out: any[] = [];
  for (const [owner, row] of newest) {
    const deals = Array.isArray(row?.payload?.deals) ? row.payload.deals : [];
    const seen = new Set<string>();
    for (const d of deals) {
      if (!isExit(d)) continue;
      const ticket = d?.ticket === null || d?.ticket === undefined ? "" : String(d.ticket);
      if (ticket && seen.has(ticket)) continue;
      if (ticket) seen.add(ticket);
      const profit = Number(d.profit);
      out.push({
        owner_user_id: owner,
        external_id: ticket || null,
        symbol: d.symbol,
        volume: Number(d.volume) || 0,
        profit,
        outcome: profit > 0 ? "win" : profit < 0 ? "loss" : "breakeven",
        trade_date: new Date(Number(d.time) * 1000).toISOString().slice(0, 10),
        source: "fxrelayer",
      });
    }
  }
  return out;
}