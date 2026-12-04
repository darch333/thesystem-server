// ============================================================================
// A SUB IB.
//
// An admin marks a client IB on the members list. That label grants exactly one
// thing: the MT5 access review board, where an IB may approve or reject any
// pending request, so their own clients never wait on an admin. It is not an
// app-admin role, it opens nothing else in the console, and it reads no member's
// records outside the board it is given.
//
// Anything asking "may this member review MT5 requests" asks here — never by
// re-reading the label in a function of its own.
// ============================================================================

import { isAdmin } from "./admin.ts";

/** True when an admin has labelled this member an IB. */
export async function isIbMember(svc: any, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const page = await svc.entities.MemberLabel
    .filter({ user_id: userId }, { limit: 1 })
    .catch(() => ({ items: [] }));
  const row = (page.items || [])[0];
  return row?.is_ib === true;
}

/**
 * The two kinds of MT5 reviewer, resolved once per call:
 *  - admin: the app-admin role (the owner holds it too)
 *  - ib: a member labelled IB, with no app-admin role
 */
export async function reviewerRole(svc: any, user: any): Promise<{ admin: boolean; ib: boolean }> {
  if (!user) return { admin: false, ib: false };
  if (isAdmin(user)) return { admin: true, ib: false };
  return { admin: false, ib: await isIbMember(svc, user.id) };
}

/**
 * Every group this member owns — the groups whose sign-up code their clients
 * join with. This is the whole of an IB's reach: nothing outside it is theirs
 * to read or to decide.
 */
export async function ownedGroupIds(svc: any, userId: string | null | undefined): Promise<string[]> {
  if (!userId) return [];
  const page = await svc.entities.Group
    .filter({ admin_user: String(userId) }, { limit: 100 })
    .catch(() => ({ items: [] }));
  const rows = page?.items ?? page ?? [];
  return (Array.isArray(rows) ? rows : []).filter(Boolean).map((g: any) => String(g.id));
}

/**
 * May this reviewer read or decide this request? An admin anywhere; an IB only
 * when the request came in with a code belonging to a group they own.
 */
export async function canReviewRequest(
  svc: any,
  user: any,
  reviewer: { admin: boolean; ib: boolean },
  groupId: any,
): Promise<boolean> {
  if (reviewer.admin) return true;
  if (!reviewer.ib || !groupId) return false;
  const ids = await ownedGroupIds(svc, String(user?.id || ''));
  return ids.includes(String(groupId));
}