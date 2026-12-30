// The ONE access decision the app's gate reads.
//
// The gate in the app (MtAccessGate) asks this and nothing else: it is either
// given the system, or it is shown the "access requested" screen. So every way a
// member can be let in has to be answered HERE, or an accepted client stays
// behind that screen no matter how many times they refresh.
//
// There are two ways in for a client, and both are access granted:
//   • their MT5 access request is approved (the MT5 review board / Admin Control
//     / the group lead's review screen), or
//   • their join was accepted — the IB Portal's Accept, or being added to a
//     group — which is recorded as an accepted client request.
// A revoke closes the door again: an explicit access_status 'revoked' on the
// member, or their newest MT5 request revoked.
import { resolveScope } from './scope.ts';
import { allGroups } from './ibnetwork.ts';
import { isIbMember } from './ib.ts';
import { ensureMemberAccount } from '../mtaccess/linkAccount.ts';
import { mergedDetail, missingDetails } from '../mtaccess/details.ts';
import { adminIdentity } from './staff.ts';
import { isTesterEmail } from './testers.ts';

export async function resolveAccessDecision(base44: any, user: any) {
  const svc = base44.asServiceRole;
  const scope = await resolveScope(svc, user);

  // ── Staff first, and before every form decision ──────────────────────────
  // Decided for the PERSON, not for this one record: an admin who also holds a
  // member account is still an admin there, and must never be shown the access
  // request form, the missing-details form or the group-code step. Answered
  // before any request, group or detail read, so no form can ever be built for
  // a staff member and no client read is spent on them.
  const staff = await adminIdentity(svc, user);
  if (staff.isAdminPerson) {
    return {
      allowed: true,
      scope: scope.kind,
      is_owner: scope.isOwner,
      is_ib: scope.isIb,
      leads_group: false,
      reviews_mt5: true,
      status: 'active',
      via: staff.linked_to.length ? 'admin_linked' : 'admin',
    };
  }

  // A named tester is let in without any request or form (see testers.ts).
  if (isTesterEmail(user.email) && user.access_status !== 'revoked') {
    return { allowed: true, scope: scope.kind, is_owner: false, is_ib: false, leads_group: false, reviews_mt5: false, status: 'active', via: 'tester' };
  }

  const revoked = user.access_status === 'revoked';
  // A group lead holds no app-admin role: they get their own group's page and
  // nothing else, so the app can offer them the way in.
  const leadsGroup = scope.kind === 'group' && !scope.isAdmin;
  // An admin, or a member an admin has labelled IB, reviews MT5 requests —
  // the only thing the IB label opens, so the app can offer them the board.
  const reviewsMt5 = scope.isAdmin || await isIbMember(svc, user.id);

  // Each answer is read directly, not scanned out of the five newest rows: an
  // approved request or an accepted join is never missed because more than five
  // requests came after it.
  const [approvedPage, acceptedPage, latestPage] = await Promise.all([
    svc.entities.MTAccessRequest
      .filter({ user_id: user.id, status: 'approved' }, { limit: 1 })
      .catch(() => ({ items: [] })),
    svc.entities.ClientRequest
      .filter({ user_id: user.id, status: 'accepted' }, { limit: 1 })
      .catch(() => ({ items: [] })),
    svc.entities.MTAccessRequest
      .filter({ user_id: user.id }, { sort: '-created_date', limit: 5 })
      .catch(() => ({ items: [] })),
  ]);

  const requests = latestPage?.items || [];
  const approved = (approvedPage?.items || []).length > 0;
  const joined = (acceptedPage?.items || []).length > 0;
  const pending = requests.some((r: any) => r.status === 'pending');
  const latestRow = requests[0] || null;
  const latest = latestRow?.status || null;
  // An MT5 revoke is a decision of its own: it closes the door again, so a join
  // accepted before it can never hold it open.
  const mtRevoked = latest === 'revoked';

  const base = {
    scope: scope.kind,
    is_owner: scope.isOwner,
    is_ib: scope.isIb,
    leads_group: leadsGroup,
    reviews_mt5: reviewsMt5,
  };

  // A client's own details, from the records that already hold them. When any of
  // the five is missing, the app asks them for the rest before they continue —
  // admins and IBs are never asked, because they are staff, not clients.
  const joinedRows = acceptedPage?.items || [];
  const detail = mergedDetail(user, requests, joinedRows);
  // A member an admin has waived (details_waived, set by tools/let-in.mts) is never asked for the form.
  const waived = user.details_waived === true;
  const gaps = waived ? [] : missingDetails(detail);

  // ── The group-code step ──────────────────────────────────────────────────
  // A client the platform cannot place — in no group at all, or in a group whose
  // owner has gone — is asked for their group code on this open. It is a request,
  // not a block: their access, group and approval are untouched while they do it,
  // and a client in a group that HAS an owner is never asked and never moved.
  // The group rows are the same shared, cached read the scope above already made.
  const groups = await allGroups(svc).catch(() => []);
  const heldGroupId = String(user.group_id || '');
  const heldGroup = heldGroupId ? (groups || []).find((g: any) => String(g?.id) === heldGroupId) || null : null;
  const groupCodeAnswer = {
    needed: !waived && (!heldGroup || !heldGroup.admin_user),
    reason: !heldGroup ? 'no_group' : !heldGroup.admin_user ? 'no_owner' : null,
    group_name: heldGroup?.name || null,
  };

  const detailsAnswer = {
    complete: gaps.length === 0,
    missing: gaps,
    group_code: groupCodeAnswer,
    // Marked by the details sweep: the form is a required step on this open, and
    // the screen says why. It blocks nothing else — their access, group and
    // approval are untouched.
    needs_details: !waived && user.details_needed === true,
    // Only what they have already given, so the form is pre-filled and never
    // asks again for a field that is already known. Never a password.
    prefill: {
      name: detail.name || '',
      email: detail.email || '',
      phone: detail.phone || '',
      mt5_login: detail.mt5_login || '',
      mt5_server: detail.mt5_server || '',
    },
  };

  if (revoked) {
    // Back to the sign-up screen: they must request access again.
    return { allowed: false, ...base, is_owner: false, status: 'revoked', via: 'revoked' };
  }
  // An IB holds a network and a portal of their own: they are staff, not a
  // client, so the client approval gate never applies to them.
  if (scope.isIb) {
    return { allowed: true, ...base, is_owner: false, is_ib: true, leads_group: false, status: 'active', via: 'ib' };
  }
  if (approved) {
    // Approval is also the login: the account they applied with is linked to
    // their profile once, so the app opens on it and the top bar names it.
    await ensureMemberAccount(base44, user.id, requests).catch(() => null);
    return { allowed: true, ...base, is_owner: false, status: 'active', via: 'approved', details: detailsAnswer };
  }
  // An accepted join is access granted. This is the line the IB Portal's Accept
  // depends on: without it, an accepted client sat on "access requested" for
  // good, because accepting a join never approved their MT5 request.
  if (joined && !mtRevoked) {
    return { allowed: true, ...base, is_owner: false, status: 'active', via: 'accepted', details: detailsAnswer };
  }

  return {
    allowed: false,
    ...base,
    is_owner: false,
    status: pending || latest === 'pending' ? 'pending' : latest,
    via: 'unapproved',
    // The account the request was made for, so the confirmation can name it.
    // Only ever the applicant's own record, and never the password.
    account: latestRow?.mt5_login
      ? { login: latestRow.mt5_login, server: latestRow.mt5_server || '' }
      : null,
  };
}