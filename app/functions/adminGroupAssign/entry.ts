import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveScope, memberGroupMap, canTouchMember } from '../../shared/access/scope.ts';
import { writeAudit } from '../../shared/audit/log.ts';

// Put a client in a group, move them, or remove them from it — one group at
// most. Accepts a single user_id or a batch of user_ids for a bulk assign. The
// owner may do this for any group; a group admin only for their own group, and
// only for a client already in it. Nothing is ever renamed, merged or deleted:
// this writes the client's group assignment and an audit line, nothing else —
// access, requests, trades, signals and MT5 records are untouched.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const single = body?.user_id || null;
    const batch = Array.isArray(body?.user_ids) ? body.user_ids.filter(Boolean) : [];
    const ids: string[] = [...new Set([...batch, ...(single ? [single] : [])])].slice(0, 200);
    const wanted = body?.group_id || null;
    if (!ids.length) return Response.json({ error: 'user_id or user_ids is required' }, { status: 400 });

    const svc = base44.asServiceRole;
    const scope = await resolveScope(svc, user);
    // The owner moves anyone. An admin, an IB or a group lead moves clients
    // inside the groups they own — never another person's.
    if (!scope.canEditAll && !scope.groupIds.length) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    let group: any = null;
    if (wanted) {
      group = await svc.entities.Group.get(wanted).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
      if (!group) return Response.json({ error: 'Group not found' }, { status: 404 });
      if (!scope.canEditAll && !scope.groupIds.includes(wanted)) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
    }

    // One read of the directory gives every current group and display name.
    const userList: any = await svc.entities.User.list().catch(() => []);
    const allUsers = Array.isArray(userList) ? userList : (userList?.items || []);
    const byId = new Map(allUsers.map((u: any) => [u.id, u]));
    const groupOf = await memberGroupMap(svc, allUsers);
    const groupPage = await svc.entities.Group.filter({}, { limit: 200 }).catch(() => ({ items: [] }));
    const nameById = Object.fromEntries((groupPage.items || []).map((g: any) => [g.id, g.name]));

    const pending: any[] = [];
    const results: any[] = [];
    for (const uid of ids) {
      const target: any = byId.get(uid);
      if (!target) { results.push({ user_id: uid, ok: false, error: 'Member not found' }); continue; }
      const currentGroupId = groupOf[uid] || null;
      if (!canTouchMember(scope, currentGroupId)) {
        results.push({ user_id: uid, ok: false, error: 'Forbidden' });
        continue;
      }
      if (currentGroupId === wanted) {
        results.push({ user_id: uid, ok: true, unchanged: true, group_id: wanted });
        continue;
      }
      pending.push({ uid, target, currentGroupId });
    }

    const settled = await Promise.allSettled(
      pending.map((p) => svc.entities.User.update(p.uid, { group_id: wanted }))
    );

    // An IB given a group owns it: a group with no lead becomes theirs, so their
    // portal shows that group, the people in it and the requests its code brings
    // in. A group that already has an owner is never taken from them.
    if (wanted && group && !group.admin_user) {
      const assignedOk = pending.filter((p, i) => settled[i].status === 'fulfilled');
      if (assignedOk.length) {
        const ibPage = await svc.entities.IbProfile.filter({ status: 'active' }, { limit: 1000 }).catch(() => ({ items: [] }));
        const isIb = new Set((ibPage?.items || []).map((r: any) => String(r.user_id)));
        const leadRow = assignedOk.find((p) => p.target.role === 'ib' || isIb.has(String(p.uid))) || null;
        if (leadRow) {
          const taken = await svc.entities.Group.update(wanted, { admin_user: String(leadRow.uid) }).then(() => true).catch(() => false);
          if (taken) group.admin_user = String(leadRow.uid);
        }
      }
    }

    const audits: any[] = [];
    const nowIso = new Date().toISOString();
    settled.forEach((outcome, i) => {
      const p = pending[i];
      if (outcome.status !== 'fulfilled') {
        results.push({ user_id: p.uid, ok: false, error: 'Update failed' });
        return;
      }
      const fromName = p.currentGroupId ? nameById[p.currentGroupId] || null : null;
      const action = !wanted ? 'unassign' : p.currentGroupId ? 'move' : 'assign';
      const detail = !wanted
        ? `Removed from ${fromName || 'their group'}`
        : p.currentGroupId
          ? `Moved from ${fromName || 'previous group'} to ${group.name}`
          : `Added to ${group.name}`;
      audits.push({
        action,
        actor_user_id: user.id,
        actor_name: user.full_name || user.email || 'Admin',
        actor_role: scope.isOwner ? 'owner' : 'admin',
        target_user_id: p.uid,
        target_name: p.target.full_name || p.target.email || 'Member',
        group_id: wanted || p.currentGroupId || null,
        group_name: group?.name || fromName || null,
        detail,
        at: nowIso,
      });
      results.push({ user_id: p.uid, ok: true, action, group_id: wanted, detail });
    });

    if (audits.length) await svc.entities.AccessAudit.bulkCreate(audits).catch(() => null);

    // One line in the append-only admin log for this action, naming every member
    // whose group it changed.
    const changed = results.filter((r) => r.ok && !r.unchanged);
    if (changed.length) {
      await writeAudit(svc, {
        actor: user,
        action: wanted ? 'member_group_assign' : 'member_group_remove',
        targetType: 'member',
        targetId: wanted || null,
        targetLabel: group?.name || 'No group',
        before: { members: changed.map((r) => ({ user_id: r.user_id, group_id: r.group_id })) },
        after: { group_id: wanted, count: changed.length },
        detail: changed.length === 1 ? changed[0].detail : `${changed.length} members updated`,
      });
    }

    const updated = results.filter((r) => r.ok && !r.unchanged);
    const unchanged = results.filter((r) => r.ok && r.unchanged).length;
    const failed = results.filter((r) => !r.ok);

    // A single client keeps its original response shape for the inline cell.
    if (single && !batch.length) {
      const mine = results.find((r) => r.user_id === single) || {};
      if (!mine.ok) return Response.json({ error: mine.error || 'Group assignment failed' }, { status: mine.error === 'Forbidden' ? 403 : 400 });
      if (mine.unchanged) return Response.json({ ok: true, unchanged: true, group_id: wanted });
      return Response.json({
        ok: true,
        action: mine.action,
        group_id: wanted,
        group_name: group?.name || null,
        detail: mine.detail,
      });
    }

    return Response.json({
      ok: updated.length > 0 || unchanged > 0,
      group_id: wanted,
      group_name: group?.name || null,
      updated: updated.length,
      unchanged,
      failed: failed.length,
      results,
    });
  } catch {
    return Response.json({ error: 'Group assignment failed' }, { status: 500 });
  }
}