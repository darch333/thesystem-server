// ── Auto execution: the dedicated account's details ─────────────────────────
//
// The owner types one ordinary MT5 account into the panel — login, password,
// server — and they are encrypted HERE, on the server, with a key derived from
// the MT_ACCESS_ENC_KEY secret the app already holds. No new secret is needed.
//
// The encrypted row lives in AutoExecAccount, an entity whose access rules
// refuse every signed-in user, the owner included, so only backend code can
// read it. The values are decrypted in exactly two places: opening this
// account's own session, and reading its balance when the owner presses
// "Check connection".
//
// Nothing in this file ever puts a login, password or server into a response,
// a saved field, a log line or an error message: the only things that leave
// are booleans, a count, a timestamp and a saver's name.

import { isAutocopierOwner, OWNER_USER_ID, SECRET_NAMES } from './config.ts';
import { isMainAdmin } from '../access/mainadmins.ts';
import { deriveKey, encryptText, decryptText } from '../mtaccess/crypto.ts';
import { writeAudit } from '../audit/log.ts';
import { createFxSession } from '../fxrelayer/session.ts';
import { fxSessionFetch } from '../fxrelayer/fxFetch.ts';

export const ACCOUNT_KEY = 'autoexec_account';

export interface AccountMeta {
  saved: boolean;
  saved_at: string | null;
  saved_by: string | null;
}

export interface Credentials {
  ok: boolean;
  source: 'form' | 'secrets' | 'none';
  login: string;
  password: string;
  server: string;
  missing: string[];
}

// The gate every auto-execution action passes through before its body is even
// read. The owner always passes, and so does every main admin — the same people
// who hold Admin Control. Anyone else is refused before a body is read.
export async function controlDenied(svc: any, user: any): Promise<boolean> {
  if (isAutocopierOwner(user)) return false;
  if (String(user?.role || '') !== 'admin') return true;
  return !(await isMainAdmin(svc, user));
}

// ── Validation: no broker is contacted ──────────────────────────────────────

export function validateAccount(input: any): {
  ok: boolean;
  values: { login: string; password: string; server: string };
  errors: { login?: string; password?: string; server?: string };
} {
  const login = String(input?.login ?? '').trim();
  const password = String(input?.password ?? '');
  const server = String(input?.server ?? '').trim();
  const errors: { login?: string; password?: string; server?: string } = {};
  if (!login) errors.login = 'Enter the MT5 account number.';
  else if (!/^\d+$/.test(login)) errors.login = 'The account number must be digits only.';
  if (!password) errors.password = 'Enter the MT5 password.';
  if (!server) errors.server = 'Enter the MT5 server name.';
  return { ok: Object.keys(errors).length === 0, values: { login, password, server }, errors };
}

// ── The encrypted row ───────────────────────────────────────────────────────

async function encryptionKey(): Promise<CryptoKey | null> {
  const secret = process.env.MT_ACCESS_ENC_KEY;
  if (!secret) return null;
  return deriveKey(secret);
}

async function readRow(svc: any): Promise<any | null> {
  try {
    const page = await svc.entities.AutoExecAccount.filter({ key: ACCOUNT_KEY }, { limit: 1 });
    return (page?.items ?? page ?? [])[0] || null;
  } catch {
    return null;
  }
}

// What the panel may see: whether details are saved, and when and by whom.
// Never a value, and never anything that would let one be guessed.
export async function savedMeta(svc: any): Promise<AccountMeta> {
  const row = await readRow(svc);
  return {
    saved: Boolean(row?.login_enc && row?.password_enc && row?.server_enc),
    saved_at: row?.saved_at || null,
    saved_by: row?.saved_by || null,
  };
}

// The values themselves. Backend only: callers use them to open the session
// and for nothing else, and must never pass them on.
export async function readSavedAccount(svc: any): Promise<Credentials> {
  const none: Credentials = { ok: false, source: 'none', login: '', password: '', server: '', missing: [] };
  const row = await readRow(svc);
  if (!row?.login_enc || !row?.password_enc || !row?.server_enc) return none;
  const key = await encryptionKey();
  if (!key) return none;
  try {
    return {
      ok: true,
      source: 'form',
      login: await decryptText(key, String(row.login_enc)),
      password: await decryptText(key, String(row.password_enc)),
      server: await decryptText(key, String(row.server_enc)),
      missing: [],
    };
  } catch {
    // A key change or a damaged row: treated as missing, never logged as values.
    return none;
  }
}

// What the run and the session actually use: the details saved in the panel
// first, and the older server-side secrets only as a fallback when nothing has
// been saved here yet.
export async function resolveCredentials(svc: any): Promise<Credentials> {
  const saved = await readSavedAccount(svc);
  if (saved.ok) return saved;
  const login = String(process.env[SECRET_NAMES.login] || '').trim();
  const password = String(process.env[SECRET_NAMES.password] || '');
  const server = String(process.env[SECRET_NAMES.server] || '').trim();
  const missing: string[] = [];
  if (!login) missing.push(SECRET_NAMES.login);
  if (!password) missing.push(SECRET_NAMES.password);
  if (!server) missing.push(SECRET_NAMES.server);
  if (missing.length) return { ok: false, source: 'none', login: '', password: '', server: '', missing };
  return { ok: true, source: 'secrets', login, password, server, missing: [] };
}

