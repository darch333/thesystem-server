import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { deriveKey, decryptText } from '../../shared/mtaccess/crypto.ts';
import { openSessionForConnect, connectFailureDetail } from '../../shared/fxrelayer/connectSession.ts';
import { alertConnectFailure } from '../../shared/mtaccess/connectAlert.ts';
import { healStoredCredentials } from '../../shared/mtaccess/heal.ts';
import { credentialsIssue, connectRefusal } from '../../shared/fxrelayer/clean.ts';
import { platformOf } from '../../shared/mtaccess/platform.ts';
import { hasLinkedAccount } from '../../shared/ib/readSession.ts';

// The member's own Retry when their sign-up connection did not open.
//
// It only ever acts on the CALLER'S approved MT5 access request, re-opens from
// the credentials already stored (encrypted) for that request through the same
// connect path approval uses, and touches nothing else: no other member's
// session, no linked one-swipe account, no close, no rebind. A live session for
// the login is adopted as it is.
//
// Responses carry a state, never a broker error: connected | connecting lost |
// failed, and a friendly sentence the member can read.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ ok: false, error: 'Please sign in again.' }, { status: 403 });
    }
    const svc = base44.asServiceRole;

    const page = await svc.entities.MTAccessRequest.filter(
      { user_id: user.id, status: 'approved' },
      { sort: '-created_date', limit: 1 }
    );
    const request = (page?.items ?? page ?? [])[0];
    if (!request) {
      return Response.json(
        { ok: false, state: 'none', error: 'There is no approved MT5 request on your profile yet.' },
        { status: 404 }
      );
    }
    // Already connected: nothing is opened again.
    if (request.fx_session_id) {
      return Response.json({ ok: true, state: 'connected' });
    }

    const encKey = process.env.MT_ACCESS_ENC_KEY;
    if (!encKey || !request.mt5_password) {
      return Response.json(
        { ok: false, state: 'failed', error: 'Connecting is not available right now — please contact support.' },
        { status: 500 }
      );
    }

    try {
      const key = await deriveKey(encKey);
      const password = await decryptText(key, request.mt5_password);
      // The shared cleaning rule, applied to the stored details first: a record
      // saved before it existed tidies itself on this retry, with only the
      // changed fields written back and the password never shown or logged.
      const clean = await healStoredCredentials({
        store: svc.entities.MTAccessRequest,
        record: request,
        password,
        key,
      });
      // Never open on a detail that still reads wrong — the member is told
      // which field to check instead of the broker being called.
      const issue = credentialsIssue(clean);
      if (issue) {
        return Response.json({ ok: false, state: 'failed', field: issue.field, error: issue.error });
      }
      const { sessionId } = await openSessionForConnect({
        server: clean.server,
        login: clean.login,
        password: clean.password,
        base44,
        // The terminal this request was made for; absent reads as MT5, so a
        // request that predates the field retries exactly as it always did.
        platform: platformOf(request),
      });
      // One id per login: a login already linked on the member's own account
      // keeps its id there, and none is written onto the request as well.
      const linked = await hasLinkedAccount(svc, request.user_id, clean.login);
      await svc.entities.MTAccessRequest.update(request.id, {
        ...(linked ? {} : { fx_session_id: sessionId }),
        session_error: null,
        session_synced_at: new Date().toISOString(),
        session_verified_at: new Date().toISOString(),
        probe_fails: 0,
        blocked_at: null,
        last_retry_at: null,
      });
      return Response.json({ ok: true, state: 'connected' });
    } catch (error: any) {
      const detail = connectFailureDetail(error);
      // Logged for Admin Control, and alerted to the owner privately: the
      // member and the step that failed.
      await svc.entities.MTAccessRequest.update(request.id, { session_error: detail }).catch(() => null);
      await alertConnectFailure(svc, {
        name: request.name || user.full_name,
        email: user.email,
        login: request.mt5_login,
        step: error?.step,
        detail,
      }).catch(() => null);
      return Response.json({
        ok: false,
        state: 'failed',
        // Which of the likely causes applies, as far as the app can tell.
        error: connectRefusal({ server: request.mt5_server, login: request.mt5_login, error }),
      });
    }
  } catch {
    // The MT5 password is never logged and never echoed back in any failure.
    return Response.json(
      { ok: false, state: 'failed', error: 'We could not connect your MT5 account just now. Please try again in a moment.' },
      { status: 500 }
    );
  }
}