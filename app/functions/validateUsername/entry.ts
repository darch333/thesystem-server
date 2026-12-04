import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';

// Checks whether a display username is free before the profile saves it.
// Service role, because a member cannot list other users.

export default async function (req) {
  const base44 = createClientFromRequest(req);
  const me = await base44.auth.me().catch(() => null);
  if (!me) return Response.json({ error: 'Sign in first' }, { status: 401 });

  const { username } = await req.json().catch(() => ({}));
  const name = (username || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(name)) {
    return Response.json({ valid: false, available: false, reason: 'Usernames are 3-20 characters: letters, numbers, underscores' });
  }

  const svc = base44.asServiceRole;
  const page = await svc.entities.User.list();
  const items = page?.items ?? page ?? [];
  const takenByOther = items.some((u) => (u.username || '').toLowerCase() === name && u.id !== me.id);
  return Response.json({ valid: true, available: !takenByOther, reason: takenByOther ? 'That username is taken' : null });
}