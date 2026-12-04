// Resolves which FXRelayer session a session-scoped call should use.
// Either an explicit session_id is passed (existing behaviour, used by admin
// and bridge flows) or the caller's own approved MTAccessRequest supplies the
// session — probing it first and re-opening it from the stored MT5
// credentials when it has expired, so members never hit a dead session.
import { ensureFxSession } from './ensureSession.ts';

export async function resolveFxSession(base44, body) {
  const explicit = body?.session_id;
  if (explicit && typeof explicit === 'string') {
    return { sessionId: explicit };
  }

  const user = await base44.auth.me().catch(() => null);
  if (!user) {
    return { error: 'session_id is required', status: 400 };
  }

  // An explicit account id — used when acting on a stored trade that belongs
  // to one specific linked account, regardless of what is active right now.
  const accountId = body?.account_id != null ? String(body.account_id) : null;
  if (accountId) {
    const acc = await base44.asServiceRole.entities.FxAccount.get(accountId).catch(() => null);
    if (!acc || (acc.owner_user_id !== user.id && acc.created_by_id !== user.id)) {
      return { error: 'That MT5 account is not on your profile', status: 403 };
    }
    const ensured = await ensureFxSession(base44, acc, base44.asServiceRole.entities.FxAccount);
    if (!ensured.ok) {
      return { error: ensured.error, status: 502 };
    }
    // The record travels with the session so a caller that meets a dead
    // session mid-read can force a re-ensure without resolving again.
    return { sessionId: ensured.sessionId, accountId, request: acc, entity: base44.asServiceRole.entities.FxAccount };
  }

  // The member's active one-swipe MT5 account — whichever the switcher has
  // marked active is where every swipe-to-copy trade executes, so a switch
  // takes effect on the very next call.
  const accPage = await base44.asServiceRole.entities.FxAccount.filter(
    { owner_user_id: user.id, active: true },
    { sort: '-created_date', limit: 1 }
  );
  const active = (accPage?.items ?? accPage ?? [])[0];
  if (active) {
    const ensured = await ensureFxSession(base44, active, base44.asServiceRole.entities.FxAccount);
    if (!ensured.ok) {
      return { error: ensured.error, status: 502 };
    }
    return { sessionId: ensured.sessionId, accountId: active.id, request: active, entity: base44.asServiceRole.entities.FxAccount };
  }

  // Fail closed: if the member has linked accounts at all, only the account
  // explicitly marked active may ever be traded on. The legacy MT access
  // session below is reserved for members who never linked extra accounts —
  // a switch must never leave a window where the original account is hit by
  // accident, so with accounts linked but none active the call refuses.
  const anyPage = await base44.asServiceRole.entities.FxAccount.filter(
    { owner_user_id: user.id },
    { limit: 1 }
  );
  if ((anyPage?.items ?? anyPage ?? []).length > 0) {
    return { error: 'No active MT5 account selected — pick one in Personal Settings', status: 409 };
  }

  // Legacy fallback: members who never linked extra accounts through
  // Personal Settings still trade on their approved MT access request.
  const page = await base44.asServiceRole.entities.MTAccessRequest.filter(
    { user_id: user.id, status: 'approved' },
    { sort: '-session_synced_at', limit: 5 }
  );
  const items = page?.items ?? page ?? [];
  const mine = items.find((r) => r.fx_session_id) || items[0];
  if (!mine) {
    return {
      error: 'No active FXRelayer session for your account — your MT5 access request may not be approved and synced yet',
      status: 404
    };
  }

  const ensured = await ensureFxSession(base44, mine);
  if (!ensured.ok) {
    return { error: ensured.error, status: 502 };
  }
  return { sessionId: ensured.sessionId, request: mine };
}