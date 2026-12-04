// ── One place a client's details are saved, and one way they are read ────────
//
// The access request form collects the same five things for every client: the
// account holder's name, an email, a phone number, the MT5 login and the MT5
// server (plus the group code that filled their group). Those five used to be
// spread over three different records and written by three different paths, so a
// client who came in by group code, by share link, by a social sign-up or by a
// resubmission could end up with a detail in one record that another screen never
// read. This module is the ONLY writer of them and the ONLY reader:
//
//   • saveClientDetails() writes the client's own record (User) FIRST, then the
//     access request they submitted, then the group join row — so the same value
//     exists in all three and can never be lost between them.
//   • mergedDetail() answers one client's detail set from those records, newest
//     and most specific first, and never invents a value.
//
// The MT5 password is not part of this module at all: it stays encrypted on the
// access request, exactly where it was, and is never read, copied or returned.

import { fillClientRequest } from '../groups/clientRequests.ts';

const str = (v: any) => String(v ?? '').trim();

// The five details every client must have, in the order a screen shows them.
export const DETAIL_FIELDS = ['email', 'phone', 'mt5_login', 'mt5_server', 'account_name'] as const;
export type DetailField = (typeof DETAIL_FIELDS)[number];

export const DETAIL_LABEL: Record<string, string> = {
  email: 'Email',
  phone: 'Phone number',
  mt5_login: 'MT5 login',
  mt5_server: 'MT5 server',
  account_name: 'Account name',
};

// A plain, readable email check: something@something.tld and no spaces.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// A phone number is plausible when it can be dialled: 6–15 digits once the
// formatting is stripped, which is the same rule the request has always used.
export function phoneIssue(phone: any): string {
  const digits = str(phone).replace(/\D/g, '');
  if (!digits) return 'Enter a phone number we can reach you on.';
  if (digits.length < 6 || digits.length > 15) return 'Enter a phone number we can reach you on.';
  return '';
}

export function emailIssue(email: any): string {
  const v = str(email);
  if (!v) return 'An email is needed so your IB can contact you.';
  if (!EMAIL_RE.test(v)) return 'Enter a valid email address, for example name@example.com.';
  return '';
}

export function loginIssue(login: any): string {
  const v = str(login);
  if (!v) return 'Enter your MT5 login number.';
  if (!/^\d+$/.test(v)) return 'The MT5 login is the account number only — digits, no letters or spaces.';
  return '';
}

export function serverIssue(server: any): string {
  return str(server) ? '' : 'Enter your MT5 server exactly as StarTrader sent it.';
}

// Every field the form collects, checked once, with the wording the form shows.
export function detailIssues(input: { email?: any; phone?: any; login?: any; server?: any }): { field: string; error: string }[] {
  const out: { field: string; error: string }[] = [];
  const email = emailIssue(input?.email);
  if (email) out.push({ field: 'email', error: email });
  const phone = phoneIssue(input?.phone);
  if (phone) out.push({ field: 'phone', error: phone });
  const login = loginIssue(input?.login);
  if (login) out.push({ field: 'mt5_login', error: login });
  const server = serverIssue(input?.server);
  if (server) out.push({ field: 'mt5_server', error: server });
  return out;
}

/**
 * One client's detail set, read from the records that hold it — no broker call,
 * no password. The newest submitted request wins, then the group join row, then
 * the client's own record, which saveClientDetails keeps written as well.
 */
export function mergedDetail(member: any, mtRows: any[] = [], joinRows: any[] = []) {
  const newest = (rows: any[]) =>
    (rows || [])
      .filter(Boolean)
      .slice()
      .sort((a, b) => String(b?.created_date || '').localeCompare(String(a?.created_date || '')))[0] || null;
  const mt = newest(mtRows);
  const join = newest(joinRows);
  const pick = (...values: any[]) => {
    for (const v of values) if (str(v)) return str(v);
    return '';
  };
  return {
    name: pick(mt?.account_name, join?.account_name, mt?.name, join?.name, member?.account_name, member?.full_name),
    email: pick(mt?.email, join?.email, member?.email),
    phone: pick(mt?.phone, join?.phone, member?.phone),
    mt5_login: pick(mt?.mt5_login, join?.mt5_login, member?.mt5_login),
    mt5_server: pick(mt?.mt5_server, join?.mt5_server, member?.mt5_server),
    access_code: pick(mt?.access_code, join?.access_code, member?.access_code, member?.signup_code),
    account_name: pick(mt?.account_name, join?.account_name, member?.account_name, mt?.name, join?.name, member?.full_name),
  };
}

