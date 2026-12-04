import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';

// Presence heartbeat: stamps the caller's last_active_at so the admin console
// can count who is on the app right now (last five minutes). It only ever
// writes the caller's own timestamp.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user?.id) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    await base44.asServiceRole.entities.User.update(user.id, {
      last_active_at: new Date().toISOString()
    });
    return Response.json({ ok: true });
  } catch {
    return Response.json({ error: 'Heartbeat failed' }, { status: 500 });
  }
}