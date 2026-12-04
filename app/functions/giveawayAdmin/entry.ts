import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { isOwnerId } from '../../shared/access/owner.ts';
import { stateOf, dublinToUtc, windowOf, windowDays, insideWindow, calculationLine, openingBalance, gainPct, r2 } from '../../shared/giveaway/rules.ts';
import { freezeBoard, readBoard, markBoardStale } from '../../shared/giveaway/board.ts';
import { storedInputs } from '../../shared/ib/storedResults.ts';
import { readCapitalRows } from '../../shared/ib/capital.ts';
import { staffBlock } from '../../shared/giveaway/access.ts';

// The owner's Giveaways admin.
//
// Only the app's owner reaches anything here — everyone else, another admin
// included, gets a 403 and no data. Creating and editing is deliberately plain
// fields, so a second giveaway is a form, not a build: name, prize, description,
// rules, the two Irish-time dates, the minimum closed trades, and on/off.
//
// Confirming the winner is the owner's own action. Nothing is awarded, sent or
// announced by the app at any point.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (!isOwnerId(user.id)) return Response.json({ error: 'Only the owner can manage giveaways.' }, { status: 403 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'list');
    const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);

    const fields = () => {
      const out: any = {};
      const src = body?.giveaway || body || {};
      for (const k of ['name', 'prize', 'description', 'rules', 'notes', 'cover_url', 'cover_alt']) {
        if (src[k] !== undefined) out[k] = String(src[k] || '').trim();
      }
      if (src.min_trades !== undefined) out.min_trades = Math.max(0, Math.floor(Number(src.min_trades) || 0));
      if (src.active !== undefined) out.active = src.active !== false;
      if (src.starts_local !== undefined) {
        const at = dublinToUtc(src.starts_local);
        if (!at) throw new Error('The start date must read like 2026-11-16T00:00 (Irish time).');
        out.starts_local = String(src.starts_local).slice(0, 16);
        out.starts_at = at;
      }
      if (src.ends_local !== undefined) {
        const at = dublinToUtc(src.ends_local);
        if (!at) throw new Error('The end date must read like 2026-11-19T23:59 (Irish time).');
        out.ends_local = String(src.ends_local).slice(0, 16);
        out.ends_at = at;
      }
      out.timezone = 'Europe/Dublin';
      return out;
    };

    if (action === 'list') {
      const giveaways = rowsOf(await svc.entities.Giveaway.list({ sort: '-starts_at', limit: 50 }));
      const entries = rowsOf(await svc.entities.GiveawayEntry.filter({ status: 'opted_in' }, { limit: 500 }));
      const counts = new Map();
      for (const e of entries) counts.set(String(e.giveaway_id), (counts.get(String(e.giveaway_id)) || 0) + 1);
      const out = [];
      for (const g of giveaways) {
        const state = stateOf(g);
        const { board } = await readBoard(svc, g);
        const rows = Array.isArray(board?.rows) ? board.rows : [];
        out.push({
          id: g.id,
          name: g.name,
          prize: g.prize,
          cover_url: g.cover_url || '',
          cover_alt: g.cover_alt || '',
          description: g.description || '',
          rules: g.rules || '',
          notes: g.notes || '',
          starts_local: g.starts_local,
          ends_local: g.ends_local,
          starts_at: g.starts_at,
          ends_at: g.ends_at,
          min_trades: Number(g.min_trades || 0),
          active: g.active !== false,
          state,
          opted_in: counts.get(String(g.id)) || 0,
          frozen_at: g.board_frozen_at || null,
          winner_user_id: g.winner_user_id || null,
          winner_name: g.winner_name || null,
          winner_confirmed_at: g.winner_confirmed_at || null,
          // The leader of the final board is shown to the owner alone, and only
          // as pending, until the owner confirms them.
          pending_winner: state === 'finished' && !g.winner_user_id
            ? (rows.filter((r: any) => r.rank === 1).map((r: any) => ({ user_id: r.user_id, name: r.name, gain_pct: r.gain_pct, trades: r.trades }))[0] || null)
            : null,
          ties: rows.filter((r: any) => r.tie).map((r: any) => ({ user_id: r.user_id, name: r.name, gain_pct: r.gain_pct, wins: r.wins })),
          waiting: Number(board?.waiting || 0),
          flagged: Number(board?.flagged || 0),
        });
      }
      return Response.json({ giveaways: out });
    }

    if (action === 'create' || action === 'update') {
      const payload = fields();
      if (action === 'create') {
        if (!payload.name || !payload.prize || !payload.starts_at || !payload.ends_at) {
          return Response.json({ error: 'A giveaway needs a name, a prize, a start and an end.' }, { status: 400 });
        }
        if (Date.parse(payload.starts_at) >= Date.parse(payload.ends_at)) {
          return Response.json({ error: 'The end has to come after the start.' }, { status: 400 });
        }
        if (payload.min_trades === undefined) payload.min_trades = 3;
        const created = await svc.entities.Giveaway.create({ ...payload, timezone: 'Europe/Dublin' });
        return Response.json({ ok: true, giveaway: created });
      }
      const id = String(body?.giveaway_id || '');
      if (!id) return Response.json({ error: 'Which giveaway?' }, { status: 400 });
      const current = rowsOf(await svc.entities.Giveaway.filter({ id }, { limit: 1 }))[0];
      if (!current) return Response.json({ error: 'That giveaway no longer exists.' }, { status: 404 });
      const nextStart = payload.starts_at || current.starts_at;
      const nextEnd = payload.ends_at || current.ends_at;
      if (Date.parse(nextStart) >= Date.parse(nextEnd)) {
        return Response.json({ error: 'The end has to come after the start.' }, { status: 400 });
      }
      const updated = await svc.entities.Giveaway.update(id, payload);
      await markBoardStale(svc, id);
      return Response.json({ ok: true, giveaway: updated });
    }

    if (action === 'freeze') {
      const id = String(body?.giveaway_id || '');
      const g = rowsOf(await svc.entities.Giveaway.filter({ id }, { limit: 1 }))[0];
      if (!g) return Response.json({ error: 'That giveaway no longer exists.' }, { status: 404 });
      const frozen = await freezeBoard(svc, g);
      return Response.json({ ok: true, at: frozen.at, rows: frozen.rows.length, pending_winner: frozen.rows.filter((r: any) => r.rank === 1).map((r: any) => r.name)[0] || null });
    }

    if (action === 'confirm') {
      const id = String(body?.giveaway_id || '');
      const winnerUserId = String(body?.winner_user_id || '');
      if (!id || !winnerUserId) return Response.json({ error: 'Pick the winner first.' }, { status: 400 });
      const entry = rowsOf(await svc.entities.GiveawayEntry.filter({ key: `${id}:${winnerUserId}`, status: 'opted_in' }, { limit: 1 }))[0];
      if (!entry) return Response.json({ error: 'That member is not opted in to this giveaway.' }, { status: 404 });
      const at = new Date().toISOString();
      await svc.entities.Giveaway.update(id, {
        winner_user_id: winnerUserId,
        winner_name: entry.display_name || 'Member',
        winner_confirmed_at: at,
        winner_confirmed_by: String(user.full_name || user.email || 'owner'),
      });
      return Response.json({ ok: true, winner_name: entry.display_name || 'Member', at });
    }

    // ── Adding a member who has not opted in themselves ─────────────────────
    //
    // The counting floor is the window's own start, exactly as it is for a member
    // who joined before the giveaway opened, so the whole window of trading
    // counts and nobody is measured from a shorter stretch than anyone else. The
    // row is the same one the member's own opt-in writes: one per member per
    // giveaway, keyed giveaway:user, so a repeat add can never make a second
    // entry. Someone who runs the giveaway is refused, the same rule the member's
    // own opt-in applies. Nothing is announced — no email, no push, no message.
    if (action === 'add_entrant') {
      const id = String(body?.giveaway_id || '');
      const email = String(body?.email || '').trim().toLowerCase();
      if (!id || !email) return Response.json({ error: 'Say which giveaway and which email.' }, { status: 400 });
      const g = rowsOf(await svc.entities.Giveaway.filter({ id }, { limit: 1 }))[0];
      if (!g || g.active === false) return Response.json({ error: 'That giveaway is not open.' }, { status: 404 });
      if (stateOf(g) === 'finished') return Response.json({ error: 'This giveaway has ended, so entries are closed.' }, { status: 409 });

      const member = rowsOf(await svc.entities.User.list())
        .filter((u: any) => String(u.email || '').toLowerCase() === email)[0] || null;
      if (!member?.id) return Response.json({ error: `No member has the email ${email}.` }, { status: 404 });
      const staff = await staffBlock(svc, member);
      if (staff) return Response.json({ error: `That account runs the giveaway, so it cannot enter: ${staff}`, staff_block: true }, { status: 403 });

      const key = `${id}:${member.id}`;
      const existing = rowsOf(await svc.entities.GiveawayEntry.filter({ key }, { limit: 1 }))[0] || null;
      const displayName = String(member.full_name || '').trim() || 'Member';
      // The window's own start, never the moment the row was written: every
      // trade closed inside the giveaway counts, from its opening.
      const countedFrom = String(g.starts_at || new Date().toISOString());
      const now = new Date().toISOString();
      const payload: any = { status: 'opted_in', display_name: displayName, opted_in_at: countedFrom };
      if (existing) {
        await svc.entities.GiveawayEntry.update(existing.id, payload);
      } else {
        await svc.entities.GiveawayEntry.create({
          ...payload, key, giveaway_id: id, user_id: member.id, chat_joined_at: now,
        });
      }
      await markBoardStale(svc, id);
      return Response.json({
        ok: true,
        member: { user_id: member.id, name: displayName, email: String(member.email || '') },
        counted_from: countedFrom,
        was_already_in: existing?.status === 'opted_in',
        previous_opt_in_at: existing?.opted_in_at || null,
      });
    }

    if (action === 'audit') {
      const id = String(body?.giveaway_id || '');
      const target = String(body?.user_id || '');
      const g = rowsOf(await svc.entities.Giveaway.filter({ id }, { limit: 1 }))[0];
      if (!g) return Response.json({ error: 'That giveaway no longer exists.' }, { status: 404 });
      const entry = rowsOf(await svc.entities.GiveawayEntry.filter({ key: `${id}:${target}` }, { limit: 1 }))[0];
      const { states, pnl } = await storedInputs(svc, [target]);
      const state = states[target] || null;
      const pnlRow = pnl[target] || null;
      const capital = await readCapitalRows(svc, [target], 400);
      const { firstDay, lastDay } = windowDays(g);
      const days = (Array.isArray(state?.days) ? state.days : [])
        .filter((d: any) => String(d.date) >= firstDay && String(d.date) <= lastDay);
      const profit = r2(days.reduce((s: number, d: any) => s + (Number(d.profit) || 0), 0));
      const trades = days.reduce((s: number, d: any) => s + (Number(d.trades) || 0), 0);
      const wins = days.reduce((s: number, d: any) => s + (Number(d.wins) || 0), 0);
      const inWindow = capital.filter((c: any) => insideWindow(g, c.moved_at));
      const netCapital = r2(inWindow.reduce((s: number, c: any) => s + (Number(c.amount) || 0), 0));
      const balanceNow = pnlRow?.balance == null ? null : Number(pnlRow.balance);
      const startBalance = balanceNow == null ? null : openingBalance(balanceNow, profit, netCapital);
      const { startMs, endMs } = windowOf(g);

      return Response.json({
        giveaway: { id: g.id, name: g.name, starts_at: g.starts_at, ends_at: g.ends_at, min_trades: Number(g.min_trades || 0) },
        member: { user_id: target, name: entry?.display_name || null, opted_in_at: entry?.opted_in_at || null, status: entry?.status || null },
        counted: {
          days,
          profit,
          trades,
          wins,
          qualified: trades >= Number(g.min_trades || 0),
        },
        capital: {
          rows: inWindow.map((c: any) => ({ kind: c.kind, amount: Number(c.amount) || 0, moved_at: c.moved_at, label: c.entry_label || '' })),
          net: netCapital,
          note: 'Deposits and withdrawals inside the window are excluded from profit and taken back out of the starting balance.',
        },
        calculation: {
          balance_now: balanceNow,
          profit_in_window: profit,
          net_capital_in_window: netCapital,
          start_balance: startBalance,
          gain_pct: gainPct(profit, startBalance),
          line: calculationLine(profit, startBalance, netCapital),
          window: { starts_at: new Date(startMs).toISOString(), ends_at: new Date(endMs).toISOString() },
        },
        sources: {
          profit_and_trades: 'IbHistoryState — the stored day series of closed positions (counted by the UTC date of each close, which inside this window is the Irish date).',
          balance: `PnlCache — the balance as last read${pnlRow?.synced_at ? ` at ${new Date(Number(pnlRow.synced_at) * 1000).toISOString()}` : ''}.`,
          capital: 'IbCapitalMovement — the stored deposits and withdrawals.',
          broker: 'None. No broker was contacted to produce any figure on this screen.',
        },
        history: {
          complete: state?.complete === true,
          positions: Number(state?.positions || 0),
          last_ok_at: state?.last_ok_at || null,
          last_error: state?.last_error || null,
        },
      });
    }

    return Response.json({ error: `Unknown action "${action}".` }, { status: 400 });
  } catch (error) {
    return Response.json({ error: String((error as any)?.message || error) }, { status: 500 });
  }
}