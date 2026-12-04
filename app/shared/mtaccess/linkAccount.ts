import { deriveKey, encryptText } from './crypto.ts';
import { platformOf } from './platform.ts';

// Approval is also the login.
//
// A member applies for MT5 access by typing the account's server, login and
// password. When an admin approves it, that same account is linked to their
// profile here — one trading account row carrying the session that just
// opened — so they land straight in the account they applied with: it is named
// in the top bar and every swipe reads it, with no second entry of the details.
//
// Both the approval path and the member's own access check call this, so a
// member approved before this existed is linked the next time they open the
// app. Nothing here can undo an approval: every failure is the caller's to
// swallow.

const loginOf = (value: any) => String(value ?? '');

export async function linkMemberAccount(base44, request, { sessionId, password, proxyHost, proxyPort }: any = {}) {
  const userId = request?.user_id;
  if (!userId || !sessionId) return null;
  const store = base44.asServiceRole.entities.FxAccount;
  const page: any = await store
    .filter({ owner_user_id: userId }, { sort: '-created_date', limit: 50 })
    .catch(() => ({ items: [] }));
  const mine: any[] = page?.items ?? page ?? [];
  const existing = mine.find((a) => a && loginOf(a.mt5_login) === loginOf(request.mt5_login));

  // The request's own password is encrypted with this same key, so a caller
  // that could not supply the plaintext reuses the stored value as it is.
  const encKey = process.env.MT_ACCESS_ENC_KEY;
  const encrypted = password && encKey
    ? await encryptText(await deriveKey(encKey), password)
    : request.mt5_password;

  const fields = {
    mt5_server: request.mt5_server,
    mt5_login: request.mt5_login,
    mt5_password: encrypted,
    status: 'connected',
    fx_session_id: sessionId,
    session_error: null,
    session_synced_at: new Date().toISOString(),
    session_verified_at: new Date().toISOString(),
    probe_fails: 0,
    blocked_at: null,
    last_retry_at: null,
    // The proxy the session actually opened on: a pool route pins its own entry,
    // anything else keeps the workspace proxy. Every later re-open uses this pin.
    proxy_host: proxyHost || process.env.PROXY_HOST,
    proxy_port: Number(proxyPort || process.env.PROXY_PORT)
  };

  // The member's own choice of active account is never overridden — this only
  // claims the active slot when nothing else holds it.
  const nothingActive = mine.every((a) => !a || !a.active);

  if (existing) {
    const patch: any = { ...fields };
    if (nothingActive) patch.active = true;
    return await store.update(existing.id, patch);
  }
  // A NEWLY linked account carries the terminal its application was made for.
  // The platform is never written onto a row that already exists, so no account
  // linked before MT4 support existed can change terminal.
  const platform = platformOf(request);
  return await store.create({
    ...fields,
    platform,
    owner_user_id: userId,
    label: `${platform === 'mt4' ? 'MT4' : 'MT5'} ${loginOf(request.mt5_login).slice(-4)}`,
    active: nothingActive
  });
}

// Links the member's approved request when they hold no trading account for it
// yet. The requests passed in are the ones the caller has already read, so this
// costs one small read and writes nothing at all once the account is linked.
export async function ensureMemberAccount(base44, userId, requests) {
  if (!userId) return null;
  const wanted = (requests || []).find((r) => r && r.status === 'approved' && r.fx_session_id);
  if (!wanted) return null;
  const page: any = await base44.asServiceRole.entities.FxAccount
    .filter({ owner_user_id: userId }, { limit: 50 })
    .catch(() => ({ items: [] }));
  const mine: any[] = page?.items ?? page ?? [];
  if (mine.some((a) => a && loginOf(a.mt5_login) === loginOf(wanted.mt5_login))) return null;
  return await linkMemberAccount(base44, wanted, { sessionId: wanted.fx_session_id });
}