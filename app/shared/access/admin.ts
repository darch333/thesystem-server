// ============================================================================
// THE ONE BACKEND ADMIN CHECK.
//
// "Admin" means the platform's admin role. The app owner holds that same role.
// Admin Control itself is narrower: it belongs to the owner and the main admins
// the owner names (shared/access/mainadmins.ts). Everyone else who still holds
// the admin role is refused here — they are bumped down to the IB role and use
// the IB portal instead.
//
// EVERY NEW BACKEND FUNCTION THAT TOUCHES ADMIN DATA MUST IMPORT FROM HERE.
// Do not write `user.role === 'admin'` or compare a user id or email in a new
// function: import isAdmin / requireAdmin below, so one edit can never leave a
// gate behind.
//
// This check answers only "may this account use Admin Control". What an admin
// may SEE and EDIT is resolved by resolveScope() in ./scope.ts.
// ============================================================================

import { isMainAdmin } from "./mainadmins.ts";

export const ADMIN_ROLE = "admin";

/** True for any account holding the app-admin role. */
export function isAdmin(user: any): boolean {
  return !!user && user.role === ADMIN_ROLE;
}

/**
 * The gate every admin-only backend function calls first.
 * Returns { ok: true, user } or { ok: false, response } — the response is the
 * one to return from the function as-is (401 signed out, 403 not a main admin).
 */
export async function requireAdmin(base44: any): Promise<
  { ok: true; user: any } | { ok: false; response: Response }
> {
  const user = await base44.auth.me().catch(() => null);
  if (!user) {
    return { ok: false, response: Response.json({ error: "Unauthorised" }, { status: 401 }) };
  }
  if (!isAdmin(user)) {
    return { ok: false, response: Response.json({ error: "Forbidden" }, { status: 403 }) };
  }
  const main = await isMainAdmin(base44.asServiceRole, user);
  if (!main) {
    return {
      ok: false,
      response: Response.json({ error: "Only main admins can use Admin Control." }, { status: 403 }),
    };
  }
  return { ok: true, user };
}