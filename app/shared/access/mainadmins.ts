// ── Main admins ─────────────────────────────────────────────────────────────
//
// Admin Control belongs to the owner and the few people the owner names as main
// admins. The owner is always one and needs no row; everyone else is granted by
// a row in MainAdmin, written only by the owner's own functions.
//
// Anyone else who still holds the admin role is bumped down to the IB role by
// the owner's demote action: they keep their own clients and open the IB portal,
// and Admin Control refuses them at the server.

import { isOwnerId } from "./owner.ts";

export async function mainAdminRows(svc: any): Promise<any[]> {
  const page = await svc.entities.MainAdmin
    .filter({}, { limit: 300 })
    .catch(() => ({ items: [] }));
  const rows = page?.items ?? page ?? [];
  return (Array.isArray(rows) ? rows : []).filter((r: any) => !!r?.user_id);
}

export function isMainAdminId(ids: string[], userId: string | null | undefined): boolean {
  if (!userId) return false;
  if (isOwnerId(userId)) return true;
  return ids.includes(String(userId));
}

export async function isMainAdmin(svc: any, user: any): Promise<boolean> {
  if (!user?.id) return false;
  if (isOwnerId(user.id)) return true;
  const page = await svc.entities.MainAdmin
    .filter({ user_id: String(user.id) }, { limit: 1 })
    .catch(() => ({ items: [] }));
  const rows = page?.items ?? page ?? [];
  return (Array.isArray(rows) ? rows : []).length > 0;
}