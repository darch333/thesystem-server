// ── A code typed after sign-up, turned into a place in a group ──────────────
//
// A client who came in without a group, or into a group whose owner has gone,
// is asked for their group code on their next open. The decision of whether that
// code may place them is made here, in one place, and it never guesses:
//
//   • no group at all          → the code places them;
//   • their group has no owner → the code places them (that group was nobody's);
//   • their group has an owner → NEVER moved, whatever code they type;
//   • the group the code names is missing, inactive or named by two groups → the
//     code is refused with its own message and they try again.
//
// Placing someone writes only their group and the code they came in with. Their
// role, approval, access status and history are untouched, and the join is
// recorded as a request for that group's owner through the existing flow.

import { recordClientRequest } from './clientRequests.ts';

const str = (v: any) => String(v ?? '').trim();

export type PlaceMatch = { ok: true; group: any } | { ok: false; reason: string; message: string };

export interface Placement {
  ok: boolean;
  already?: boolean;
  reason?: string;
  error?: string;
  group?: any;
}

// The pure decision. `currentGroup` is the client's group row as stored, or null
// when their account names no group that still exists.
export function placementDecision(user: any, currentGroup: any, match: PlaceMatch): Placement {
  if (!match?.ok) {
    return { ok: false, reason: (match as any)?.reason || 'not_found', error: (match as any)?.message || 'Access code not recognised.' };
  }
  const group = (match as any).group;
  const held = str(user?.group_id);

  // Already in this very group: nothing to write, nothing to ask the owner again.
  if (held && currentGroup?.id && str(currentGroup.id) === str(group.id)) {
    return { ok: true, already: true, group };
  }
  // A group with an owner is settled: it is never taken away by a typed code.
  if (held && currentGroup?.admin_user) {
    return {
      ok: false,
      reason: 'owned_group',
      error: 'You are already linked to a group. Ask your group admin if you need to be moved.',
    };
  }
  return { ok: true, group };
}

// The write: the client's group and the code they came in with, then the join is
// recorded for that group's owner. Never a role, an approval or an access change.
export async function placeClientInGroup(svc: any, user: any, group: any, code: any, ibUserId?: any): Promise<void> {
  if (!user?.id || !group?.id) return;
  await svc.entities.User.update(user.id, {
    group_id: String(group.id),
    signup_code: str(code) || null,
    access_code: str(code) || null,
  });
  await recordClientRequest(svc, user, group, code, ibUserId).catch(() => null);
}