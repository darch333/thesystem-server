// ── The one small cache the background jobs share ───────────────────────────
//
// A job's own summary lives in a single RuntimeCache row per key, overwritten
// in place — never a log row per run. Repair connections and the automatic
// reconnect job both read and write theirs through here, so there is one
// implementation of "one row per key", not two.

export const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);
export const str = (v: any) => (v === null || v === undefined ? '' : String(v));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function readCache(svc: any, key: string): Promise<{ row: any; value: any } | null> {
  const page = await svc.entities.RuntimeCache.filter({ key }, { limit: 1 }).catch(() => ({ items: [] }));
  const row = rowsOf(page)[0] || null;
  if (!row) return null;
  try {
    return { row, value: JSON.parse(str(row.payload) || '{}') };
  } catch {
    return { row, value: {} };
  }
}

// The one row per key, overwritten in place — never a second row.
export async function writeCache(svc: any, key: string, value: any): Promise<void> {
  const payload = JSON.stringify(value);
  const saved_at = new Date().toISOString();
  const found = await readCache(svc, key);
  if (found?.row?.id) {
    await svc.entities.RuntimeCache.update(found.row.id, { payload, saved_at }).catch(() => null);
  } else {
    await svc.entities.RuntimeCache.create({ key, payload, saved_at }).catch(() => null);
  }
}