// ── Saving, replacing, removing ─────────────────────────────────────────────
//
// Every one of these forces the switch OFF and drops the stored session, so a
// changed account can never inherit the previous account's connection. The
// caller has already refused them while the switch is LIVE or DRY RUN.

async function forceOff(svc: any, setting: any, who: string, result: string) {
  if (!setting?.id) return;
  await svc.entities.AutoExecSetting
    .update(setting.id, {
      state: 'off',
      session_id: null,
      session_opened_at: null,
      session_verified_at: null,
      session_error: null,
      lock_at: null,
      lock_token: null,
      last_result: result,
      updated_by: who,
      updated_at: new Date().toISOString(),
    })
    .catch(() => {});
}

const whoOf = (user: any) => String(user?.email || user?.full_name || user?.id || 'owner');

export async function saveAccountDetails(
  svc: any,
  user: any,
  setting: any,
  values: { login: string; password: string; server: string },
): Promise<{ ok: boolean; error?: string }> {
  const key = await encryptionKey();
  if (!key) {
    return { ok: false, error: 'The server encryption key is missing, so nothing was saved.' };
  }
  const payload = {
    key: ACCOUNT_KEY,
    owner_user_id: OWNER_USER_ID,
    login_enc: await encryptText(key, values.login),
    password_enc: await encryptText(key, values.password),
    server_enc: await encryptText(key, values.server),
    saved_at: new Date().toISOString(),
    saved_by: whoOf(user),
  };
  try {
    const row = await readRow(svc);
    if (row?.id) {
      await svc.entities.AutoExecAccount.update(row.id, {
        ...payload,
        saved_count: Number(row.saved_count || 1) + 1,
      });
    } else {
      await svc.entities.AutoExecAccount.create({ ...payload, saved_count: 1 });
    }
  } catch {
    return { ok: false, error: 'The details could not be saved. Nothing was changed.' };
  }
  await forceOff(svc, setting, whoOf(user), 'Account details saved — the switch was set to off.');
  await writeAudit(svc, {
    actor: user,
    action: 'autoexec_account_save',
    targetType: 'setting',
    targetId: setting?.id || null,
    targetLabel: 'Auto execution account',
    detail: `Dedicated account details saved by ${whoOf(user)}. No value is recorded.`,
  });
  return { ok: true };
}

export async function removeAccountDetails(
  svc: any,
  user: any,
  setting: any,
): Promise<{ ok: boolean; error?: string }> {
  const row = await readRow(svc);
  if (!row?.id) return { ok: true };
  try {
    await svc.entities.AutoExecAccount.delete(row.id);
  } catch {
    return { ok: false, error: 'The details could not be removed. Nothing was changed.' };
  }
  await forceOff(svc, setting, whoOf(user), 'Account details removed — the switch was set to off.');
  await writeAudit(svc, {
    actor: user,
    action: 'autoexec_account_remove',
    targetType: 'setting',
    targetId: setting?.id || null,
    targetLabel: 'Auto execution account',
    detail: `Dedicated account details removed by ${whoOf(user)}.`,
  });
  return { ok: true };
}

// ── Check connection — owner-initiated, read-only, one account ───────────────
//
// Opens this account's own session with its own details, reads the balance and
// stops there. No order, no stop change, no other account's session, and the
// switch is never touched. The login and password never leave the server.
export async function checkDedicatedAccount(base44: any, svc: any) {
  const creds = await resolveCredentials(svc);
  if (!creds.ok) {
    return { ok: true, connected: false, error: 'No account details are saved yet.' };
  }
  let sessionId = '';
  try {
    sessionId = await createFxSession(
      creds.server,
      creds.login,
      creds.password,
      null,
      null,
      base44,
      { adoptGapMs: 8000 },
    );
  } catch (error: any) {
    const status = Number(error?.status) || 0;
    return {
      ok: true,
      connected: false,
      error: status
        ? `Not connected — the broker refused the login (${status}).`
        : 'Not connected — the broker could not be reached.',
    };
  }
  try {
    const payload = await fxSessionFetch(sessionId, 'account', {
      retries: 1,
      deadlineMs: Date.now() + 15000,
    });
    const acct = payload?.data || payload;
    const balance = Number(acct?.balance);
    if (!Number.isFinite(balance)) {
      return { ok: true, connected: true, error: 'Connected, but the account returned no balance.' };
    }
    return {
      ok: true,
      connected: true,
      balance,
      equity: Number.isFinite(Number(acct?.equity)) ? Number(acct.equity) : null,
      currency: acct?.currency ? String(acct.currency) : null,
      error: null,
    };
  } catch {
    return { ok: true, connected: false, error: 'Not connected — the balance could not be read.' };
  }
}