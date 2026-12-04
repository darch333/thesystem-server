import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveScope, memberGroupMap } from '../../shared/access/scope.ts';

// Everyone belonging to one group, read from the same map the clients list and
// its group badges use — so the member list, its count and the badge can never
// disagree. A client's group is their assigned group, falling back to their
// most recent MT5 request only when nothing is assigned. Read only.
//
// An app admin may open any group's member list (view only, and only summaries:
// name, email, access status, request status). A group lead may open only their
// own group, which they can also edit. Nothing here returns a trade row, an
// account login, a password or a token.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const groupId = body?.group_id;
    if (!groupId) return Response.json({ error: 'group_id is required' }, { status: 400 });

    const svc = base44.asServiceRole;
    const scope = await resolveScope(svc, user);
    const canEdit = scope.canEditAll || scope.groupIds.includes(groupId);

    // The owner and every app admin may view any group; anyone else only the
    // group they lead.
    if (!scope.seesAll && !canEdit) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const group = await svc.entities.Group.get(groupId).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!group) return Response.json({ error: 'Group not found' }, { status: 404 });

    const userList: any = await svc.entities.User.list().catch(() => []);
    const allUsers = Array.isArray(userList) ? userList : (userList?.items || []);
    const groupOf = await memberGroupMap(svc, allUsers);

    // Only used to offer the existing revoke action on a member who applied
    // through this group's signup code; it never decides membership.
    const reqPage = await svc.entities.MTAccessRequest
      .filter({ group_id: groupId }, { sort: '-created_date', limit: 200 })
      .catch(() => ({ items: [] }));
    const requestOf: Record<string, any> = {};
    for (const r of reqPage.items || []) {
      if (!r?.user_id) continue;
      const held = requestOf[r.user_id];
      if (!held || (held.status !== 'approved' && r.status === 'approved')) requestOf[r.user_id] = r;
    }

    const members = allUsers
      .filter((u) => groupOf[u.id] === groupId)
      .map((u) => ({
        user_id: u.id,
        name: u.full_name || u.email || 'Member',
        email: u.email || '',
        access_status: u.access_status || 'active',
        joined_at: u.created_date || null,
        request_id: requestOf[u.id]?.id || null,
        request_status: requestOf[u.id]?.status || null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return Response.json({
      group: { id: group.id, name: group.name, code: group.code || '', active: group.active !== false },
      can_edit: canEdit,
      count: members.length,
      members,
    });
  } catch {
    return Response.json({ error: 'Failed to load group members' }, { status: 500 });
  }
}