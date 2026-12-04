import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { cleanCode } from '../../shared/groups/codes.ts';
import { resolveCodeWithRoute } from '../../shared/groups/codeRoutes.ts';
import { placementDecision, placeClientInGroup } from '../../shared/groups/placeByCode.ts';

// The sign-up code, turned into a group membership.
//
// Called twice by the sign-up flow:
//  - { code, check_only: true } before the account exists, so an unknown or
//    inactive code is refused with its own message and never reaches sign-up;
//  - { code } after the account is verified, which writes the membership.
//
// It is also the step a client who could not be placed sees on their next open
// (in no group, or in a group with no owner). The decision — may this code place
// them, or are they already settled in a group that has an owner — is made in
// shared/groups/placeByCode.ts, the one place it is decided.
//
// The write only ever touches the caller's own group and the code they came in
// with, so two people signing up with one code at the same moment cannot collide,
// and a repeated call is idempotent. A member who already has a group with an
// owner keeps it: a code typed later never moves anybody.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));
    const code = cleanCode(body?.code);
    const checkOnly = body?.check_only === true;

    const svc = base44.asServiceRole;
    const groupPage = await svc.entities.Group.filter({}, { sort: 'created_date', limit: 500 });
    const groups = groupPage.items || [];
    // A code that carries its own route places the client in that route's group
    // and belongs to that route's IB; every other code answers exactly as before.
    const match = await resolveCodeWithRoute(svc, groups, code);

    if (checkOnly) {
      return match.ok
        ? Response.json({ ok: true, group: { id: match.group.id, name: match.group.name } })
        : Response.json({ ok: false, reason: match.reason, error: match.message });
    }

    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const heldId = String(user.group_id || '');
    const held = heldId ? groups.find((g) => String(g.id) === heldId) || null : null;

    const decision = placementDecision(user, held, match);

    if (!decision.ok) {
      // A group that HAS an owner is never taken away by a typed code: they read
      // the current group back instead of being moved.
      if (decision.reason === 'owned_group') {
        return Response.json({
          ok: true,
          already: true,
          group: held ? { id: held.id, name: held.name } : null,
          error: null,
        });
      }
      return Response.json({ ok: false, reason: decision.reason, error: decision.error });
    }

    if (decision.already) {
      return Response.json({
        ok: true,
        already: true,
        group: { id: decision.group.id, name: decision.group.name },
      });
    }

    // The client is placed at once. Their access is not changed here: the join is
    // recorded as a request for that group's owner, who accepts or declines it on
    // their own board. Nothing is sent to them.
    await placeClientInGroup(svc, user, decision.group, code, match.ib_user_id);

    return Response.json({
      ok: true,
      assigned: true,
      group: { id: decision.group.id, name: decision.group.name },
      awaiting_owner: Boolean(decision.group.admin_user),
    });
  } catch {
    return Response.json({ error: 'Could not apply the access code' }, { status: 500 });
  }
}