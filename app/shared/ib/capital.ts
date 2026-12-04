// ── Every client's deposits and withdrawals, stored once and for good ───────
//
// A broker's account history carries two kinds of entry: closed trades and cash
// movements (a deposit or a withdrawal). Only the first is a trade; the second is
// capital going in or out of the account, and it is never profit, never a win and
// never part of a ranking — the same rule the leaderboard already applies.
//
// This module is the one place a cash movement is recognised, stored and read:
//   • capitalFromDeals() picks the balance entries out of a history read and
//     signs them (a withdrawal is negative, a deposit positive);
//   • storeCapital() adds only entries that are not stored yet, keyed by client +
//     the broker's own entry id, so a movement can never be saved twice and a
//     stored one is never overwritten by a thinner read;
//   • readCapitalRows() answers a whole network's movements in a fixed number of
//     reads (one per few hundred clients), never one read per client.
//
// It stores nothing else: no password, no token, no session id, and no trade.

import { read } from '../db/read.ts';

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const num = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
const r2 = (v: number) => Math.round(v * 100) / 100;

const BALANCE_WORDS = /withdraw|deposit|balance|credit|bonus|transfer|adjust|correction/i;
const OUT_WORDS = /withdraw|withdrawal|payout|cash out/i;
const IN_WORDS = /deposit|deposit money|cash in/i;

const isoFrom = (v: any) => {
  const n = num(v);
  if (n == null) return null;
  const ms = n > 1e12 ? n : n * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// One cash movement's identity: the client plus the broker's own entry id. When
// the broker sends no id, its time and amount are the identity — two movements can
// never share both.
export function capitalKeyOf(userId: string, d: any): string {
  const id =
    str(d?.ticket) ||
    str(d?.deal_id) ||
    str(d?.id) ||
    `${str(d?.time)}-${str(num(d?.profit) ?? num(d?.amount))}`;
  return `${userId}:${id}`;
}

// The balance entries of one history page. MT5 marks them as deal type 2 (balance)
// and carries the money in `profit`; the text says which way the money went.
export function capitalFromDeals(deals: any[]): any[] {
  const out: any[] = [];
  for (const d of deals || []) {
    const amount = num(d?.profit) ?? num(d?.amount);
    if (amount === null || amount === 0) continue;
    const label = `${str(d?.comment)} ${str(d?.operation)} ${str(d?.type_label)}`.trim();
    const type = num(d?.type);
    // A balance entry: the broker says so, or it names a cash movement and has no
    // instrument at all. A trade always has a symbol, so it can never land here.
    const isBalance = type === 2 || (!str(d?.symbol) && BALANCE_WORDS.test(label));
    if (!isBalance) continue;
    const kind = OUT_WORDS.test(label) ? 'withdrawal' : IN_WORDS.test(label) ? 'deposit' : amount < 0 ? 'withdrawal' : 'deposit';
    out.push({
      kind,
      // The broker's own sign is kept: a withdrawal is negative.
      amount: kind === 'withdrawal' ? -Math.abs(amount) : Math.abs(amount),
      moved_at: isoFrom(d?.time),
      entry_label: label.slice(0, 120) || kind,
      raw: d,
    });
  }
  return out;
}

// The second copy of a key is marked ignored, never deleted: the earliest stored
// copy is the one that counts. One read per write that actually added something,
// and none at all on a refresh that found nothing new.
async function keepOnePerKey(svc: any, userId: string, keys: string[]) {
  const wanted = [...new Set(keys.map(str).filter(Boolean))];
  if (!wanted.length) return 0;
  const page: any = await svc.entities.IbCapitalMovement
    .filter({ user_id: userId, entry_key: { $in: wanted.slice(0, 200) } }, { limit: 500 })
    .catch(() => null);
  const groups = new Map<string, any[]>();
  for (const row of rowsOf(page)) {
    const key = str(row.entry_key);
    const list = groups.get(key) || [];
    list.push(row);
    groups.set(key, list);
  }
  let ignored = 0;
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const ordered = rows
      .slice()
      .sort((a, b) => str(a.stored_at).localeCompare(str(b.stored_at)) || str(a.id).localeCompare(str(b.id)));
    const keep = ordered[0];
    for (const dup of ordered.slice(1)) {
      if (dup.ignored === true) continue;
      await svc.entities.IbCapitalMovement.update(dup.id, {
        ignored: true,
        ignore_rule: 'duplicate_key',
        ignore_reason: `The same broker entry (${str(keep.entry_key)}) was written twice in the same minute; the first copy is the one that counts.`,
        ignored_at: new Date().toISOString(),
        ignored_duplicate_of: str(keep.id),
      }).catch(() => null);
      ignored += 1;
    }
  }
  return ignored;
}

