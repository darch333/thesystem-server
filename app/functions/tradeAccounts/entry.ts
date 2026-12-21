import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { openSessionForConnect, connectFailureDetail } from '../../shared/fxrelayer/connectSession.ts';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { deriveKey, encryptText } from '../../shared/mtaccess/crypto.ts';
import { cleanServer, cleanLogin, cleanPassword, credentialsIssue, connectRefusal } from '../../shared/fxrelayer/clean.ts';
import { brokerIssue } from '../../shared/mtaccess/broker.ts';
import { normalizePlatform, platformServerIssue, platformOf } from '../../shared/mtaccess/platform.ts';

// The member's one-swipe trading MT5 accounts. Every linked account keeps its
// own FXRelayer session (opened from its own server / login / password), so
// each retains its own balance, floating P&L and trade history. One account at
// a time is `active` — swipe-to-copy trades execute on it. Actions:
//   link     {label, server, login, password} — adds an account, opens its session
//   relink   {id} — retries the FXRelayer session from the stored credentials
//   activate {id} — makes this the account every swipe-to-copy trade executes on
//   remove   {id} — deletes the account; another takes over if it was active
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'link');
    const encKey = process.env.MT_ACCESS_ENC_KEY;
    if (!encKey) {
      return Response.json({ error: 'MT5 credential encryption is not configured' }, { status: 500 });
    }

    const listMine = async () => {
      const page = await base44.asServiceRole.entities.FxAccount.filter(
        { owner_user_id: user.id },
        { sort: '-created_date', limit: 50 }
      );
      return page?.items ?? page ?? [];
    };
    const owned = async (id) => {
      if (id == null) return null;
      const acc = await base44.asServiceRole.entities.FxAccount.get(String(id)).catch(() => null);
      if (!acc || (acc.owner_user_id !== user.id && acc.created_by_id !== user.id)) return null;
      return acc;
    };

    if (action === 'link') {
      // The shared cleaning rule, before the record is stored: a pasted tab, a
      // wrapped server name or a trailing line break in the password is fixed
      // here, and a detail that still reads wrong is named before any connect.
      const issue = credentialsIssue({ server: body?.server, login: body?.login, password: body?.password });
      if (issue) {
        return Response.json({ ok: false, field: issue.field, error: issue.error }, { status: 400 });
      }
      const server = cleanServer(body?.server);
      const login = cleanLogin(body?.login);
      const password = cleanPassword(body?.password);
      // StarTrader accounts only: nothing from another broker is linked, so no
      // session is ever opened against a server this platform was not built for.
      const broker = brokerIssue(server);
      if (broker) {
        return Response.json({ ok: false, field: broker.field, error: broker.error }, { status: 400 });
      }
      // Which terminal this account lives on. MT5 unless the form plainly says
      // MT4, so every link made before the choice existed is an MT5 link.
      const platform = normalizePlatform(body?.platform);
      const term = platform === 'mt4' ? 'MT4' : 'MT5';
      // A server that plainly belongs to the other terminal is refused here too,
      // never left to the broker to reject.
      const crossPlatform = platformServerIssue(server, platform);
      if (crossPlatform) {
        return Response.json({ ok: false, field: crossPlatform.field, error: crossPlatform.error }, { status: 400 });
      }
      const label = String(body?.label || '').trim() || `${term} Account`;
      // The password is stored encrypted and never logged or echoed back.
      const encrypted = await encryptText(await deriveKey(encKey), password);
      const mine = await listMine();
      // One MT5 login is one account. Linking it again (a retry after a failed
      // connect, a corrected password) reuses the record already there instead
      // of stacking copies, each of which would keep reopening the same broker
      // login in the background and trip the open lock (423) for all of them.
      const same = mine.filter(
        (a: any) => String(a.mt5_login) === String(login) && String(a.mt5_server).toLowerCase() === String(server).toLowerCase()
      );
      const fresh = {
        label,
        platform,
        mt5_server: server,
        mt5_login: login,
        mt5_password: encrypted,
        fx_session_id: null,
        session_error: null,
        session_synced_at: null,
        status: 'pending'
      };
      let account: any;
      if (same.length > 0) {
        const keep = same.find((a: any) => a.active) || same[0];
        for (const dup of same) {
          if (dup.id !== keep.id) await base44.asServiceRole.entities.FxAccount.delete(dup.id).catch(() => null);
        }
        account = await base44.asServiceRole.entities.FxAccount.update(keep.id, fresh);
      } else {
        account = await base44.asServiceRole.entities.FxAccount.create({
          owner_user_id: user.id,
          ...fresh,
          // The first account a member links becomes active straight away.
          active: mine.length === 0
        });
      }
      try {
        // A brand-new account connects through the connect path's own open:
        // the main session code's 502 rule, retried a few times with a live
        // session for the login adopted as it is, on the workspace proxy.
        const { sessionId } = await openSessionForConnect({ server, login, password, base44 });
        const updated = await base44.asServiceRole.entities.FxAccount.update(account.id, {
          fx_session_id: sessionId,
          session_error: null,
          session_synced_at: new Date().toISOString(),
          status: 'connected',
          // Pin this account to the proxy its session opened with.
          proxy_host: process.env.PROXY_HOST,
          proxy_port: Number(process.env.PROXY_PORT)
        });
        return Response.json({ ok: true, account: sanitize(updated) });
      } catch (e: any) {
        // The link stands; the broker session just failed and can be retried.
        // A binding 422 marks the account connection-blocked: the five-minute
        // unblock retry owns it from here.
        const bindingBlocked = e?.bindingBlocked === true;
        const updated = await base44.asServiceRole.entities.FxAccount.update(account.id, {
          status: bindingBlocked ? 'blocked' : 'error',
          session_error: bindingBlocked ? 'Connection blocked, waiting on broker link' : connectFailureDetail(e),
          ...(bindingBlocked ? { blocked_at: new Date().toISOString(), last_retry_at: new Date().toISOString() } : {})
        });
        return Response.json({
          ok: false,
          // Which of the likely causes applies, as far as the app can tell.
          error: connectRefusal({ server, login, error: e }),
          account: sanitize(updated)
        });
      }
    }

    if (action === 'relink') {
      const acc = await owned(body?.id);
      if (!acc) {
        return Response.json({ error: 'That MT5 account is not on your profile' }, { status: 403 });
      }
      const ensured = await ensureFxSession(base44, acc, base44.asServiceRole.entities.FxAccount);
      if (!ensured.ok) {
        return Response.json({ ok: false, error: ensured.error, account: sanitize(await owned(acc.id)) });
      }
      return Response.json({ ok: true, account: sanitize(await owned(acc.id)) });
    }

    if (action === 'activate') {
      const acc = await owned(body?.id);
      if (!acc) {
        return Response.json({ error: 'That MT5 account is not on your profile' }, { status: 403 });
      }
      const mine = await listMine();
      // One atomic batch: the chosen account becomes the single active one and
      // every other account is deactivated in the SAME write, so there is no
      // instant where none — or two — accounts are active. A trade confirmed
      // mid-switch therefore can never land on the previous account.
      const flip = mine
        .filter((a) => a.id !== acc.id && a.active)
        .map((a) => ({ id: a.id, active: false }));
      flip.push({ id: acc.id, active: true });
      await base44.asServiceRole.entities.FxAccount.bulkUpdate(flip);
      return Response.json({ ok: true, account: sanitize(await owned(acc.id)) });
    }

    if (action === 'remove') {
      const acc = await owned(body?.id);
      if (!acc) {
        return Response.json({ error: 'That MT5 account is not on your profile' }, { status: 403 });
      }
      await base44.asServiceRole.entities.FxAccount.delete(acc.id);
      // The removed account's stored numbers go with it, so a fresh account
      // never starts from (or merges into) the old one's history and P&L.
      // Journal notes and photos are kept; they stay tied to the old account
      // and are no longer shown against the new one.
      const ents = base44.asServiceRole.entities;
      await ents.FxHistoryCache.deleteMany({ key: `history:own:acct:${acc.id}` }).catch(() => null);
      await ents.PnlCache.deleteMany({ key: `pnl:${user.id}:${acc.id}` }).catch(() => null);
      const left = await listMine();
      if (left.length === 0) {
        // Last account gone: older snapshots not tied to an account were its.
        const old = await ents.FxHistoryCache.filter({ owner_user_id: user.id }, { limit: 50 }).catch(() => null);
        for (const r of old?.items ?? old ?? []) {
          if (!String(r?.key || '').startsWith('history:own:acct:')) await ents.FxHistoryCache.delete(r.id).catch(() => null);
        }
      }
      // If the removed account was active, hand the baton to the next one so
      // swipe-to-copy keeps working without a dead account in the way.
      if (acc.active) {
        const mine = await listMine();
        if (mine.length > 0) {
          await base44.asServiceRole.entities.FxAccount.update(mine[0].id, { active: true });
        }
      }
      return Response.json({ ok: true });
    }

    return Response.json({ error: 'Unknown action' }, { status: 400 });
  } catch {
    // The MT5 password is never logged and never echoed back in any failure.
    return Response.json({ error: 'Request failed' }, { status: 500 });
  }
}

function sanitize(a) {
  return {
    id: a.id,
    label: a.label,
    mt5_server: a.mt5_server,
    mt5_login: a.mt5_login,
    status: a.status,
    active: Boolean(a.active),
    session_error: a.session_error,
    session_synced_at: a.session_synced_at,
    synced_at: a.synced_at,
    balance: a.balance ?? null,
    equity: a.equity ?? null,
    floating_pnl: a.floating_pnl ?? null,
    currency: a.currency ?? null
  };
}