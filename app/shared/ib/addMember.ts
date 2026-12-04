// ── May this caller put this member into this group? ────────────────────────
//
// The whole rule in one pure function, so it is decided in exactly one place and
// can be proven without touching a session or a real member:
//
//   • the group must be in the caller's own network (their groups, or a sub IB's);
//   • the person cannot be the caller, an admin, or an IB;
//   • a person already in one of the caller's OWN groups may be moved between
//     them freely;
//   • a person in somebody else's group is refused to an IB outright — only the
//     app's owner may move them, and only after confirming it.

export type AddPlan =
  | { ok: true; needsConfirm: false }
  | { ok: false; status: number; error: string; needs_owner?: boolean; needs_confirm?: boolean; from?: any };

const nameOf = (u: any) => u?.full_name || u?.email || "Member";

export function planAddMember(args: {
  actorId: string;
  isOwner: boolean;
  ibIds: string[];
  group: any | null;
  target: any | null;
  currentGroup: any | null;
  confirmMove?: boolean;
}): AddPlan {
  const { actorId, isOwner, ibIds, group, target, currentGroup } = args;

  if (!group) {
    return { ok: false, status: 403, error: "That group is not yours." };
  }
  const groupOwner = String(group.owner_user_id || group.admin_user || "");
  const mine = groupOwner === String(actorId);
  const sub = ibIds.includes(groupOwner);
  if (!isOwner && !mine && !sub) {
    return {
      ok: false,
      status: 403,
      error: "That group belongs to another IB — you can only add members to your own groups.",
    };
  }

  if (!target) return { ok: false, status: 404, error: "That member could not be found." };
  if (String(target.id) === String(actorId)) return { ok: false, status: 400, error: "That is your own account." };
  if (target.role === "admin") return { ok: false, status: 400, error: "An admin cannot be added as a client." };
  if (ibIds.includes(String(target.id))) {
    return { ok: false, status: 400, error: "That member is an IB — an IB is not added as a client." };
  }

  const currentId = currentGroup ? String(currentGroup.id) : null;
  if (!currentId) return { ok: true, needsConfirm: false };
  if (currentId === String(group.id)) return { ok: true, needsConfirm: false };

  const currentOwner = String(currentGroup.admin_user || "");
  const inMyOwnGroup = currentOwner === String(actorId);
  if (inMyOwnGroup) return { ok: true, needsConfirm: false };

  if (!isOwner) {
    return {
      ok: false,
      status: 403,
      needs_owner: true,
      error: `${nameOf(target)} is already in ${currentGroup.name || "another group"}${
        currentOwner ? `, owned by ${currentGroup.admin_name || "another IB"}` : ""
      }. Only the owner can move a client between groups.`,
    };
  }
  if (args.confirmMove !== true) {
    return {
      ok: false,
      status: 409,
      needs_confirm: true,
      from: { group_id: currentId, group_name: currentGroup.name || null },
      error: `${nameOf(target)} is already in ${currentGroup.name || "another group"}. Confirm the move to put them in ${group.name}.`,
    };
  }
  return { ok: true, needsConfirm: false };
}