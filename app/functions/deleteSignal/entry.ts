import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { groupAccess } from '../../shared/signals/access.ts';
import { pulseBoard } from '../../shared/signals/pulse.ts';

// Admin delete for desk signals. The owner may delete any signal; a group
// admin may delete a signal whose channel one of their own groups ticks —
// the same "visible to their group" rule the board itself uses.
//
// Deleting removes the signal from the board, the stats, the feed and every
// member's screen at once (the records simply cease to exist), clears the
// signal's entry-zone marker, and any Telegram fan-out that had not yet run
// finds the signal gone and skips it cleanly (telegramNotify). Trades already
// placed from the signal are never touched — they stay on the Active Trades
// desk with their broker tickets.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const signalId = String(body?.signal_id || '');
    if (!signalId) return Response.json({ error: 'signal_id is required' }, { status: 400 });

    const svc = base44.asServiceRole;
    const sig = await svc.entities.Signal.get(signalId).catch(() => null);
    if (!sig) return Response.json({ error: 'Signal not found' }, { status: 404 });

    const access = await groupAccess(svc, user);
    const allowed =
      access.isOwner ||
      access.isAdmin ||
      (String(sig.channel || '') !== '' && access.adminTicks.has(String(sig.channel)));
    if (!allowed) return Response.json({ error: 'Forbidden' }, { status: 403 });

    await svc.entities.Signal.delete(signalId);
    // The entry-zone marker dies with the signal — nothing left to lock.
    await svc.entities.ZoneGate.delete(signalId).catch(() => null);
    // The one deliberate way a signal leaves a board: every open desk hears it
    // and redraws at once, so a deletion is never mistaken for a failed read.
    await pulseBoard(svc, 'deleted', sig);
    console.log(`[deleteSignal] ${new Date().toISOString()} user=${user.id} deleted signal=${signalId} pair=${sig.pair}`);
    return Response.json({ ok: true, deleted: signalId });
  } catch (e) {
    return Response.json({ error: e?.message || 'Delete failed' }, { status: 500 });
  }
}