import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { shapePublicProfile, hasOwnerProfile } from '../../shared/groups/ownerProfile.ts';

// Public: the landing page's only view of a group. Deliberately unauthenticated
// so visitors see the owner profiles, and deliberately narrow — every outgoing
// field is shaped by shapePublicProfile, and groups with no owner profile are
// left out entirely so they keep looking exactly as they do today.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const page = await base44.asServiceRole.entities.Group.list('-created_date', 200);
    const groups = Array.isArray(page) ? page : page?.items || [];
    const profiles = groups
      // The owner alone decides whether a group is listed. Absent means listed,
      // so every group that appears today keeps appearing.
      .filter((g) => g?.landing_listed !== false)
      .filter(hasOwnerProfile)
      .map(shapePublicProfile)
      .filter((p) => p.key && p.owner_name);
    return Response.json({ profiles });
  } catch (error) {
    return Response.json({ error: error.message, profiles: [] }, { status: 500 });
  }
}