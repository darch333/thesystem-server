import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveScope, memberGroupMap, canTouchMember } from '../../shared/access/scope.ts';
import { writeAudit } from '../../shared/audit/log.ts';

// Revoke a member's permission to use the platform.
//
// What it does: flips the member's access status to revoked, which the app gate
// reads on the next open or refresh and refuses — sending them back to the MT5
// sign-up screen to request access again.
//
// What it deliberately never does: delete the user, their trades, journal,
// signals history, stats, group membership or MT5 account record; change or
// close any position or order on the broker; or touch the broker session.
//
// Authority: the owner may revoke anyone. An admin only a member of their own
// group — every other attempt is refused here, on the server.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const userId = body?.user_id;
    if (!userId) return Response.json({ error: 'user_id is required' }, { status: 400 });
    if (userId === user.id) {
      return Response.json({ error: 'You cannot revoke your own access' }, { status: 400 });
    }

    const svc = base44.asServiceRole;
    const scope = await resolveScope(svc, user);
    // An app admin may act on anyone, exactly as the owner does; a group lead
    // only inside the group they lead.
    if (!scope.canEditAll && !scope.groupIds.length) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const target = await svc.entities.User.get(userId).catch(() => null);
    if (!target) return Response.json({ error: 'Member not found' }, { status: 404 });
    if (target.id === user.id || (target.role === 'admin' && !scope.canEditAll)) {
      // A group lead never acts on an admin account.
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const groupOf = await memberGroupMap(svc, [target]);
    const groupId = groupOf[userId] || null;
    if (!canTouchMember(scope, groupId)) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Read-only look at open trades, for the audit note. Nothing is changed.
    const [posPage, ordPage] = await Promise.all([
      svc.entities.LivePosition.filter({ owner_user_id: userId }, { limit: 100 }).catch(() => ({ items: [] })),
      svc.entities.AutoCopyOrder.filter(
        { owner_user_id: userId, status: { $in: ['queued', 'sent'] } },
        { limit: 100 }
      ).catch(() => ({ items: [] })),
    ]);
    const openCount = (posPage.items || []).length + (ordPage.items || []).length;

    await svc.entities.User.update(userId, {
      access_status: 'revoked',
      access_revoked_at: new Date().toISOString(),
      access_revoked_by: user.id,
    });

    const group = groupId ? await svc.entities.Group.get(groupId).catch(() => null) : null;
    await svc.entities.AccessAudit.create({
      action: 'revoke',
      actor_user_id: user.id,
      actor_name: user.full_name || user.email || 'Admin',
      actor_role: scope.isOwner ? 'owner' : 'admin',
      target_user_id: userId,
      target_name: target.full_name || target.email || 'Member',
      group_id: groupId,
      group_name: group?.name || null,
      detail: openCount
        ? `Access revoked; ${openCount} open trade${openCount === 1 ? '' : 's'} left untouched`
        : 'Access revoked; no open trades',
      at: new Date().toISOString(),
    }).catch(() => null);

    await writeAudit(svc, {
      actor: user,
      action: 'member_revoke',
      targetType: 'member',
      targetId: userId,
      targetLabel: `${target.full_name || target.email || userId} · ${target.email || ''}`,
      before: { access_status: target.access_status || 'active' },
      after: { access_status: 'revoked' },
      detail: openCount
        ? `Access revoked; ${openCount} open trade${openCount === 1 ? '' : 's'} left untouched`
        : 'Access revoked; no open trades',
    });

    return Response.json({ ok: true, user_id: userId, open_trades: openCount });
  } catch {
    return Response.json({ error: 'Revoke failed' }, { status: 500 });
  }
}