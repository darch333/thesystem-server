import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import {
  saveClientDetails,
  mergedDetail,
  missingDetails,
  phoneIssue,
  loginIssue,
  serverIssue,
} from '../../shared/mtaccess/details.ts';
import { cleanServer, cleanLogin, cleanPassword } from '../../shared/fxrelayer/clean.ts';
import { deriveKey, encryptText } from '../../shared/mtaccess/crypto.ts';
import { openSessionForConnect, connectFailureDetail } from '../../shared/fxrelayer/connectSession.ts';
import { linkMemberAccount } from '../../shared/mtaccess/linkAccount.ts';
import { forget, forgetShared } from '../../shared/db/read.ts';
import { adminIdentity } from '../../shared/access/staff.ts';

// ── Completing a client's own missing details ───────────────────────────────
//
// The one thing this does is fill in the five details a client is missing:
// email (from their account), phone, MT5 login, MT5 server and the account name.
// It NEVER touches their group, their IB, their approval, their access status or
// their history, and it never creates a Waiting request: a join row is only ever
// filled in place.
//
// The MT5 password is asked for only when the MT5 details themselves are missing,
// because only then is a connection needed at all. It is encrypted and stored on
// the access request exactly where it has always been stored, and it is never
// returned, logged or shown. A client who already has MT5 details is never asked
// for a password again, and no existing session is opened, closed, rebound or
// reset by this function.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));
    const user = await base44.auth.me().catch(() => null);
    if (!user?.id) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    const svc = base44.asServiceRole;

    // Staff are never asked for a client form, and cannot fill one in for
    // themselves. Asked for the PERSON, not for this one record: an admin who
    // also holds a member account is still an admin there, so no client detail
    // and no "details needed" mark is ever written for them.
    const staff = await adminIdentity(svc, user);
    if (staff.isAdminPerson) {
      return Response.json({ ok: false, error: 'An admin account does not complete a client form.' }, { status: 403 });
    }
    const [mtPage, joinPage] = await Promise.all([
      svc.entities.MTAccessRequest
        .filter({ user_id: user.id }, { sort: '-created_date', limit: 5 })
        .catch(() => ({ items: [] })),
      svc.entities.ClientRequest
        .filter({ user_id: user.id }, { sort: '-created_date', limit: 5 })
        .catch(() => ({ items: [] })),
    ]);
    const mtRows = mtPage?.items || [];
    const joinRows = joinPage?.items || [];
    const granted = mtRows.some((r) => r.status === 'approved') || joinRows.some((r) => r.status === 'accepted');
    if (!granted) {
      return Response.json({ ok: false, error: 'Finish your access request first.' }, { status: 403 });
    }

    const known = mergedDetail(user, mtRows, joinRows);
    const gaps = missingDetails(known);

    // Their group, exactly as it already stands — read, never written.
    const groupId = String(user.group_id || mtRows[0]?.group_id || joinRows[0]?.group_id || '');
    const group = groupId ? await svc.entities.Group.get(groupId).catch(() => null) : null;

    const name = String(body?.name || known.name || user.full_name || '').trim();
    const email = String(user.email || '').trim();
    const phone = String(body?.phone || known.phone || '').trim().slice(0, 32);
    const server = cleanServer(body?.mt5_server || known.mt5_server);
    const login = cleanLogin(body?.mt5_login || known.mt5_login);
    const password = cleanPassword(body?.mt5_password);

    // Only a value they were missing has to be right; a value already held is
    // kept, so a completion can never be blocked by a detail that already works.
    const problems: { field: string; error: string }[] = [];
    if (gaps.includes('phone')) {
      const issue = phoneIssue(phone);
      if (issue) problems.push({ field: 'phone', error: issue });
    }
    if (gaps.includes('mt5_login')) {
      const issue = loginIssue(login);
      if (issue) problems.push({ field: 'mt5_login', error: issue });
    }
    if (gaps.includes('mt5_server')) {
      const issue = serverIssue(server);
      if (issue) problems.push({ field: 'mt5_server', error: issue });
    }
    const connectionNeeded = gaps.includes('mt5_login') || gaps.includes('mt5_server');
    if (connectionNeeded && !password && !mtRows.some((r) => r.fx_session_id)) {
      problems.push({ field: 'mt5_password', error: 'Enter your MT5 password so we can connect the account.' });
    }
    if (problems.length) {
      return Response.json({ ok: false, field: problems[0].field, error: problems[0].error, missing: problems });
    }

    // The one shared save: own record, access request, join row in place.
    await saveClientDetails(svc, {
      userId: user.id,
      group,
      name,
      email,
      phone,
      mt5Login: login,
      mt5Server: server,
      accessCode: known.access_code,
    });

    // The mark is cleared the moment nothing is missing any more — every detail
    // now sits on their own record as well as the request. A detail still absent
    // stays marked, so the form is asked again on their next open.
    const afterSave = { ...known, name, email, phone, mt5_login: login, mt5_server: server };
    const stillMissing = missingDetails(afterSave);
    // The marking code itself refuses to mark a staff person — the same answer
    // the gate uses, so no second path can put a client mark on an admin.
    if (!staff.isAdminPerson) {
      await svc.entities.User.update(user.id, {
        details_needed: stillMissing.length > 0,
        details_missing: stillMissing,
        ...(stillMissing.length ? { details_needed_at: new Date().toISOString() } : {}),
      }).catch(() => null);
    }

    // A connection is opened ONLY when the MT5 details were missing and there is
    // no session for them — the same shared open every join path already runs.
    // Anything that goes wrong is recorded on the request; the details stay saved.
    let connection = { state: mtRows.some((r) => r.fx_session_id) ? 'connected' : 'unknown' };
    if (connectionNeeded && password) {
      const encKey = process.env.MT_ACCESS_ENC_KEY;
      if (!encKey) {
        connection = { state: 'unknown' };
      } else {
        const encrypted = await encryptText(await deriveKey(encKey), password);
        // The request row that holds the account: the one already standing, or a
        // new one recorded as approved — because this client's access is already
        // granted, so nothing is being asked of their IB and no Waiting row is made.
        const holder =
          mtRows.find((r) => String(r.mt5_login || '') === login && String(r.mt5_server || '') === server) ||
          mtRows.find((r) => ['approved', 'revoked'].includes(String(r.status))) ||
          null;
        let rowId = holder?.id || null;
        const fields = {
          name,
          account_name: name,
          email,
          phone,
          mt5_server: server,
          mt5_login: login,
          mt5_password: encrypted,
          access_code: known.access_code || null,
        };
        if (rowId) {
          await svc.entities.MTAccessRequest.update(rowId, { ...fields, session_error: null }).catch(() => null);
        } else {
          const created = await svc.entities.MTAccessRequest.create({
            ...fields,
            user_id: user.id,
            group_id: groupId || null,
            // Access is already granted through their accepted join: this row is
            // the record of their account, not a new request for approval.
            status: 'approved',
            submitted_at: new Date().toISOString(),
            reviewed_at: new Date().toISOString(),
          }).catch(() => null);
          rowId = created?.id || null;
        }
        if (rowId) {
          try {
            const { sessionId } = await openSessionForConnect({ server, login, password, base44 });
            await svc.entities.MTAccessRequest.update(rowId, {
              fx_session_id: sessionId,
              session_error: null,
              session_synced_at: new Date().toISOString(),
              session_verified_at: new Date().toISOString(),
              probe_fails: 0,
              blocked_at: null,
              last_retry_at: null,
            }).catch(() => null);
            await linkMemberAccount(base44, { ...fields, id: rowId, user_id: user.id }, { sessionId, password }).catch(() => null);
            connection = { state: 'connected' };
          } catch (error) {
            // A broker that does not answer is reported, never hidden — and the
            // details that were saved are never rolled back.
            const detail = connectFailureDetail(error);
            await svc.entities.MTAccessRequest.update(rowId, { session_error: detail }).catch(() => null);
            connection = { state: 'unknown' };
          }
        }
      }
    }

    // The portal reads its client rows from a short cache; clear it so what was
    // just filled in is on the IB's screen immediately.
    forget(svc, 'ib:');
    forgetShared('ib:');

    return Response.json({
      ok: true,
      connection,
      group_unchanged: true,
      filled: gaps,
      detail: mergedDetail(user, [], []),
    });
  } catch {
    // Never echoes anything the caller typed, and never a password.
    return Response.json({ ok: false, error: 'Your details could not be saved. Please try again.' }, { status: 500 });
  }
}