// ── A code that places a client somewhere other than its own group ──────────
//
// A code normally answers with the group that holds it, and that group's owner
// is who the joining client is attributed to. One case needs more: a person's
// own rebate code that must bring in THEIR clients while those clients sit in
// another group.
//
// That is a CodeRoute: one row per code, naming the group a client is actually
// placed in and the IB they belong to. Nothing else is touched — the group that
// still holds the code is never edited, no code is moved, no row is deleted.
//
// The route is checked BEFORE the plain group match. A route that is switched
// off, or whose group has gone or is switched off, falls back to the ordinary
// rule, so a code never stops working because of an old route.

import { codeKey, resolveGroupByCode, type CodeMatch } from './codes.ts';

// The key a route is found by: the same letters-and-digits key sign-up matches on.
export function keyOfRoute(row: any): string {
  return codeKey(row?.key || row?.code);
}

// Every route, read once per call. A failed read is no route at all: the plain
// code rule still runs, so a code can never stop working on a read error.
export async function readCodeRoutes(svc: any): Promise<any[]> {
  const page = await svc.entities.CodeRoute.list({ limit: 200 }).catch(() => ({ items: [] }));
  const rows = Array.isArray(page) ? page : page?.items || [];
  return rows.filter((r: any) => r?.id);
}

export function findRoute(routes: any[], input: any): any | null {
  const key = codeKey(input);
  if (!key) return null;
  return (routes || []).find((r: any) => r?.active !== false && keyOfRoute(r) === key) || null;
}

// The route's group as it stands now. Missing or switched off is no route.
export function routeGroup(route: any, groups: any[]): any | null {
  const id = String(route?.group_id || '');
  if (!id) return null;
  const group = (groups || []).find((g: any) => String(g?.id) === id) || null;
  if (!group || group.active === false) return null;
  return group;
}

export type RoutedCode = CodeMatch & { ib_user_id?: string | null; routed?: boolean };

// The one place a typed code becomes a group AND an owner. With no route this is
// exactly `resolveGroupByCode` and nothing about the answer changes.
export async function resolveCodeWithRoute(svc: any, groups: any[], input: any): Promise<RoutedCode> {
  const route = findRoute(await readCodeRoutes(svc), input);
  if (route) {
    const group = routeGroup(route, groups);
    if (group) {
      return { ok: true, group, ib_user_id: String(route.ib_user_id || '') || null, routed: true };
    }
  }
  const match = resolveGroupByCode(groups, input);
  return match.ok ? { ok: true, group: match.group, ib_user_id: null, routed: false } : match;
}