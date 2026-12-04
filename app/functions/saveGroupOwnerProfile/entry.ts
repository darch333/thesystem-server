import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { sanitizeProfile, shapePublicProfile } from '../../shared/groups/ownerProfile.ts';
import { isOwnerId } from '../../shared/access/owner.ts';

// Saves a group's owner profile. The app owner (app-admin role) may edit any
// group; a group admin may edit only the group assigned to them. The permission
// test runs here on the server, never in the console that renders the form.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) {
      return Response.json({ error: 'Unauthorised' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const groupId = typeof body.group_id === 'string' ? body.group_id.trim() : '';
    if (!groupId) {
      return Response.json({ error: 'A group is required' }, { status: 400 });
    }

    const group = await base44.asServiceRole.entities.Group
      .get(groupId)
      .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!group) {
      return Response.json({ error: 'Group not found' }, { status: 404 });
    }

    // How a group looks — its pictures, its information and whether it appears
    // on the landing page — is the app owner's decision alone. A group owner
    // keeps the group, its code and its members; they do not restyle it.
    if (!isOwnerId(user.id)) {
      return Response.json({ error: 'Only the owner can edit how a group appears.' }, { status: 403 });
    }

    const fields: Record<string, any> = sanitizeProfile(body.profile || {});
    if (typeof body?.landing_listed === 'boolean') fields.landing_listed = body.landing_listed;
    if (!Object.keys(fields).length) {
      return Response.json({ error: 'Nothing to save' }, { status: 400 });
    }

    const updated = await base44.asServiceRole.entities.Group.update(groupId, fields);
    return Response.json({ ok: true, profile: shapePublicProfile(updated) });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}