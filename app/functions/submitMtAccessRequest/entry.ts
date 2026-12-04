import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { deriveKey, encryptText } from '../../shared/mtaccess/crypto.ts';
import { cleanServer, cleanLogin, cleanPassword, credentialsIssue } from '../../shared/fxrelayer/clean.ts';
import { brokerIssue } from '../../shared/mtaccess/broker.ts';
import { cleanCode } from '../../shared/groups/codes.ts';
import { resolveCodeWithRoute } from '../../shared/groups/codeRoutes.ts';
import { saveClientDetails, emailIssue, loginIssue } from '../../shared/mtaccess/details.ts';
import { normalizePlatform, platformServerIssue, PLATFORM_LABEL } from '../../shared/mtaccess/platform.ts';

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));
    const { mt5_server: rawServer, mt5_login: rawLogin, mt5_password: rawPassword, name, group_code, phone: rawPhone, platform: rawPlatform } = body || {};
    // The terminal the application is for. MT5 unless the form plainly says
    // MT4 — an application that predates the choice, or one that sends nothing,
    // is an MT5 application exactly as it always was.
    const platform = normalizePlatform(rawPlatform);
    const term = PLATFORM_LABEL[platform];
    // The only wording that follows the platform: the shared cleaning messages
    // are written for MT5, so an MT4 application reads them with its own word.
    const withTerm = (text: string) => (platform === 'mt4' ? String(text).replace(/\bMT5\b/g, 'MT4') : text);
    // The number is kept exactly as the applicant typed it, minus surrounding
    // space, so an international prefix survives; only its digits are counted.
    const phone = String(rawPhone || '').trim().slice(0, 32);
    // The shared cleaning rule: the three details are cleaned here, once, before
    // anything is stored, so every later open sends exactly the same values.
    const mt5_server = cleanServer(rawServer);
    const mt5_login = cleanLogin(rawLogin);
    const mt5_password = cleanPassword(rawPassword);
    // Every field is required. An incomplete application is never stored and
    // never reaches an admin: the refusal names the first field to fix and the
    // whole list, so the form can mark each one. Answered with ok:false and a
    // 200 so the exact wording is readable — the SDK turns a non-2xx into a
    // generic status error.
    const applicantName = String(name || '').trim();
    const missing = [];
    if (!applicantName) missing.push({ field: 'name', error: 'Enter your full name.' });
    if (!phone) missing.push({ field: 'phone', error: 'Enter a phone number we can reach you on.' });
    if (!String(group_code || '').trim()) missing.push({ field: 'group_code', error: 'Enter the access code your group admin gave you.' });
    if (!mt5_server) missing.push({ field: 'mt5_server', error: `Enter your ${term} server exactly as StarTrader sent it.` });
    if (!mt5_login) missing.push({ field: 'mt5_login', error: `Enter your ${term} login number.` });
    if (!mt5_password) missing.push({ field: 'mt5_password', error: `Enter your ${term} password.` });
    if (missing.length) {
      return Response.json({ ok: false, field: missing[0].field, error: missing[0].error, missing });
    }
    // The login is the account NUMBER: digits only, refused before anything is
    // stored with a message naming exactly what to type.
    const loginProblem = loginIssue(mt5_login);
    if (loginProblem) {
      return Response.json({ ok: false, field: 'mt5_login', error: withTerm(loginProblem) });
    }
    // A phone number nothing can be dialled on is refused before anything is
    // stored: it is the one detail an admin uses to reach the applicant.
    const dialable = phone.replace(/\D/g, '');
    if (dialable.length < 6 || dialable.length > 15) {
      return Response.json({ ok: false, field: 'phone', error: 'Enter a phone number we can reach you on.' }, { status: 400 });
    }
    // A detail that still reads wrong after cleaning is named before the request
    // is stored, so nothing is saved that could never connect.
    const issue = credentialsIssue({ server: rawServer, login: rawLogin, password: rawPassword });
    if (issue) {
      return Response.json({ ok: false, field: issue.field, error: withTerm(issue.error) }, { status: 400 });
    }
    // StarTrader accounts only — no other broker's server is accepted here.
    const broker = brokerIssue(mt5_server);
    if (broker) {
      // Answered with a 200 and ok:false so the form can show this exact
      // wording: the SDK turns a non-2xx into a generic status error, and this
      // is the one refusal an applicant must be able to read and act on.
      return Response.json({ ok: false, field: broker.field, error: withTerm(broker.error) });
    }
    // A server that plainly belongs to the other terminal is refused: an MT4
    // application cannot be made against an MT5 server, or the reverse.
    const crossPlatform = platformServerIssue(mt5_server, platform);
    if (crossPlatform) {
      return Response.json({ ok: false, field: crossPlatform.field, error: crossPlatform.error });
    }

    const encKey = process.env.MT_ACCESS_ENC_KEY;
    if (!encKey) {
      return Response.json({ error: 'MT_ACCESS_ENC_KEY is not configured' }, { status: 500 });
    }

    // Match the request to a Group by its signup code. One rule for every code,
    // shared with the sign-up path: case and spaces are ignored, and a code on
    // two groups or on an inactive group is refused rather than guessed.
    const code = cleanCode(group_code);
    const groupPage = await base44.asServiceRole.entities.Group.filter({}, { sort: 'created_date', limit: 500 });
    const match = await resolveCodeWithRoute(base44.asServiceRole, groupPage.items || [], code);
    if (!match.ok) {
      // Returned with ok:false so the form can show the exact message — the
      // SDK turns non-2xx responses into a generic status-code error.
      return Response.json({ ok: false, error: match.message });
    }
    const group = match.group;

    const user = await base44.auth.me().catch(() => null);
    const userId = user?.id || null;

    // The email the application is made with: taken from the account, never
    // typed again, and refused here when it cannot be written to.
    const applicantEmail = String(user?.email || '').trim();
    const emailProblem = emailIssue(applicantEmail);
    if (emailProblem) {
      return Response.json({ ok: false, field: 'email', error: emailProblem });
    }

    // The matched code makes their group membership real, here and now — not on
    // a later page load, an admin step or a scheduled job. A member who already
    // has a group keeps it: a code typed later never moves anybody.
    if (userId && !user?.group_id) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await base44.asServiceRole.entities.User.update(userId, {
            group_id: group.id,
            signup_code: code,
          });
          break;
        } catch {
          // one retry, then carry on: the request itself is still worth keeping
        }
      }
    }

    // One live request per member: a pending or approved request blocks a new one.
    // A member whose access was revoked requests again on the same record, so
    // re-entry never creates a duplicate and their group stays as it was.
    if (userId) {
      const revokedMember = user?.access_status === 'revoked';
      const existing = await base44.asServiceRole.entities.MTAccessRequest.filter(
        { user_id: userId, status: { $in: ['pending', 'approved'] } },
        { limit: 1 }
      );
      if (existing.items?.length && !revokedMember) {
        return Response.json({ status: existing.items[0].status, already_exists: true });
      }

      // Revoked members re-request on their existing record; rejected ones too.
      const previous = existing.items?.[0] || (await base44.asServiceRole.entities.MTAccessRequest.filter(
        { user_id: userId },
        { sort: '-created_date', limit: 1 }
      )).items?.[0];
      if (previous && (revokedMember || previous.status === 'revoked' || previous.status === 'rejected')) {
        const key2 = await deriveKey(encKey);
        const encrypted2 = await encryptText(key2, mt5_password);
        await base44.asServiceRole.entities.MTAccessRequest.update(previous.id, {
          name: applicantName,
          account_name: applicantName,
          email: applicantEmail,
          phone,
          group_id: group.id,
          access_code: code,
          platform,
          mt5_server,
          mt5_login,
          mt5_password: encrypted2,
          status: 'pending',
          session_error: null,
          reviewed_at: null,
          submitted_at: new Date().toISOString()
        });
        await base44.asServiceRole.entities.User.update(userId, {
          access_status: 'pending'
        }).catch(() => null);
        // The one shared save: the client's own record, this request, and the
        // group join row all receive the same application in the same step.
        await saveClientDetails(base44.asServiceRole, {
          userId,
          group,
          name: applicantName,
          email: applicantEmail,
          phone,
          mt5Login: mt5_login,
          mt5Server: mt5_server,
          accessCode: code,
          requestId: previous.id,
          createJoin: true,
          ibUserId: match.ib_user_id,
        });
        return Response.json({
          id: previous.id,
          status: 'pending',
          resubmitted: true,
          connection: {
            state: 'unknown',
            label: 'Unknown, will retry',
            message: 'We could not check this right now. Your request has been sent and we will retry.',
          },
        });
      }
    }

    const key = await deriveKey(encKey);
    const encrypted = await encryptText(key, mt5_password);

    const record = await base44.asServiceRole.entities.MTAccessRequest.create({
      user_id: userId,
      name: applicantName,
      account_name: applicantName,
      email: applicantEmail,
      phone,
      group_id: group.id,
      access_code: code,
      platform,
      mt5_server,
      mt5_login,
      mt5_password: encrypted,
      status: 'pending',
      submitted_at: new Date().toISOString()
    });

    // The one shared save: the client's own record, the request just written,
    // and the group join row, so every screen reads the same application.
    await saveClientDetails(base44.asServiceRole, {
      userId,
      group,
      name: applicantName,
      email: applicantEmail,
      phone,
      mt5Login: mt5_login,
      mt5Server: mt5_server,
      accessCode: code,
      requestId: record.id,
      createJoin: true,
      ibUserId: match.ib_user_id,
    });

    // What the form tells them about the connection: no broker login is opened
    // just to test details (a test session is exactly what the app must never
    // create), so the honest answer is that the check has not run yet. The
    // request itself is stored and sent as normal — this never blocks anybody.
    const check = {
      state: 'unknown',
      label: 'Unknown, will retry',
      message: 'We could not check this right now. Your request has been sent and we will retry.',
    };
    return Response.json({ id: record.id, status: record.status, connection: check });
  } catch (error) {
    // The MT5 password is never logged and never echoed back in any failure.
    return Response.json({ error: 'Access request submission failed' }, { status: 500 });
  }
}