import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';

// The signed-in member's own group — just the few fields a member needs (its
// name and its Telegram room). A group list is never returned to a member, so
// this answers one group, the one they belong to, and nothing else.
function httpsOrNull(v) {
  try {
    const u = new URL(String(v || '').trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const svc = base44.asServiceRole;
    let groupId = user.group_id || null;

    if (!groupId) {
      const page = await svc.entities.MTAccessRequest.filter(
        { user_id: user.id },
        { sort: '-created_date', limit: 5 }
      ).catch(() => ({ items: [] }));
      groupId = (page.items || []).find((r) => r.group_id)?.group_id || null;
    }
    if (!groupId) return Response.json({ group: null });

    const group = await svc.entities.Group
      .get(groupId)
      .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!group) return Response.json({ group: null });

    return Response.json({
      // A group's own links, when the owner has set them. Blank means the member
      // simply gets the system's links, so nothing is returned for them.
      group: {
        id: group.id,
        name: group.name,
        telegram_url: group.telegram_url || null,
        challenge_url: httpsOrNull(group.challenge_url),
        autocopier_url: httpsOrNull(group.autocopier_url),
      },
    });
  } catch {
    return Response.json({ error: 'Could not load your group' }, { status: 500 });
  }
}