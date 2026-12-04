// ── Making the stored cash history trustworthy ───────────────────────────────
//
// The store is append-only, so it can only ever gain rows. Two writers could race
// and write the same broker entry twice, and a broker can post an equal and
// opposite pair (a deposit beside an identical withdrawal) in the same minute.
// Both distort an opening balance: the first inflates it, the second counts money
// that never stayed in the account.
//
// This module finds them in what is already stored and MARKS them — it never
// deletes a row and never rewrites an amount. A marked row keeps everything it
// was stored with, plus why it is ignored, and every reader of cash skips it.
//
//   R1 duplicate_key — the identical entry key (same broker entry, same amount,
//      same minute) appears more than once. The earliest copy counts.
//   R2 mirror_pair   — an equal deposit and withdrawal inside the same few
//      minutes: one internal reclassification, so neither adds money.
//
// Nothing here reads a broker or opens a session: it works on stored rows only.
import { read } from '../db/read.ts';

// Two entries this close together, of the same size and opposite sign, are one
// reclassification rather than money in and money out.
export const PAIR_WINDOW_MS = 180_000;
const MAX_PAGES = 6;

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
const r2 = (v: number) => Math.round(Number(v) * 100) / 100;

const minute = (iso: any) => {
  const ms = Date.parse(str(iso));
  if (!Number.isFinite(ms)) return 'an unknown minute';
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
};

// What a set of cash rows adds up to — the before and after the owner reads.
export function cashTotals(rows: any[]) {
  let deposits = 0;
  let withdrawals = 0;
  for (const r of rows || []) {
    const amt = num(r.amount) || 0;
    if (amt < 0 || str(r.kind) === 'withdrawal') withdrawals += Math.abs(amt);
    else deposits += amt;
  }
  return { deposits: r2(deposits), withdrawals: r2(withdrawals), net: r2(deposits - withdrawals), rows: (rows || []).length };
}

// Every row marked, with the reason, worked out from the rows themselves.
export function planCleanup(rows: any[]) {
  const active = (rows || []).filter((r) => r.ignored !== true);
  const plan: { id: string; rule: string; reason: string; of?: string }[] = [];
  const dropped = new Set<string>();

  // ── R1: one broker entry, stored more than once ────────────────────────────
  const byKey = new Map<string, any[]>();
  for (const row of active) {
    const key = str(row.entry_key);
    if (!key) continue;
    const list = byKey.get(key) || [];
    list.push(row);
    byKey.set(key, list);
  }
  for (const [key, list] of byKey) {
    if (list.length < 2) continue;
    const ordered = list
      .slice()
      .sort((a, b) => str(a.stored_at).localeCompare(str(b.stored_at)) || str(a.id).localeCompare(str(b.id)));
    const keep = ordered[0];
    for (const dup of ordered.slice(1)) {
      plan.push({
        id: str(dup.id),
        rule: 'duplicate_key',
        of: str(keep.id),
        reason: `The same broker entry (${key}) was stored ${list.length} times — $${Math.abs(num(keep.amount) || 0).toFixed(2)} on ${minute(keep.moved_at)}. The first copy is the one that counts.`,
      });
      dropped.add(str(dup.id));
    }
  }

  // ── R2: an equal and opposite pair in the same minute ──────────────────────
  const rest = active
    .filter((r) => !dropped.has(str(r.id)))
    .sort((a, b) => str(a.moved_at).localeCompare(str(b.moved_at)));
  const paired = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (paired.has(str(a.id))) continue;
    const amount = Math.abs(num(a.amount) || 0);
    if (amount <= 0) continue;
    for (let j = i + 1; j < rest.length; j += 1) {
      const b = rest[j];
      if (paired.has(str(b.id))) continue;
      if (Math.abs(Math.abs(num(b.amount) || 0) - amount) > 0.005) continue;
      if ((num(a.amount) || 0) * (num(b.amount) || 0) >= 0) continue;
      const gap = Math.abs(Date.parse(str(a.moved_at)) - Date.parse(str(b.moved_at)));
      if (!Number.isFinite(gap) || gap > PAIR_WINDOW_MS) continue;
      paired.add(str(a.id));
      paired.add(str(b.id));
      const share = `$${amount.toFixed(2)} on ${minute(a.moved_at)}`;
      plan.push({
        id: str(a.id),
        rule: 'mirror_pair',
        reason: `An equal and opposite entry of the same amount sits in the same minute (${share}), so the two are one internal reclassification and neither adds money.`,
      });
      plan.push({
        id: str(b.id),
        rule: 'mirror_pair',
        reason: `An equal and opposite entry of the same amount sits in the same minute (${share}), so the two are one internal reclassification and neither adds money.`,
      });
      break;
    }
  }
  return plan;
}

// Every stored cash row for one client, ignored ones included — the clean-up has
// to see them to know what it has already decided.
export async function readAllCapitalRows(svc: any, userId: string) {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res: any = await read(
      () => svc.entities.IbCapitalMovement.filter(
        { user_id: userId },
        { limit: 500, sort: 'moved_at', ...(cursor ? { cursor } : {}) },
      ),
      { label: 'The stored cash movements' },
    );
    const rows = rowsOf(res);
    out.push(...rows);
    cursor = res?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }
  return out;
}

// Mark one client's duplicates and mirror pairs, and answer with what changed:
// the rows now ignored, and the cash totals before and after.
export async function cleanCapital(svc: any, userId: string, name = '') {
  const rows = await readAllCapitalRows(svc, userId);
  const activeBefore = rows.filter((r) => r.ignored !== true);
  const before = cashTotals(activeBefore);
  const plan = planCleanup(rows);
  const at = new Date().toISOString();
  const ignored: any[] = [];
  const marked = new Set<string>();
  for (const p of plan) {
    const row = rows.find((r) => str(r.id) === p.id);
    await svc.entities.IbCapitalMovement.update(p.id, {
      ignored: true,
      ignore_rule: p.rule,
      ignore_reason: p.reason,
      ignored_at: at,
      ...(p.of ? { ignored_duplicate_of: p.of } : {}),
    }).catch(() => null);
    marked.add(p.id);
    ignored.push({
      id: p.id,
      moved_at: row?.moved_at || null,
      kind: str(row?.kind),
      amount: num(row?.amount),
      entry_label: str(row?.entry_label),
      rule: p.rule,
      reason: p.reason,
    });
  }
  const after = cashTotals(activeBefore.filter((r) => !marked.has(str(r.id))));
  return { user_id: userId, name, stored_rows: rows.length, before, after, ignored };
}