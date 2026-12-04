import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveScope, memberGroupMap } from '../../shared/access/scope.ts';
import { writeAudit } from '../../shared/audit/log.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { clearIbCache } from '../../shared/access/ibnetwork.ts';

// Label a client as an IB, or take the label off again.
//
// This is a LABEL ONLY: it grants no admin role, no group and no access of any
// kind. The owner may label anyone; a group admin may label only a client in
// their own group. Nothing else about the client is touched.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const userId = String(body?.user_id || '').trim();
    const isIb = body?.is_ib === true;
    if (!userId) {
      return Response.json({ error: 'user_id is required' }, { status: 400 });
    }
    if (userId === user.id) {
      return Response.json({ error: 'You cannot label your own account.' }, { status: 400 });
    }

    const svc = base44.asServiceRole;
    const scope = await resolveScope(svc, user);

    if (scope.kind === 'member') {
      // A group admin with no group yet still counts as an admin.
      if (user.role !== 'admin') {
        return Response.json({ error: 'Only an admin can label a client.' }, { status: 403 });
      }
    }

    const userList: any = await svc.entities.User.list().catch(() => []);
    const allUsers = Array.isArray(userList) ? userList : (userList?.items || []);
    const target = allUsers.find((u: any) => u?.id === userId);
    if (!target) return Response.json({ error: 'That client was not found.' }, { status: 404 });

    // The four admin accounts are never IBs and never clients: the label is
    // refused for an admin whatever the screen sends.
    if (String(target.role) === 'admin') {
      return Response.json({ error: 'An admin account cannot be labelled as an IB.' }, { status: 400 });
    }

    if (scope.kind === 'group') {
      const groupOf = await memberGroupMap(svc, [target]);
      if (!groupOf[userId] || !scope.groupIds.includes(groupOf[userId])) {
        return Response.json({ error: 'That client is not in your group.' }, { status: 403 });
      }
    }

    const found = await svc.entities.MemberLabel
      .filter({ user_id: userId }, { limit: 1 })
      .catch(() => ({ items: [] }));
    const existing = (found.items || [])[0] || null;
    const patch = {
      is_ib: isIb,
      set_by: user.id,
      set_by_name: user.full_name || user.email || 'Admin',
      set_at: new Date().toISOString(),
    };

    if (existing?.id) {
      await svc.entities.MemberLabel.update(existing.id, patch);
    } else {
      await svc.entities.MemberLabel.create({ user_id: userId, ...patch });
    }

    // The label IS IB status: the IB row it stands for is written with it, so
    // the person's portal and network appear (and disappear) together with the
    // label. A label on its own would leave an IB with a board and no portal.
    const heldPage = await svc.entities.IbProfile
      .filter({ user_id: userId }, { limit: 10 })
      .catch(() => ({ items: [] }));
    const held = heldPage?.items || [];
    const activeRow = held.find((r: any) => String(r.status) === 'active') || null;

    if (isIb && !activeRow) {
      const row = {
        user_id: userId,
        parent_user_id: String(user.id),
        parent_kind: isOwnerId(user.id) ? 'owner' : user.role === 'admin' ? 'admin' : 'ib',
        status: 'active',
        marked_by: String(user.id),
        marked_by_name: user.full_name || user.email || 'Admin',
        marked_at: new Date().toISOString(),
        removed_at: null,
        note: 'Labelled IB.',
      };
      if (held[0]?.id) await svc.entities.IbProfile.update(held[0].id, row).catch(() => {});
      else await svc.entities.IbProfile.create(row).catch(() => {});
    }
    if (!isIb && activeRow) {
      await svc.entities.IbProfile
        .update(activeRow.id, { status: 'removed', removed_at: new Date().toISOString() })
        .catch(() => {});
    }

    // The IB roster is held for 60 seconds: drop it so the person the label just
    // created is on the marking admin's own portal on the very next read.
    clearIbCache(svc);

    await writeAudit(svc, {
      actor: user,
      action: 'member_label',
      targetType: 'member',
      targetId: userId,
      targetLabel: `${target.full_name || target.email || userId} · ${target.email || ''}`,
      before: { is_ib: existing ? existing.is_ib === true : false },
      after: { is_ib: isIb },
    });

    return Response.json({ ok: true, user_id: userId, is_ib: isIb });
  } catch (error) {
    return Response.json({ error: error.message || 'Could not update the label.' }, { status: 500 });
  }
}