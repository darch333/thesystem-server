import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { openSessionForConnect, connectFailureDetail } from '../../shared/fxrelayer/connectSession.ts';
import { deriveKey, encryptText } from '../../shared/mtaccess/crypto.ts';
import { cleanServer, cleanLogin, cleanPassword, credentialsIssue, connectRefusal } from '../../shared/fxrelayer/clean.ts';
import { brokerIssue } from '../../shared/mtaccess/broker.ts';

// Links the member's DEDICATED autocopier MT5 account. This is a completely
// separate login from the one-swipe copy-trading account — never merged,
// never shared. The password (typically the investor/read-only password) is
// stored encrypted and only ever travels to FXRelayer to open a session.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    // The shared cleaning rule, before the record is stored — and a detail that
    // still reads wrong is named before any connection is attempted.
    const issue = credentialsIssue({ server: body?.server, login: body?.login, password: body?.password });
    if (issue) {
      return Response.json({ ok: false, field: issue.field, error: issue.error }, { status: 400 });
    }
    const server = cleanServer(body?.server);
    const login = cleanLogin(body?.login);
    const password = cleanPassword(body?.password);
    // StarTrader accounts only, exactly as on the main connection.
    const broker = brokerIssue(server);
    if (broker) {
      return Response.json({ ok: false, field: broker.field, error: broker.error }, { status: 400 });
    }
    const riskPercent = Number(body?.risk_percent);

    const encKey = process.env.MT_ACCESS_ENC_KEY;
    if (!encKey) {
      return Response.json({ error: 'MT5 credential encryption is not configured' }, { status: 500 });
    }
    const encrypted = await encryptText(await deriveKey(encKey), password);

    const base = {
      owner_user_id: user.id,
      mt5_server: server,
      mt5_login: login,
      mt5_password: encrypted,
      risk_percent: Number.isFinite(riskPercent) && riskPercent > 0 ? riskPercent : 1,
      fx_session_id: null,
      session_synced_at: null,
      session_error: null,
      status: 'pending'
    };

    const page = await base44.asServiceRole.entities.AutoCopyAccount.filter(
      { owner_user_id: user.id },
      { sort: '-created_date', limit: 1 }
    );
    const existing = (page?.items ?? page ?? [])[0];
    const account = existing
      ? await base44.asServiceRole.entities.AutoCopyAccount.update(existing.id, base)
      : await base44.asServiceRole.entities.AutoCopyAccount.create(base);

    try {
      // The connect path's own open: the main session code's 502 rule, retried
      // a few times, with a live session for the login adopted as it is.
      const { sessionId } = await openSessionForConnect({ server, login, password, base44 });
      const updated = await base44.asServiceRole.entities.AutoCopyAccount.update(account.id, {
        fx_session_id: sessionId,
        session_error: null,
        session_synced_at: new Date().toISOString(),
        status: 'connected'
      });
      return Response.json({ ok: true, account: sanitize(updated) });
    } catch (e: any) {
      // Approval-style behaviour: the link itself stands, the broker session
      // just failed — flagged so the member (or admin) can retry it later.
      const updated = await base44.asServiceRole.entities.AutoCopyAccount.update(account.id, {
        status: 'error',
        session_error: connectFailureDetail(e)
      });
      return Response.json({
        ok: false,
        // Which of the likely causes applies, as far as the app can tell.
        error: connectRefusal({ server, login, error: e }),
        account: sanitize(updated)
      });
    }
  } catch {
    // The MT5 password is never logged and never echoed back in any failure.
    return Response.json({ error: 'Linking failed' }, { status: 500 });
  }
}

function sanitize(a) {
  return {
    id: a.id,
    label: a.label,
    mt5_server: a.mt5_server,
    mt5_login: a.mt5_login,
    risk_percent: a.risk_percent,
    status: a.status,
    session_error: a.session_error,
    session_synced_at: a.session_synced_at,
    synced_at: a.synced_at
  };
}