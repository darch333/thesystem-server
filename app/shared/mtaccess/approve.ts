import { deriveKey, decryptText } from './crypto.ts';
import { linkMemberAccount } from './linkAccount.ts';
import { openSessionForConnect, connectFailureDetail } from '../fxrelayer/connectSession.ts';
import { alertConnectFailure } from './connectAlert.ts';
import { healStoredCredentials } from './heal.ts';
import { credentialsIssue, connectRefusal } from '../fxrelayer/clean.ts';
import { grantClientAccess } from '../access/grant.ts';
import { platformOf } from './platform.ts';
import { hasLinkedAccount } from '../ib/readSession.ts';

// Approves an MT5 access request and, in the same stroke, opens the member's
// FXRelayer session from the stored (encrypted) MT5 credentials. Approval is
// never rolled back when the session fails: the request stays approved and is
// flagged with session_error so the reviewer can see and retry it.
export async function approveAndSync(base44, request, opts: { quiet?: boolean } = {}) {
  const id = request.id;
  const alreadyApproved = request.status === 'approved';
  if (!alreadyApproved) {
    await base44.asServiceRole.entities.MTAccessRequest.update(id, {
      status: 'approved',
      reviewed_at: new Date().toISOString()
    });
  }

  // Approval is what restores a member's platform access — including someone
  // who had it revoked and has now been approved again. It goes through the same
  // shared accept action every other path uses, which settles the member's
  // access status, the join that brought them in, its group, and the portal's
  // read cache together.
  if (request.user_id) {
    await grantClientAccess(base44.asServiceRole, {
      userId: request.user_id,
      groupId: request.group_id || null,
      restore: true
    }).catch(() => null);
  }

  // Already has a working session — the trading account is still linked from
  // the request's own stored details, so the member sits in it either way.
  if (request.fx_session_id) {
    await linkMemberAccount(base44, request, { sessionId: request.fx_session_id }).catch(() => null);
    return { ok: true, session_id: request.fx_session_id };
  }

  const encKey = process.env.MT_ACCESS_ENC_KEY;
  if (!encKey) {
    const message = 'MT_ACCESS_ENC_KEY is not configured';
    await base44.asServiceRole.entities.MTAccessRequest.update(id, { session_error: message });
    return { ok: false, approved: true, error: message };
  }

  try {
    const key = await deriveKey(encKey);
    const password = await decryptText(key, request.mt5_password);
    // The shared cleaning rule, applied to what was stored: a record saved
    // before it existed tidies itself here — only the changed fields are
    // written back, and the password is never shown or logged.
    const clean = await healStoredCredentials({
      store: base44.asServiceRole.entities.MTAccessRequest,
      record: request,
      password,
      key
    });
    // A detail that still reads wrong is reported before the broker is called,
    // so an approval never fires an open that cannot succeed.
    const issue = credentialsIssue(clean);
    if (issue) {
      await base44.asServiceRole.entities.MTAccessRequest.update(id, {
        session_error: `Stored MT5 details need correcting: ${issue.field} — ${issue.error}`
      }).catch(() => null);
      return { ok: false, approved: true, error: issue.error };
    }
    // The sign-up path connects through the same open the main session code
    // runs, with the connect retries around it: a 502 is treated as unknown,
    // a live session for the login is adopted, and the open is retried a few
    // times before anything is reported as failed. The proxy is the workspace
    // one, assigned automatically exactly like every other account.
    const { sessionId } = await openSessionForConnect({
      server: clean.server,
      login: clean.login,
      password: clean.password,
      base44,
      // The terminal this application was made for. An MT5 request (every
      // request that existed before the field did) opens exactly as before.
      platform: platformOf(request)
    });
    // One id per login: when this login already has a linked account, the id
    // lives on that account and is never written onto the access request too.
    const linked = await hasLinkedAccount(base44.asServiceRole, request.user_id, clean.login);
    await base44.asServiceRole.entities.MTAccessRequest.update(id, {
      ...(linked ? {} : { fx_session_id: sessionId }),
      session_error: null,
      session_synced_at: new Date().toISOString(),
      session_verified_at: new Date().toISOString(),
      probe_fails: 0,
      blocked_at: null,
      last_retry_at: null
    });
    // Approval is also the login: the account they applied with is linked now,
    // so it is live in the app the moment they come back.
    await linkMemberAccount(base44, request, { sessionId, password: clean.password }).catch(() => null);
    return { ok: true, session_id: sessionId };
  } catch (error) {
    // Approval stands. Admin Control logs the step, the tries and the broker's
    // status; the owner is alerted privately; the member is only ever shown a
    // friendly line with a Retry button — never this detail.
    const detail = connectFailureDetail(error);
    await base44.asServiceRole.entities.MTAccessRequest.update(id, { session_error: detail });
    const member = request.user_id
      ? await base44.asServiceRole.entities.User.get(request.user_id).catch(() => null)
      : null;
    if (!opts.quiet) await alertConnectFailure(base44.asServiceRole, {
      name: request.name || member?.full_name,
      email: member?.email,
      login: request.mt5_login,
      step: (error as any)?.step,
      detail
    }).catch(() => null);
    return {
      ok: false,
      approved: true,
      // The relay's own status, so a caller can tell a throttled or gateway
      // answer (stop, do not retry) from a refused login.
      status: Number((error as any)?.status) || 0,
      error: `${connectRefusal({ server: request.mt5_server, login: request.mt5_login, error })} It is logged for review and the member can retry.`
    };
  }
}