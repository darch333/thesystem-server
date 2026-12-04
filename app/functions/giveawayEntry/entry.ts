import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { stateOf } from '../../shared/giveaway/rules.ts';
import { markBoardStale } from '../../shared/giveaway/board.ts';
import { staffBlock, accountState } from '../../shared/giveaway/access.ts';

// Opt in, or opt out, of one giveaway.
//
// The rules are enforced here, not in the screen: an admin or the owner is
// refused, and nobody can join after the window has closed.
//
// EVERYONE ELSE MAY JOIN, whatever state their account is in. An unreadable or
// unconnected account does not block the entry — it only means their counting
// starts once their account reads, from their opt-in time forward. Opting out
// before the end removes them from the leaderboard; the row is kept so the
// change is on the record. One row per member per giveaway, so a repeat tap can
// never create a second entry. Nothing is announced to anyone — no email, no
// push, no message, and no chat message.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || '');
    const giveawayId = String(body?.giveaway_id || '');
    if (!giveawayId || !['opt_in', 'opt_out'].includes(action)) {
      return Response.json({ error: 'Choose a giveaway and whether to join it.' }, { status: 400 });
    }

    const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
    const g = rowsOf(await svc.entities.Giveaway.filter({ id: giveawayId }, { limit: 1 }))[0];
    if (!g || g.active === false) return Response.json({ error: 'That giveaway is not open.' }, { status: 404 });

    const staff = await staffBlock(svc, user);
    if (staff) return Response.json({ error: staff, staff_block: true }, { status: 403 });

    const state = stateOf(g);
    if (state === 'finished') {
      return Response.json({ error: 'This giveaway has ended, so entries are closed.' }, { status: 409 });
    }

    const key = `${giveawayId}:${user.id}`;
    const existing = rowsOf(await svc.entities.GiveawayEntry.filter({ key }, { limit: 1 }))[0] || null;
    // Only the name the giveaway already shows — never an email, phone or login.
    const displayName = String(user.full_name || '').trim() || 'Member';
    const account = await accountState(svc, user.id);

    if (action === 'opt_in') {
      if (existing?.status === 'opted_in') {
        return Response.json({
          ok: true, status: 'opted_in', already: true,
          opted_in_at: existing.opted_in_at || null, chat_joined_at: existing.chat_joined_at || null, account,
        });
      }
      const at = new Date().toISOString();
      if (existing) {
        await svc.entities.GiveawayEntry.update(existing.id, {
          status: 'opted_in', opted_in_at: at, display_name: displayName, chat_joined_at: at,
        });
      } else {
        await svc.entities.GiveawayEntry.create({
          key, giveaway_id: giveawayId, user_id: user.id, display_name: displayName, status: 'opted_in',
          opted_in_at: at, chat_joined_at: at,
        });
      }
      await markBoardStale(svc, giveawayId);
      return Response.json({ ok: true, status: 'opted_in', opted_in_at: at, chat_joined_at: at, account });
    }

    if (!existing || existing.status !== 'opted_in') {
      return Response.json({ ok: true, status: existing?.status || 'opted_out', already: true });
    }
    const at = new Date().toISOString();
    await svc.entities.GiveawayEntry.update(existing.id, { status: 'opted_out', opted_out_at: at });
    await markBoardStale(svc, giveawayId);
    return Response.json({ ok: true, status: 'opted_out', opted_out_at: at });
  } catch (error) {
    return Response.json({ error: String((error as any)?.message || error) }, { status: 500 });
  }
}