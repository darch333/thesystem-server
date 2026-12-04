import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { fxGet } from '../../shared/fxrelayer/urls.ts';

// The reconciler: matches the broker's live positions against the member's
// order records and backfills any open position that has no record, so
// nothing live is ever missing from the desk — however it was opened (a
// swiped copy whose response was lost, a chart trade, or a position taken
// directly in MetaTrader). Backfilled records are tagged "Reconciled" and
// carry their own order and close intent ids. The reconciler is read-only
// against the broker and never touches open positions — only Close acts on a
// live trade — and it uses each account's warm stored session, never opening
// or closing one.


function ticketOf(p) {
  return p?.ticket ?? p?.position ?? p?.id ?? null;
}

const uuid = () => (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const apiKey = process.env.FXRELAYER_API_KEY;
    if (!apiKey) {
      return Response.json({ error: 'FXRELAYER_API_KEY is not configured' }, { status: 500 });
    }

    const body = await req.json().catch(() => ({}));

    // The member's accounts, each with its warm stored session.
    const accPage = await base44.asServiceRole.entities.FxAccount.filter(
      { owner_user_id: user.id },
      { limit: 50 }
    );
    const allAccounts = (accPage?.items ?? accPage ?? []);
    let accounts = allAccounts.filter((a) => a.fx_session_id);
    if (body?.account_id != null && String(body.account_id)) {
      accounts = accounts.filter((a) => a.id === String(body.account_id));
    }

    // The records the member already has — a ticket with any record is left alone.
    const orderPage = await base44.asServiceRole.entities.AutoCopyOrder.filter(
      { owner_user_id: user.id },
      { limit: 500 }
    );
    const orders = orderPage?.items ?? orderPage ?? [];
    const known = new Set(
      orders.map((o) => o.broker_ticket).filter(Boolean).map(String)
    );
    // Ticket-less live records — a swiped trade whose response was lost. The
    // reconciler stamps the broker ticket onto these instead of creating a
    // duplicate row for the same position.
    const openWithoutTicket = orders.filter(
      (o) => !o.broker_ticket && ['sent', 'queued', 'failed'].includes(String(o.status))
    );
    // Open, ticketed records — the closure pass compares these against the
    // broker's open positions, account by account.
    const ticketedOpen = orders.filter(
      (o) => o.broker_ticket && ['sent', 'queued'].includes(String(o.status))
    );
    // Failed attempts that belong to a signal — a backfilled live position can
    // inherit their signal_id so the swiped signal stays locked.
    const failedWithSignal = orders.filter(
      (o) => o.status === 'failed' && o.signal_id && o.pair
    );

    // Open desk signals, for linking a backfilled live position back to the
    // signal it belongs to — matched by pair, direction and time: the position
    // must have opened after the signal was posted, newest posted wins.
    const sigPage = await base44.asServiceRole.entities.Signal.filter(
      { status: { $in: ['active', 'tp1_hit', 'tp2_hit', 'tp3_hit', 'tp4_hit', 'tp5_hit'] } },
      { limit: 200 }
    );
    const openSignals = sigPage?.items ?? sigPage ?? [];
    const normPair = (v: any) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const posTime = (p: any) => {
      const v = Number(p?.time ?? p?.open_time ?? p?.time_update);
      return Number.isFinite(v) && v > 0 ? (v > 1e12 ? v : v * 1000) : null;
    };
    const signalFor = (brokerSymbol: string, dir: string, openedAtMs: number | null) => {
      const sym = normPair(brokerSymbol);
      const opened = openedAtMs ?? Date.now();
      return openSignals
        .filter((s) => normPair(s.pair) === sym && s.direction === dir && Date.parse(s.created_date) <= opened)
        .sort((a, b) => Date.parse(b.created_date) - Date.parse(a.created_date))[0] || null;
    };

    const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
    let backfilled = 0;
    let accountsScanned = 0;
    // Accounts that could not be scanned this cycle — no stored session, or a
    // positions fetch that failed — are reported, never silently skipped.
    let skipped = 0;
    skipped += allAccounts.length - accounts.length;
    let closedCount = 0;

    for (const acc of accounts) {
      let positions = null;
      try {
        const pr = await fxGet(
          `/sessions/${encodeURIComponent(String(acc.fx_session_id))}/positions`,
          { headers, signal: AbortSignal.timeout(10000) }
        );
        positions = (await pr.json().catch(() => null))?.data?.positions;
      } catch {}
      if (!Array.isArray(positions)) { skipped += 1; continue; }
      accountsScanned += 1;
      // The fetch succeeded — this open list is authoritative for the account.
      const openTickets = new Set(
        positions.map((p) => ticketOf(p)).filter((t) => t != null).map(String)
      );

      for (const p of positions) {
        const ticket = ticketOf(p);
        if (ticket == null || known.has(String(ticket))) continue;
        const dir = p.type === 0 ? 'buy' : p.type === 1 ? 'sell' : null;
        if (!dir) continue;
        known.add(String(ticket));

        // Prefer an existing record on this account for the same instrument
        // and direction — stamp the ticket on it rather than duplicating.
        let candidates = openWithoutTicket.filter(
          (o) => String(o.account_id || '') === String(acc.id)
            && String(o.pair || '').toUpperCase() === String(p.symbol || '').toUpperCase()
            && o.direction === dir
        );
        if (candidates.length > 1 && Number(p.volume) > 0) {
          const byVolume = candidates.filter((o) => Number(o.volume) === Number(p.volume));
          if (byVolume.length > 0) candidates = byVolume;
        }
        if (candidates.length > 0) {
          const record = candidates[0];
          const at = openWithoutTicket.indexOf(record);
          if (at >= 0) openWithoutTicket.splice(at, 1);
          const openNow = Number(p.open_price ?? p.price_open);
          const link = record.signal_id ? null : signalFor(p.symbol, dir, posTime(p));
          try {
            await base44.asServiceRole.entities.AutoCopyOrder.update(record.id, {
              broker_ticket: String(ticket),
              status: 'sent',
              ...(link ? { signal_id: link.id } : {}),
              ...(record.entry_min == null && Number.isFinite(openNow) && openNow !== 0
                ? { entry_min: openNow, entry_max: openNow }
                : {}),
              ...(!record.broker_confirmed_at ? { broker_confirmed_at: new Date().toISOString() } : {}),
              message: `Broker ticket attached by reconciliation — live on the broker (${String(ticket)})`
            });
            backfilled += 1;
          } catch {}
          continue;
        }

        const failedMatch = failedWithSignal.find(
          (o) => String(o.pair || '').toUpperCase() === String(p.symbol || '').toUpperCase() && o.direction === dir
        );
        const link = failedMatch ? null : signalFor(p.symbol, dir, posTime(p));
        const linkId = failedMatch?.signal_id || link?.id || null;
        const open = Number(p.open_price ?? p.price_open);
        const sl = Number(p.sl);
        const tp = Number(p.tp);
        const now = new Date().toISOString();
        try {
          await base44.asServiceRole.entities.AutoCopyOrder.create({
            owner_user_id: user.id,
            account_id: acc.id,
            broker_ticket: String(ticket),
            intent_id: uuid(),
            close_intent_id: uuid(),
            tag: 'Reconciled',
            ...(linkId ? { signal_id: linkId } : {}),
            pair: String(p.symbol || '').toUpperCase(),
            direction: dir,
            order_type: 'Market',
            volume: Number(p.volume) > 0 ? Number(p.volume) : undefined,
            entry_min: Number.isFinite(open) && open !== 0 ? open : undefined,
            entry_max: Number.isFinite(open) && open !== 0 ? open : undefined,
            stop_loss: Number.isFinite(sl) && sl !== 0 ? sl : undefined,
            tp1: Number.isFinite(tp) && tp !== 0 ? tp : undefined,
            status: 'sent',
            broker_confirmed_at: now,
            message: 'Backfilled by reconciliation — live on the broker with no order record'
          });
          backfilled += 1;
        } catch {}
      }

      // ── Closure pass ───────────────────────────────────────────────────────
      // This account's positions fetch SUCCEEDED above, so its open list is
      // authoritative: any stored open record whose ticket is no longer on the
      // broker was closed outside the desk. The broker's own history — a
      // read-only fetch against the warm stored session — supplies the final
      // realised P&L. A failed fetch never closes anything; the account is
      // reported as skipped instead.
      const missing = ticketedOpen.filter(
        (o) => String(o.account_id || '') === String(acc.id) && !openTickets.has(String(o.broker_ticket))
      );
      if (missing.length > 0) {
        let deals = [];
        try {
          const hr = await fxGet(
            `/sessions/${encodeURIComponent(String(acc.fx_session_id))}/history`,
            { headers, signal: AbortSignal.timeout(10000) }
          );
          const hp = await hr.json().catch(() => null);
          deals = hp?.data?.history ?? hp?.data?.deals ?? hp?.deals ?? [];
        } catch {}
        for (const rec of missing) {
          const exits = deals.filter((d) =>
            Number(d?.entry) === 1
            && String(d?.position_id ?? d?.position ?? d?.ticket ?? '') === String(rec.broker_ticket)
          );
          const realised = exits.length > 0
            ? exits.reduce((s, d) => s + (Number.isFinite(Number(d.profit)) ? Number(d.profit) : 0), 0)
            : null;
          const lastDeal = exits.map((d) => Number(d.time)).filter(Number.isFinite).sort((a, b) => b - a)[0] ?? null;
          // The price the position actually left at: the exit deals' own price,
          // weighted by the lots each one closed. Stored once, so the board can
          // freeze the trade's numbers at its closing values and say how it
          // ended without ever asking the broker again.
          const pricedExits = exits.filter((d) => Number.isFinite(Number(d.price)) && Number(d.price) > 0);
          const exitPrice = pricedExits.length
            ? pricedExits.reduce((s, d) => s + Number(d.price) * (Number(d.volume) > 0 ? Number(d.volume) : 1), 0) /
              pricedExits.reduce((s, d) => s + (Number(d.volume) > 0 ? Number(d.volume) : 1), 0)
            : null;
          try {
            await base44.asServiceRole.entities.AutoCopyOrder.update(rec.id, {
              status: 'closed',
              closed_at: lastDeal
                ? new Date(lastDeal > 1e12 ? lastDeal : lastDeal * 1000).toISOString()
                : new Date().toISOString(),
              ...(realised != null ? { realised_pnl: realised } : {}),
              ...(exitPrice != null ? { exit_price: exitPrice } : {}),
              message: `Closed on the broker outside the desk — reconciled from live positions${realised != null ? ` · realised ${realised.toFixed(2)}` : ''}`
            });
            closedCount += 1;
          } catch {}
        }
      }
    }

    return Response.json({
      backfilled,
      closed: closedCount,
      accounts_scanned: accountsScanned,
      accounts_skipped: skipped
    });
  } catch (error) {
    return Response.json({ error: 'Reconciliation failed' }, { status: 500 });
  }
}