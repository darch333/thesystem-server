import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';

// MetaTrader 5 bridge endpoint.
//
// The System Bridge expert advisor, running inside each member's own MetaTrader
// terminal, POSTs here every ~30 seconds with:
//   { key, account: {...}, positions: [...], closed: [...] }
//
// There is no app-user session on this call (it comes from a trading terminal,
// not a browser), so the per-member sync key in the body is what authenticates
// it. Everything is written with the service role, stamping owner_user_id so
// the member can read their own rows back through the normal entity rules.

const MAX_ROWS = 500;

// --- Trade origin -----------------------------------------------------------
// Whether a synced deal was a one-swipe signal copy or the member's own trade.
// A deal counts as a signal copy when the member confirmed it on the desk: an
// autocopy order for the same instrument and direction, opened within a few
// days of the deal's close. Channel wording (GOLD, BTC) is folded into the
// same ticker so the two sides always meet.

const PAIR_ALIASES = { GOLD: 'XAUUSD', XAU: 'XAUUSD', BITCOIN: 'BTCUSD', BTC: 'BTCUSD' };

function normPair(p) {
  const raw = String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return PAIR_ALIASES[raw] || raw || '';
}

function dayMs(d) {
  const t = new Date(`${String(d || '').slice(0, 10)}T00:00:00Z`).getTime();
  return Number.isFinite(t) ? t : NaN;
}

async function loadSignalOrders(base44, ownerUserId) {
  const page = await base44.asServiceRole.entities.AutoCopyOrder.filter({
    owner_user_id: ownerUserId,
    status: { $in: ['queued', 'sent'] },
  });
  const rows = Array.isArray(page) ? page : page?.items || [];
  return rows.map((o) => ({
    signal_id: o.signal_id,
    norm: normPair(o.pair),
    direction: o.direction,
    created: dayMs(o.created_date),
  }));
}

function matchOrder(orders, symbol, direction, tradeDate) {
  const norm = normPair(symbol);
  const t = dayMs(tradeDate);
  if (!norm || !Number.isFinite(t)) return null;
  let best = null;
  let bestGap = Infinity;
  for (const o of orders) {
    if (o.norm !== norm || o.direction !== direction || !Number.isFinite(o.created)) continue;
    const gap = Math.abs(t - o.created);
    if (gap <= 3 * 86400000 && gap < bestGap) {
      best = o;
      bestGap = gap;
    }
  }
  return best;
}

// --- Placement channels -----------------------------------------------------
// Trades placed from the chart's Buy/Sell buttons or from a scanner signal
// copy record a marker at order time. A synced closed deal matches back to
// the channel it came from: exact broker ticket first, then the same
// instrument, direction and size for ticket-less markers.

async function loadChannelMarkers(base44: any, ownerUserId: string) {
  const page = await base44.asServiceRole.entities.PlacedTrade.filter({ owner_user_id: ownerUserId });
  const rows = Array.isArray(page) ? page : page?.items || [];
  return rows
    .filter((m: any) => m.channel === 'chart' || m.channel === 'scanner')
    .map((m: any) => ({
      channel: m.channel,
      open_time: m.open_time || null,
      ticket: m.ticket != null && m.ticket !== '' ? String(m.ticket) : null,
      norm: normPair(m.symbol),
      direction: m.direction,
      volume: m.volume != null ? Number(m.volume) : null,
    }));
}

// Returns the matched placement marker — its channel and, when the marker
// carries one, the exact moment the trade was placed.
function matchChannel(markers: any[], symbol: string, direction: string, volume: any, positionId: any, ticket: any) {
  const ids = [positionId, ticket]
    .map((v) => (v == null || v === '' ? null : String(v)))
    .filter(Boolean) as string[];
  for (const m of markers) {
    if (m.ticket && ids.includes(m.ticket)) return m;
  }
  const norm = normPair(symbol);
  const vol = volume != null ? Number(volume) : null;
  for (const m of markers) {
    if (m.ticket) continue;
    if (m.norm && m.norm !== norm) continue;
    if (m.direction && direction && m.direction !== direction) continue;
    if (m.volume != null && vol != null && Math.abs(m.volume - vol) > 0.01) continue;
    return m;
  }
  return null;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);

    const body = (await req.json().catch(() => ({}))) || {};
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (key.length < 10) {
      return Response.json({ error: 'Missing sync key' }, { status: 401 });
    }

    const matches = await base44.asServiceRole.entities.BrokerAccount.filter({ sync_key: key });
    const account = Array.isArray(matches) ? matches[0] : matches?.items?.[0];
    if (!account) {
      return Response.json({ error: 'Unknown sync key' }, { status: 401 });
    }

    const ownerUserId = account.created_by_id;
    const snap = body.account || {};
    const now = new Date().toISOString();
    const login = String(snap.login || account.mt5_login || '');

    // 1. Live positions — the terminal sends the full current set, so replace it.
    const positions = Array.isArray(body.positions) ? body.positions.slice(0, MAX_ROWS) : [];
    await base44.asServiceRole.entities.LivePosition.deleteMany({ broker_account_id: account.id });
    if (positions.length) {
      await base44.asServiceRole.entities.LivePosition.bulkCreate(
        positions.map((p) => ({
          owner_user_id: ownerUserId,
          broker_account_id: account.id,
          ticket: String(p.ticket ?? ''),
          symbol: String(p.symbol ?? '').toUpperCase(),
          direction: p.direction === 'sell' ? 'sell' : 'buy',
          volume: num(p.volume),
          open_price: num(p.open_price),
          current_price: num(p.current_price),
          stop_loss: num(p.stop_loss),
          take_profit: num(p.take_profit),
          swap: num(p.swap),
          profit: num(p.profit),
          open_time: p.open_time ? new Date(p.open_time).toISOString() : null,
        }))
      );
    }

    // 2. Closed trades — COUNTED, never stored.
    //
    // Home reads every trade straight from the broker's own deal history for the
    // member's own account, so nothing writes broker deals into the journal any
    // more: no stored copies of anyone's trades, and no duplicates to reconcile.
    // The count below only feeds the connection card's "trades synced" figure.
    const closed = Array.isArray(body.closed) ? body.closed.slice(0, MAX_ROWS) : [];
    // Nothing is written: the terminal's own count of the closed deals it sent
    // feeds the connection card's "trades synced" figure and stops there.
    const created = 0;
    const updated = 0;

    // 3. Account snapshot for the connection card.
    const tradesSynced = closed.length;

    await base44.asServiceRole.entities.BrokerAccount.update(account.id, {
      status: 'connected',
      status_message: '',
      mt5_login: login,
      mt5_server: String(snap.server || account.mt5_server || ''),
      currency: String(snap.currency || account.currency || 'USD'),
      leverage: numOrNull(snap.leverage),
      balance: num(snap.balance),
      equity: num(snap.equity),
      margin_free: num(snap.margin_free),
      open_positions: positions.length,
      trades_synced: tradesSynced,
      last_sync: now,
    });

    return Response.json({
      ok: true,
      positions: positions.length,
      closed_created: created,
      closed_updated: updated,
      trades_synced: tradesSynced,
    });
  } catch (error) {
    return Response.json({ error: error.message || 'Bridge sync failed' }, { status: 500 });
  }
}