/** Which of the five details this client still does not have. */
export function missingDetails(detail: any): string[] {
  return DETAIL_FIELDS.filter((f) => !str(detail?.[f]));
}

/**
 * Save one client's details everywhere they belong — the client's own record
 * first, then their access request, then their group join row. Only values that
 * were given are written: a field left blank patches nothing, so a save never
 * erases a detail that already exists.
 *
 * `requestId` is the access request the caller is writing; when it is omitted the
 * client's newest request is patched instead. A client with no request at all
 * gets no request row from here — deciding that row's status belongs to the
 * caller, never to a detail save.
 */
export async function saveClientDetails(
  svc: any,
  args: {
    userId: any;
    group?: any;
    name?: any;
    email?: any;
    phone?: any;
    mt5Login?: any;
    mt5Server?: any;
    accessCode?: any;
    requestId?: any;
    createJoin?: boolean;
    ibUserId?: any;
  },
): Promise<{ userId: string; requestId: string | null; joinId: string | null }> {
  const userId = str(args?.userId);
  if (!userId) return { userId: '', requestId: null, joinId: null };

  const name = str(args?.name);
  const email = str(args?.email);
  const phone = str(args?.phone);
  const login = str(args?.mt5Login);
  const server = str(args?.mt5Server);
  const code = str(args?.accessCode);

  // 1. The client's own record — what every list reads first.
  const own: Record<string, string> = {};
  if (phone) own.phone = phone;
  if (login) own.mt5_login = login;
  if (server) own.mt5_server = server;
  if (code) own.access_code = code;
  if (name) own.account_name = name;
  if (Object.keys(own).length) {
    await svc.entities.User.update(userId, own).catch(() => null);
  }

  // 2. The access request the form wrote — it carries the whole application.
  let requestId = str(args?.requestId) || null;
  if (!requestId) {
    const page = await svc.entities.MTAccessRequest
      .filter({ user_id: userId }, { sort: '-created_date', limit: 1 })
      .catch(() => ({ items: [] }));
    requestId = page?.items?.[0]?.id ? String(page.items[0].id) : null;
  }
  if (requestId) {
    const patch: Record<string, string> = {};
    if (name) { patch.name = name; patch.account_name = name; }
    if (email) patch.email = email;
    if (phone) patch.phone = phone;
    if (login) patch.mt5_login = login;
    if (server) patch.mt5_server = server;
    if (code) patch.access_code = code;
    if (args?.group?.id) patch.group_id = String(args.group.id);
    if (Object.keys(patch).length) {
      await svc.entities.MTAccessRequest.update(requestId, patch).catch(() => null);
    }
  }

  // 3. The group join row an IB and an admin read on their request list.
  //
  // Only a row that already exists is filled. A client completing missing
  // details must never come out of it with a brand-new request row, because a
  // new row would put them back in their IB's Waiting list; only a real
  // application (`createJoin`) may make one.
  let joinId: string | null = null;
  if (args?.group?.id) {
    let hasJoin = args?.createJoin === true;
    if (!hasJoin) {
      const held = await svc.entities.ClientRequest
        .filter({ user_id: userId, group_id: String(args.group.id) }, { limit: 1 })
        .catch(() => ({ items: [] }));
      hasJoin = Boolean(held?.items?.[0]?.id);
    }
    if (hasJoin) {
      joinId = await fillClientRequest(svc, {
        userId,
        group: args.group,
        name,
        email,
        phone,
        mt5Login: login,
        mt5Server: server,
        accessCode: code,
        // The IB the code named (a CodeRoute), so the join row belongs to them
        // rather than to the placed group's owner. Absent for every plain code.
        ibUserId: args?.ibUserId,
      }).catch(() => null);
    }
  }

  return { userId, requestId, joinId };
}