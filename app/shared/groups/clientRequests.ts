// ── A client joining a group that an IB owns ────────────────────────────────
//
// Sign-up is never blocked or delayed by this: the member is in the group
// first, and only then is the join recorded as a request for that group's IB.
// One row per member per group, so a repeated call adds nothing.
//
// The row carries the details an IB is allowed to see about their own client:
// name, email, the phone number from their MT5 application, and the live
// account number. Never a password, a token or a session.

import { OWNER_USER_ID } from "../access/owner.ts";

// `ibUserId` is who the client belongs to when the code that brought them names
// its own IB (a CodeRoute). Left out — every ordinary sign-up — the group's owner
// is the one, exactly as it always was.
export async function recordClientRequest(svc: any, user: any, group: any, code?: any, ibUserId?: any): Promise<void> {
  // A group with no owner still records the join: it belongs to the app's owner
  // and is listed as "no group owner", so nobody's request is silently dropped.
  if (!user?.id || !group?.id) return;
  const attributed = String(ibUserId || group.admin_user || '');

  const existing = await svc.entities.ClientRequest
    .filter({ user_id: user.id, group_id: group.id }, { limit: 1 })
    .catch(() => ({ items: [] }));
  if ((existing?.items ?? []).length) return;

  const reqPage = await svc.entities.MTAccessRequest
    .filter({ user_id: user.id }, { sort: "-created_date", limit: 5 })
    .catch(() => ({ items: [] }));
  const request = (reqPage?.items ?? []).find((r: any) => r?.phone || r?.mt5_login) || null;

  await svc.entities.ClientRequest.create({
    group_id: group.id,
    group_name: group.name || null,
    ib_user_id: attributed || OWNER_USER_ID,
    ownerless: !attributed,
    user_id: user.id,
    name: user.full_name || user.email || "Member",
    email: user.email || "",
    phone: request?.phone ? String(request.phone) : null,
    mt5_login: request?.mt5_login ? String(request.mt5_login) : null,
    mt5_server: request?.mt5_server ? String(request.mt5_server) : null,
    // The code that brought them, so the IB reads the exact code on the request
    // rather than a blank beside a name. When the caller has no code in hand,
    // the member's own sign-up code stands in — the code they joined with.
    access_code: code ? String(code) : (user?.signup_code ? String(user.signup_code) : null),
    status: "new",
    at: new Date().toISOString(),
  });
}

// ── The whole application on the request row ────────────────────────────────
//
// Called the moment the access request form is submitted, with every field the
// form carried. A row made when the client joined their group by code is filled
// in place, so the IB reads one row holding the complete application — name,
// email, phone, server, account and the code that brought them — instead of a
// join with blanks in it. The status is never changed here: deciding a request
// stays with whoever owns the group.
export async function fillClientRequest(
  svc: any,
  args: {
    userId: any;
    group: any;
    name?: any;
    email?: any;
    phone?: any;
    mt5Login?: any;
    mt5Server?: any;
    accessCode?: any;
    ibUserId?: any;
  },
): Promise<string | null> {
  const { userId, group, name, email, phone, mt5Login, mt5Server, accessCode, ibUserId } = args || ({} as any);
  if (!userId || !group?.id) return null;
  // Who this client belongs to: the IB the code named (a CodeRoute), else the
  // placed group's owner as always.
  const attributed = String(ibUserId || group.admin_user || '');

  const details = {
    user_id: String(userId),
    group_id: String(group.id),
    group_name: group.name || null,
    ib_user_id: attributed || OWNER_USER_ID,
    ownerless: !attributed,
    name: name ? String(name) : null,
    email: email ? String(email) : null,
    phone: phone ? String(phone) : null,
    mt5_login: mt5Login ? String(mt5Login) : null,
    mt5_server: mt5Server ? String(mt5Server) : null,
    access_code: accessCode ? String(accessCode) : null,
  };

  const existing = await svc.entities.ClientRequest
    .filter({ user_id: String(userId), group_id: String(group.id) }, { limit: 1 })
    .catch(() => ({ items: [] }));
  const row = (existing?.items ?? [])[0] || null;
  if (row?.id) {
    await svc.entities.ClientRequest.update(row.id, details).catch(() => null);
    return row.id;
  }
  const created = await svc.entities.ClientRequest
    .create({ ...details, status: "new", at: new Date().toISOString() })
    .catch(() => null);
  return created?.id || null;
}

// ── Filling in the application on a request that was recorded thin ──────────
//
// A request row made the moment a client joined by code carries only what was
// known then. Everything the access form asks for belongs on that row too, so an
// IB or an admin opening the portal reads the whole application instead of a join
// with blanks in it. A missing field is read from the client's own MT5 access
// request — the row the form itself wrote — and saved back onto the request once,
// so the next read already holds it. Nothing is guessed: a field the client never
// gave stays blank.
const DETAIL_FIELDS = ["name", "email", "phone", "mt5_login", "mt5_server", "access_code"] as const;

const thinField = (row: any, key: string) => {
  const v = String(row?.[key] ?? "").trim();
  if (!v) return true;
  if (key === "name" && v === "Member") return true;
  return false;
};

export async function backfillClientDetails(svc: any, rows: any[]): Promise<any[]> {
  const list = Array.isArray(rows) ? rows : [];
  const thin = list.filter((r: any) => r?.id && r?.user_id && DETAIL_FIELDS.some((k) => thinField(r, k)));
  if (!thin.length) return list;

  const ids = [...new Set(thin.map((r: any) => String(r.user_id)))];
  const page = await svc.entities.MTAccessRequest
    .filter({ user_id: { $in: ids } }, { sort: "-created_date", limit: 500 })
    .catch(() => ({ items: [] }));
  const apps: any[] = page?.items || [];
  if (!apps.length) return list;

  const byUser = new Map<string, any[]>();
  for (const a of apps) {
    if (!a?.user_id) continue;
    const key = String(a.user_id);
    byUser.set(key, [...(byUser.get(key) || []), a]);
  }

  for (const row of thin) {
    const candidates = byUser.get(String(row.user_id)) || [];
    // The application made for this very group first, then any one still standing.
    const app =
      candidates.find((a: any) => a.group_id && String(a.group_id) === String(row.group_id || "")) ||
      candidates.find((a: any) => a.status !== "rejected") ||
      candidates[0] ||
      null;
    if (!app) continue;
    const patch: Record<string, string> = {};
    for (const key of DETAIL_FIELDS) {
      const value = app?.[key];
      if (value && thinField(row, key)) patch[key] = String(value);
    }
    if (!Object.keys(patch).length) continue;
    await svc.entities.ClientRequest.update(row.id, patch).catch(() => null);
    Object.assign(row, patch);
  }
  return list;
}