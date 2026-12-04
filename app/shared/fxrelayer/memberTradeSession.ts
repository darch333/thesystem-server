// Which warm FXRelayer session one member's own trade may run on.
//
// This is the only place the choice is made, shared by the order function and
// the settle function so the two halves of a swipe can never disagree about
// whose session the trade belongs to.
//
// Nothing is probed, opened or closed here: the session id is read straight
// off the member's active one-swipe account (or, for a member who never linked
// extra accounts, their approved MT access request). A dark session fails fast
// with a clear message instead of waiting on a re-open — the desk's session
// keeper restores it separately.
//
// Safety: an explicitly named account is only ever used when it is the
// member's own, and an explicitly provided session id is only accepted when it
// IS the stored session of that member's active account. Anything else falls
// through to the verified lookup rather than trading on a foreign id.

export type MemberSession = {
  sessionId: string | null;
  accountId: string | null;
  /** The stored record the id came from — only when withRecord is asked for.
   *  Server-side only: it is what the renewal path needs, and it is never
   *  returned to a browser. */
  record?: any;
  error?: string;
  status?: number;
};

export async function memberTradeSession(
  svc: any,
  user: any,
  opts: { provided?: string | null; accountId?: string | null; withRecord?: boolean } = {},
): Promise<MemberSession> {
  const accountId = opts.accountId ? String(opts.accountId) : null;
  if (accountId) {
    const acc = await svc.entities.FxAccount.get(accountId).catch(() => null);
    if (!acc || (acc.owner_user_id !== user?.id && acc.created_by_id !== user?.id)) {
      return { sessionId: null, accountId: null, error: 'That MT5 account is not on your profile', status: 403 };
    }
    const sid = acc.fx_session_id ? String(acc.fx_session_id) : null;
    if (!sid) {
      return {
        sessionId: null,
        accountId,
        error: 'No warm broker session on that account — the session keeper is restoring it, try again in a moment',
        status: 503,
      };
    }
    return { sessionId: sid, accountId, ...(opts.withRecord ? { record: acc } : {}) };
  }

  const provided = typeof opts.provided === 'string' && opts.provided ? String(opts.provided) : null;
  if (provided) {
    // Verified reuse: the browser-passed session is used only when it IS the
    // logged-in member's active account's stored session. A foreign or stale
    // id falls through to the verified lookup below instead of ever trading.
    const minePage = await svc.entities.FxAccount.filter(
      { owner_user_id: user?.id, active: true },
      { sort: '-created_date', limit: 1 },
    );
    const mine = (minePage?.items ?? minePage ?? [])[0] || null;
    if (mine && mine.fx_session_id && String(mine.fx_session_id) === provided) {
      return { sessionId: provided, accountId: mine.id, ...(opts.withRecord ? { record: mine } : {}) };
    }
    return { sessionId: null, accountId: null };
  }

  const accPage = await svc.entities.FxAccount.filter(
    { owner_user_id: user?.id, active: true },
    { sort: '-created_date', limit: 1 },
  );
  const active = (accPage?.items ?? accPage ?? [])[0] || null;
  if (active) {
    const sid = active.fx_session_id ? String(active.fx_session_id) : null;
    if (!sid) {
      return {
        sessionId: null,
        accountId: active.id,
        error: 'No warm broker session on the active account — the session keeper is restoring it, try again in a moment',
        status: 503,
      };
    }
    return { sessionId: sid, accountId: active.id, ...(opts.withRecord ? { record: active } : {}) };
  }

  // Members who never linked extra accounts trade on their approved MT access
  // request's stored session — read only, never re-opened.
  const page = await svc.entities.MTAccessRequest.filter(
    { user_id: user?.id, status: 'approved' },
    { sort: '-session_synced_at', limit: 5 },
  );
  const items = page?.items ?? page ?? [];
  const mine = items.find((r: any) => r.fx_session_id) || null;
  if (!mine) {
    return { sessionId: null, accountId: null, error: 'No warm broker session for your account', status: 503 };
  }
  return { sessionId: String(mine.fx_session_id), accountId: null, ...(opts.withRecord ? { record: mine } : {}) };
}