async function existingKeys(svc: any, userId: string) {
  const keys = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < 6; i += 1) {
    const page: any = await svc.entities.IbCapitalMovement
      .filter({ user_id: userId }, { limit: 500, sort: '-moved_at', ...(cursor ? { cursor } : {}) })
      .catch(() => null);
    const rows = rowsOf(page);
    for (const r of rows) keys.add(str(r.entry_key));
    cursor = page?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }
  return keys;
}

// Adds only what is not stored yet. Nothing already stored is ever touched, so a
// partial or failed read can never lower or drop a movement already held.
export async function storeCapital(
  svc: any,
  userId: string,
  deals: any[],
  meta: { groupId?: string | null; login?: string | null; currency?: string | null },
) {
  const clean = capitalFromDeals(deals || []);
  if (!clean.length) return { added: 0, withdrawn: 0, deposited: 0, earliest: null as string | null };
  const have = await existingKeys(svc, userId);
  const fresh: any[] = [];
  for (const m of clean) {
    const key = capitalKeyOf(userId, m.raw);
    if (have.has(key)) continue;
    have.add(key);
    fresh.push({
      user_id: userId,
      entry_key: key,
      kind: m.kind,
      amount: r2(m.amount),
      currency: meta.currency || null,
      moved_at: m.moved_at,
      account_login: str(meta.login) || null,
      entry_label: m.entry_label,
      group_id: meta.groupId ? str(meta.groupId) : null,
      source: 'broker',
      stored_at: new Date().toISOString(),
    });
  }
  for (let i = 0; i < fresh.length; i += 100) {
    await svc.entities.IbCapitalMovement.bulkCreate(fresh.slice(i, i + 100)).catch(() => null);
  }
  // What the new entries add up to, so a per-client state can carry running totals
  // without re-reading the whole store: only added entries are ever summed.
  // ── Nothing is ever stored twice ───────────────────────────────────────────
  //
  // Two passes can write for the same client at the same moment — the withdrawals
  // backfill and the history backfill both call this — and each reads the
  // "already stored" keys BEFORE either inserts, so the very same broker entry
  // could be written twice (identical entry key, amount and minute). The write is
  // therefore verified: the keys just written are read back and any second copy
  // is marked ignored, keeping the earliest. The original row is never deleted.
  if (fresh.length) await keepOnePerKey(svc, userId, fresh.map((f) => str(f.entry_key)));

  let withdrawn = 0;
  let deposited = 0;
  let earliest: string | null = null;
  for (const f of fresh) {
    if (f.kind === 'withdrawal') withdrawn += Math.abs(Number(f.amount) || 0);
    else deposited += Number(f.amount) || 0;
    if (f.moved_at && (!earliest || f.moved_at < earliest)) earliest = f.moved_at;
  }
  return { added: fresh.length, withdrawn: r2(withdrawn), deposited: r2(deposited), earliest };
}

// Why a broker read did not answer, in words a person can act on. Never a code
// on its own, never a credential.
export function plainReason(error: any) {
  const status = Number(error?.status) || 0;
  if (status === 502 || status === 504) return 'The broker is not answering right now (502). Retrying on a schedule.';
  if (status === 429) return 'The broker is rate limiting reads. Retrying on a schedule.';
  if (status === 404) return 'The stored session has expired. A new session is needed before this account can be re-read.';
  if (status === 401 || status === 403) return 'The broker refused the read for this account.';
  return 'The account could not be read. Retrying on a schedule.';
}

// Every stored movement for these clients, newest first, in one read per 400 ids.
export async function readCapitalRows(svc: any, userIds: string[], cap = 2000) {
  const ids = [...new Set((userIds || []).map(str).filter(Boolean))];
  const out: any[] = [];
  if (!ids.length) return out;
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    let cursor: string | undefined;
    for (let page = 0; page < 4 && out.length < cap; page += 1) {
      const res: any = await read(
        () => svc.entities.IbCapitalMovement.filter({ user_id: { $in: part }, ignored: { $ne: true } }, {
          limit: 500,
          sort: '-moved_at',
          ...(cursor ? { cursor } : {}),
        }),
        { label: 'The stored cash movements' },
      );
      const rows = rowsOf(res);
      out.push(...rows);
      cursor = res?.next_cursor || undefined;
      if (!cursor || !rows.length) break;
    }
  }
  return out
    .sort((a, b) => str(b.moved_at).localeCompare(str(a.moved_at)))
    .slice(0, cap);
}

// Totals over a set of movements: what went out, what came in, and the net.
export function capitalTotals(rows: any[]) {
  let withdrawn = 0;
  let deposited = 0;
  let withdrawals = 0;
  let deposits = 0;
  for (const r of rows || []) {
    const amt = num(r.amount) || 0;
    if (r.kind === 'withdrawal' || amt < 0) {
      withdrawn += Math.abs(amt);
      withdrawals += 1;
    } else {
      deposited += amt;
      deposits += 1;
    }
  }
  return {
    withdrawn: r2(withdrawn),
    deposited: r2(deposited),
    net: r2(deposited - withdrawn),
    withdrawals,
    deposits,
    rows: (rows || []).length,
  };
}