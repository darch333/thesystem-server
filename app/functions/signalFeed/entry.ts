import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { OWNER_USER_ID, groupAccess, visibleSignals } from '../../shared/signals/access.ts';

// The member's signal board, computed on the server. Replaces the old direct
// Signal reads for members: which signals a member may see is decided here —
// the signal's channel must be ticked for one of their groups, a group
// admin's per-signal client selection applies, and unassigned signals (a chat
// with no channel mapping) are owner-only. The owner (and app admins) see
// every channel's signals. An admin may pass user_id to preview exactly what
// one member sees.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const svc = base44.asServiceRole;
    let target = user;
    if (body?.user_id && String(body.user_id) !== String(user.id)) {
      if (user.role !== 'admin' && user.id !== OWNER_USER_ID) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      const t = await svc.entities.User.get(String(body.user_id)).catch(() => null);
      if (!t) return Response.json({ error: 'User not found' }, { status: 404 });
      target = t;
    }

    // Strict on the board only: a failed entitlement or list read throws here
    // and answers 500, so the desk keeps the board it already had instead of
    // being handed an empty list that looks like "no signals".
    const access = await groupAccess(svc, target, { strict: true });
    // Delete authority, decided on the server: the owner and app admins may
    // delete any visible signal; a group admin may delete a signal whose
    // channel one of their own groups ticks.
    const canDelete = (s: any) =>
      access.isOwner ||
      access.isAdmin ||
      (String(s?.channel || '') !== '' && access.adminTicks.has(String(s.channel)));
    // `range: "2w"` returns the previous two weeks of stored results (the
    // archived signals) instead of the live board. Anything else is the board.
    const history = String(body?.range || "") === "2w";
    const signals = (await visibleSignals(svc, access, target.id, 200, { strict: true, history })).map((s: any) => ({
      ...s,
      can_delete: canDelete(s),
    }));
    return Response.json({
      signals,
      count: signals.length,
      range: history ? "2w" : "day",
      // When this list was computed, so a desk can tell a fresh read from a
      // response that arrived out of order.
      read_at: new Date().toISOString(),
      is_owner: access.isOwner,
      ticked_channels: Array.from(access.ticked),
      groups: access.groupNames,
    });
  } catch (e) {
    return Response.json({ error: e?.message || 'Failed to load signals' }, { status: 500 });
  }
}