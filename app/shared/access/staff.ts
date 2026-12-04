// ── Who is an admin, decided for the PERSON and not for one record ──────────
//
// The gate used to ask a single question about a single record — `role ===
// 'admin'` — and that is exactly how an admin ended up looking at a client
// form: the same person held a second account (a member record with no admin
// role), and that record was treated as an ordinary unapproved client.
//
// So staff identity is resolved here, once, and every path that decides "does
// this person get a client form" or "may a mark be written on this record" asks
// this instead of reading the role itself.
//
// A person is an admin when ANY of these holds:
//   • their account holds the admin role;
//   • their email is one of the app's four admin emails;
//   • they are in the main admin list;
//   • they are the same person as any account above — the same email (case and
//     spacing ignored) or the same full name.
//
// It never writes anything, never changes a role, a group or an approval: it
// only answers a question.

import { isAdmin } from "./admin.ts";
import { allUsers } from "./ibnetwork.ts";

export const ADMIN_EMAILS = [
  "evandarcy2104@gmail.com",
  "musty200222@gmail.com",
  "rellzdinero8@gmail.com",
  "bobbygazal21@gmail.com",
];

const norm = (v: any) => String(v ?? "").trim().toLowerCase();
const normEmail = (v: any) => norm(v).replace(/\s/g, "");

export type AdminIdentity = {
  /** True when this person is an admin by any of the tests above. */
  isAdminPerson: boolean;
  /** The tests that answered yes, in words — for the proof, never for a screen. */
  reasons: string[];
  /** The admin accounts this record was found to be the same person as. */
  linked_to: string[];
};

const NO: AdminIdentity = { isAdminPerson: false, reasons: [], linked_to: [] };

/**
 * Resolve one person's admin identity. `users` may be passed in when the caller
 * already holds the member list, so no extra read is made.
 */
export async function adminIdentity(
  svc: any,
  user: any,
  opts: { users?: any[] } = {},
): Promise<AdminIdentity> {
  if (!user?.id) return NO;

  const reasons: string[] = [];
  const linked = new Set<string>();

  // The record itself.
  if (isAdmin(user)) reasons.push("admin role");
  if (ADMIN_EMAILS.includes(normEmail(user.email))) reasons.push("admin email");

  // The main admin list: a row is a grant in its own right.
  const mainRows = await svc.entities.MainAdmin
    .filter({}, { limit: 100 })
    .then((p: any) => p?.items || (Array.isArray(p) ? p : []))
    .catch(() => []);
  const mainIds = new Set(mainRows.map((r: any) => String(r.user_id || "")));
  const mainEmails = new Set(mainRows.map((r: any) => normEmail(r.email)).filter(Boolean));
  if (mainIds.has(String(user.id)) || (normEmail(user.email) && mainEmails.has(normEmail(user.email)))) {
    reasons.push("main admin list");
  }

  if (reasons.length) return { isAdminPerson: true, reasons, linked_to: [...linked] };

  // The same person, under another record: one list read answers it, and only
  // when the record itself was not already an admin.
  const users = Array.isArray(opts.users) ? opts.users : await allUsers(svc).catch(() => []);
  const anchors = (users || []).filter(
    (u: any) =>
      isAdmin(u) ||
      ADMIN_EMAILS.includes(normEmail(u.email)) ||
      mainIds.has(String(u.id)) ||
      (normEmail(u.email) && mainEmails.has(normEmail(u.email))),
  );

  const myEmail = normEmail(user.email);
  const myName = norm(user.full_name);
  for (const a of anchors) {
    if (String(a.id) === String(user.id)) continue;
    const sameEmail = myEmail && normEmail(a.email) === myEmail;
    const sameName = myName && myName.length > 2 && norm(a.full_name) === myName;
    if (sameEmail || sameName) {
      linked.add(String(a.email || a.full_name || a.id));
      reasons.push(`${sameEmail ? "same email as" : "same name as"} ${a.email || a.full_name}`);
    }
  }

  if (reasons.length) return { isAdminPerson: true, reasons, linked_to: [...linked] };
  return NO;
}

/** True for an admin person — the one question the gate and the marks ask. */
export async function isAdminPerson(svc: any, user: any, opts: { users?: any[] } = {}): Promise<boolean> {
  const answer = await adminIdentity(svc, user, opts);
  return answer.isAdminPerson;
}