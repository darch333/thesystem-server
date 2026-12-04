import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { deriveKey, encryptText, decryptText } from '../../shared/mtaccess/crypto.ts';
import { cleanServer, cleanLogin, cleanPassword, credentialsIssue, connectRefusal } from '../../shared/fxrelayer/clean.ts';
import { readOwnerAlert, sendOwnerAlert } from '../../shared/telegram/ownerAlert.ts';
import { evaluate, monthWindow, planMonthEnd } from '../../shared/challenge/rules.ts';
import { computeAccountStats } from '../../shared/autocopier/stats.ts';
import { claimVerdict } from '../../shared/challenge/claim.ts';
import { openSessionForConnect } from '../../shared/fxrelayer/connectSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';
import { LIVE_TESTING_LABEL } from '../../shared/fxrelayer/proxyPools.ts';

// THE CHALLENGE'S ONE BACKEND JOB.
//
//   connect      the member's challenge account: cleaned, stored, held pending.
//   sync         (owner) read the linked account's own stored figures, record the
//                starting balance on the first read, evaluate the rules and lock
//                the result once. Alerts the owner privately.
//   evaluate     the rules alone, on a payload, with no reads and no writes.
//   board        the month's leaderboard: full detail for the owner and the
//                member's own group admin, first name and initial for members,
//                and nothing for members when the owner has switched it off.
//   ownerUpdate  (owner) change the target, the drawdown limit, the starting
//                balance, the linked account or the copying switch — each write
//                lands in the challenge's audit trail with its old and new value.
//   reopen       (owner) clear a locked result, audited. The only way a lock moves.
//   monthStart   (owner) stamp the month's window on that month's challenges.
//   monthEnd     (owner/scheduled) evaluate every in-progress challenge of a month
//                one last time and lock it into history. Idempotent: a second run
//                for the same month locks nothing and sends nothing.
//
// It never opens, closes, resets or rebinds a session, never places an order and
// never changes the autocopier's settings: the copy link stays the owner's.
const MONTH = /^\d{4}-\d{2}$/;

async function tellOwner(svc, text) {
  try {
    const cfg = await readOwnerAlert(svc);
    if (!cfg?.chatId) return false;
    return await sendOwnerAlert(process.env.TELEGRAM_BOT_TOKEN, cfg.chatId, text);
  } catch {
    return false;
  }
}

// Owner, or the admin of the group a member belongs to. Nothing else is staff.
async function staff(svc, user) {
  if (user.role === 'admin') return { owner: true, groups: [] as string[] };
  const res = await svc.entities.Group.filter({ admin_user: user.id }, { limit: 10 }).catch(() => null);
  const groups = (res?.items ?? res ?? []).map((g) => g.id).filter(Boolean);
  return { owner: false, groups };
}

const auditLine = (user, action, field, from, to, note) => ({
  at: new Date().toISOString(),
  by_user_id: user.id,
  by_email: user.email,
  action,
  field: field || null,
  from: from === undefined ? null : from,
  to: to === undefined ? null : to,
  note: note || null,
});

const previousMonth = (now) => {
  const d = new Date(now);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
};

const rowsOf = (page) => page?.items ?? page ?? [];

// The stored logins that already exist, gathered read-only. Nothing here is
// returned to the member: the rows are only compared against one login.
async function loginClash(svc, login, userId) {
  const liveRows = rowsOf(
    await svc.entities.FxAccount
      .filter({ label: LIVE_TESTING_LABEL }, { limit: 20, fields: ['mt5_login', 'owner_user_id', 'created_by_id'] })
      .catch(() => null),
  );
  const accountRows = rowsOf(
    await svc.entities.FxAccount
      .filter({ mt5_login: cleanLogin(login) }, { limit: 20, fields: ['mt5_login', 'owner_user_id', 'created_by_id'] })
      .catch(() => null),
  );
  const challengeRows = rowsOf(
    await svc.entities.Challenge
      .filter({ mt5_login: cleanLogin(login) }, { limit: 50, fields: ['mt5_login', 'owner_user_id'] })
      .catch(() => null),
  );
  return claimVerdict({
    login,
    userId,
    liveTesting: liveRows.map((r) => ({ login: r.mt5_login, owner_user_id: r.owner_user_id, created_by_id: r.created_by_id })),
    accounts: accountRows.map((r) => ({ login: r.mt5_login, owner_user_id: r.owner_user_id, created_by_id: r.created_by_id })),
    challenges: challengeRows.map((r) => ({ login: r.mt5_login, owner_user_id: r.owner_user_id })),
  });
}

// CONFIRMED, NOT ASSUMED. The account is opened through the same connect path
// every other MT5 account in the app uses, and its own figures are read back
// from the broker. A login the broker refuses is never stored as connected.
async function confirmAccount(creds, base44) {
  const { sessionId } = await openSessionForConnect({
    server: creds.server,
    login: creds.login,
    password: creds.password,
    base44,
  });
  const payload = await fxSessionFetch(sessionId, 'account', { retries: 1 });
  const acct = payload?.data || payload;
  if (!acct || typeof acct !== 'object') {
    throw Object.assign(new Error('no account details'), {
      refusal: 'That login answered, but the broker returned no account details. Check the server name and try again.',
    });
  }
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    balance: n(acct.balance),
    equity: n(acct.equity),
    currency: typeof acct.currency === 'string' ? acct.currency : null,
    // The session this confirmation was read through — kept on the challenge so
    // the page's own reads reuse it instead of opening a second one.
    sessionId,
  };
}

async function confirmOrRefuse(creds, base44) {
  try {
    return { figures: await confirmAccount(creds, base44), failure: '' };
  } catch (e) {
    const failure = e?.refusal || connectRefusal({ server: creds.server, login: creds.login, error: e?.cause || e });
    return { figures: null, failure: String(failure || 'We could not reach that account just now.').slice(0, 300) };
  }
}

// What the challenge page is allowed to see: its own record, the login masked.
function summaryOf(c) {
  return {
    id: c?.id || null,
    month: c?.month || null,
    status: c?.status || 'not_started',
    connection_status: c?.connection_status || 'not_connected',
    connection_note: c?.connection_note || '',
    connected_at: c?.connected_at || null,
    login_masked: c?.mt5_login ? `••••${String(c.mt5_login).slice(-4)}` : '',
    server: c?.mt5_server || '',
    starting_balance: c?.starting_balance ?? null,
    target_balance: c?.target_balance ?? null,
    balance: c?.balance ?? null,
    equity: c?.equity ?? null,
    currency: c?.currency || null,
    copying: c?.copying === true,
  };
}

async function myChallenge(svc, user, body) {
  const id = String(body?.id || '');
  const row = id
    ? await svc.entities.Challenge.get(id).catch(() => null)
    : rowsOf(
        await svc.entities.Challenge
          .filter(
            { owner_user_id: user.id, month: String(body?.month || '') },
            { sort: '-created_date', limit: 1 },
          )
          .catch(() => null),
      )[0] || null;
  if (!row || row.owner_user_id !== user.id) return null;
  return row;
}

export default async function (req) {
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me().catch(() => null);
  if (!user) return Response.json({ ok: false, error: 'Please sign in again.' }, { status: 403 });
  const svc = base44.asServiceRole;
  const body = await req.json().catch(() => ({}));
  const action = String(body?.action || 'evaluate');

  if (action === 'evaluate') {
    return Response.json({ ok: true, verdict: evaluate({ ...body, now: body.now || Date.now() }) });
  }

  if (action === 'connect') {
    const month = String(body.month || '');
    if (!MONTH.test(month)) return Response.json({ ok: false, error: 'Pick the challenge month.' }, { status: 400 });
    const creds = {
      server: cleanServer(body.server),
      login: cleanLogin(body.login),
      password: cleanPassword(body.password),
    };
    const issue = credentialsIssue(creds);
    if (issue) return Response.json({ ok: false, field: issue.field, error: issue.error }, { status: 400 });
    const encKey = process.env.MT_ACCESS_ENC_KEY;
    if (!encKey) return Response.json({ ok: false, error: 'Connecting is not available right now — please contact support.' }, { status: 500 });

    // A SEPARATE ACCOUNT, CHECKED BEFORE ANYTHING IS STORED. The member's own
    // copy-trading account, another member's account, another member's
    // challenge account and the desk's LIVE TESTING account are all refused.
    const clash = await loginClash(svc, creds.login, user.id);
    if (clash) {
      return Response.json({ ok: false, field: 'login', code: clash.code, error: clash.error }, { status: 200 });
    }

    const existing = await svc.entities.Challenge.filter({ owner_user_id: user.id, month }, { sort: '-created_date', limit: 1 });
    const found = rowsOf(existing)[0] || null;
    const key = await deriveKey(encKey);
    const win = monthWindow(month);
    const me = await svc.entities.User.get(user.id).catch(() => null);

    // Confirmed through the connect path every MT5 account in the app uses.
    const { figures, failure } = await confirmOrRefuse(creds, base44);

    // A challenge already running keeps the balance it was opened with.
    const running = found?.status === 'in_progress' || found?.status === 'passed';
    const start =
      running && typeof found?.starting_balance === 'number'
        ? found.starting_balance
        : figures?.balance ?? (typeof found?.starting_balance === 'number' ? found.starting_balance : null);
    const multiple = found?.target_multiple ?? 10;

    const payload: any = {
      owner_user_id: user.id,
      owner_name: body.name || user.full_name || '',
      owner_email: user.email,
      group_id: me?.group_id || found?.group_id || undefined,
      month,
      starts_at: body.starts_at || found?.starts_at || win?.starts_at || null,
      ends_at: body.ends_at || found?.ends_at || win?.ends_at || null,
      mt5_login: creds.login,
      mt5_server: creds.server,
      mt5_password: await encryptText(key, creds.password),
      fx_session_id: figures?.sessionId || found?.fx_session_id || null,
      connection_status: figures ? 'connected' : 'error',
      connection_note: figures
        ? `Confirmed with the broker${figures.currency ? ` · ${figures.currency} account` : ''}`
        : failure,
      connected_at: figures ? new Date().toISOString() : found?.connected_at ?? null,
      status: found?.status && found.status !== 'not_started' ? found.status : 'not_started',
      target_multiple: multiple,
      starting_balance: start,
      target_balance: found?.target_balance ?? (typeof start === 'number' ? Math.round(start * multiple * 100) / 100 : null),
      balance: figures?.balance ?? found?.balance ?? null,
      equity: figures?.equity ?? found?.equity ?? null,
      currency: figures?.currency ?? found?.currency ?? null,
      copying: found?.copying === true,
      audit: [
        ...(Array.isArray(found?.audit) ? found.audit : []),
        auditLine(
          user,
          figures ? 'account_connected' : 'connect_failed',
          'connection_status',
          found?.connection_status || null,
          figures ? 'connected' : 'error',
          `••••${creds.login.slice(-4)} · ${creds.server}${figures ? '' : ` · ${failure}`}`,
        ),
      ].slice(-60),
    };
    const record = found
      ? await svc.entities.Challenge.update(found.id, payload)
      : await svc.entities.Challenge.create(payload);
    const saved = { ...found, ...payload, id: record?.id || found?.id };

    if (!figures) {
      return Response.json({ ok: false, field: 'login', error: failure, challenge: summaryOf(saved) }, { status: 200 });
    }

    await tellOwner(svc, `10x Challenge: account connected\n${payload.owner_name} (${user.email})\nLogin ••••${creds.login.slice(-4)} · ${creds.server}\nMonth ${month}`).catch(() => null);
    return Response.json({ ok: true, challenge: summaryOf(saved) });
  }

  // Re-check the stored challenge account: the member's own record only, its
  // stored credentials re-opened through the same connect path.
  if (action === 'check') {
    const row = await myChallenge(svc, user, body);
    if (!row) return Response.json({ ok: false, error: 'That challenge is not on your account.' }, { status: 403 });
    const encKey = process.env.MT_ACCESS_ENC_KEY;
    if (!encKey || !row.mt5_password) return Response.json({ ok: false, error: 'Connect the account first.' }, { status: 400 });
    const password = await decryptText(await deriveKey(encKey), row.mt5_password).catch(() => '');
    if (!password) return Response.json({ ok: false, error: 'We could not read the stored details — please enter them again.' }, { status: 400 });
    const { figures, failure } = await confirmOrRefuse(
      { server: row.mt5_server, login: row.mt5_login, password },
      base44,
    );
    const patch: any = {
      connection_status: figures ? 'connected' : 'error',
      connection_note: figures ? 'Confirmed with the broker' : failure,
      fx_session_id: figures?.sessionId || row.fx_session_id || null,
      connected_at: figures ? new Date().toISOString() : row.connected_at ?? null,
      balance: figures?.balance ?? row.balance ?? null,
      equity: figures?.equity ?? row.equity ?? null,
      currency: figures?.currency ?? row.currency ?? null,
      synced_at: new Date().toISOString(),
      audit: [
        ...(Array.isArray(row.audit) ? row.audit : []),
        auditLine(user, 'account_checked', 'connection_status', row.connection_status || null, figures ? 'connected' : 'error', figures ? '' : failure),
      ].slice(-60),
    };
    const saved = await svc.entities.Challenge.update(row.id, patch);
    return Response.json({
      ok: Boolean(figures),
      error: figures ? undefined : failure,
      challenge: summaryOf(saved || { ...row, ...patch }),
    });
  }

  // START CHALLENGE, and the lock that holds it: nothing runs until a separate
  // account has been connected and confirmed by the broker.
  if (action === 'start') {
    const row = await myChallenge(svc, user, body);
    if (!row) return Response.json({ ok: false, error: 'That challenge is not on your account.' }, { status: 403 });
    if (['passed', 'failed', 'ended'].includes(String(row.status))) {
      return Response.json({ ok: false, code: 'closed', error: 'This challenge is closed.' }, { status: 200 });
    }
    if (row.connection_status !== 'connected') {
      return Response.json(
        {
          ok: false,
          code: 'not_connected',
          error:
            row.connection_status === 'error'
              ? 'Your challenge account is not connected right now — reconnect it above before starting.'
              : 'Connect your separate challenge account first.',
        },
        { status: 200 },
      );
    }
    if (row.status === 'in_progress') return Response.json({ ok: true, challenge: summaryOf(row) });
    const win = monthWindow(row.month);
    const patch: any = {
      status: 'in_progress',
      starts_at: row.starts_at || win?.starts_at || null,
      ends_at: row.ends_at || win?.ends_at || null,
      audit: [...(Array.isArray(row.audit) ? row.audit : []), auditLine(user, 'started', 'status', row.status, 'in_progress')].slice(-60),
    };
    const saved = await svc.entities.Challenge.update(row.id, patch);
    await tellOwner(
      svc,
      `10x Challenge started\n${row.owner_name || ''} (${row.owner_email || ''})\nLogin ••••${String(row.mt5_login || '').slice(-4)} · ${row.mt5_server || ''}\nMonth ${row.month}`,
    ).catch(() => null);
    return Response.json({ ok: true, challenge: summaryOf(saved || { ...row, ...patch }) });
  }

  // THE MEMBER'S OWN LANDING READ.
  //
  // The challenge account's live figures, read from THAT account only — never
  // the member's copy-trading account and never another member's challenge. The
  // session the connect flow opened is reused; only a session the broker has
  // dropped is reopened, and nothing here places, changes or closes a trade.
  if (action === 'account') {
    const row = await myChallenge(svc, user, body);
    if (!row) return Response.json({ ok: false, error: 'That challenge is not on your account.' }, { status: 403 });
    if (row.connection_status !== 'connected') {
      return Response.json({
        ok: false,
        code: 'not_connected',
        disconnected: true,
        error:
          row.connection_status === 'error'
            ? row.connection_note || 'This challenge account is not connected right now.'
            : 'Connect your challenge account to see its figures.',
        challenge: summaryOf(row),
      });
    }

    const encKey = process.env.MT_ACCESS_ENC_KEY;
    if (!encKey) return Response.json({ ok: false, error: 'Reading this account is not available right now.' }, { status: 500 });
    const password = row.mt5_password ? await decryptText(await deriveKey(encKey), row.mt5_password).catch(() => '') : '';
    if (!password) {
      return Response.json({
        ok: false,
        disconnected: true,
        error: 'We could not read the stored details — please enter them again.',
        challenge: summaryOf(row),
      });
    }

    let sessionId = String(row.fx_session_id || '');
    let brokerDown = '';
    if (sessionId) {
      try {
        await fxSessionFetch(sessionId, 'account', { retries: 0 });
      } catch (e: any) {
        // Only a 404 says the session is dead; anything else is the broker being
        // unavailable, which is never a reason to open a second session.
        if (e?.status === 404) sessionId = '';
        else brokerDown = 'The broker is not answering for this account right now.';
      }
    }
    if (!sessionId && !brokerDown) {
      try {
        const opened = await openSessionForConnect({
          server: row.mt5_server,
          login: row.mt5_login,
          password,
          base44,
        });
        sessionId = opened.sessionId;
        await svc.entities.Challenge.update(row.id, { fx_session_id: sessionId }).catch(() => null);
      } catch (e: any) {
        const note = String(
          connectRefusal({ server: row.mt5_server, login: row.mt5_login, error: e?.cause || e }) ||
            'The challenge account could not be reached just now.',
        ).slice(0, 300);
        await svc.entities.Challenge
          .update(row.id, { connection_status: 'error', connection_note: note })
          .catch(() => null);
        return Response.json({
          ok: false,
          disconnected: true,
          error: note,
          challenge: summaryOf({ ...row, connection_status: 'error', connection_note: note }),
        });
      }
    }
    if (!sessionId) {
      return Response.json({ ok: false, disconnected: true, error: brokerDown, challenge: summaryOf(row) });
    }

    const [acctP, histP, posP] = await Promise.all([
      fxSessionFetch(sessionId, 'account', { retries: 1 }).catch(() => null),
      fxSessionFetch(sessionId, 'history', { retries: 1 }).catch(() => null),
      fxSessionFetch(sessionId, 'positions', { retries: 1 }).catch(() => null),
    ]);
    const acct = acctP?.data || acctP || null;
    const deals = histP?.data?.history ?? histP?.data?.deals ?? histP?.history ?? histP?.deals;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    if (!acct || !Array.isArray(deals)) {
      return Response.json({
        ok: false,
        disconnected: true,
        error: 'The challenge account could not be read just now — try again in a moment.',
        challenge: summaryOf(row),
      });
    }

    const balance = num(acct.balance);
    const equity = num(acct.equity);
    const { stats, open, trades } = computeAccountStats({
      deals,
      positions: posP?.data?.positions ?? null,
      balance,
      currency: acct.currency || row.currency || null,
    });
    const starting = typeof row.starting_balance === 'number' ? row.starting_balance : balance;
    const multiple = row.target_multiple ?? 10;
    const patch: any = {
      balance,
      equity,
      floating_pnl: stats.floating_pnl,
      margin: num(acct.margin),
      free_margin: num(acct.free_margin),
      margin_level: num(acct.margin_level),
      currency: acct.currency || row.currency || null,
      open_positions: open,
      high_water_balance: Math.max(row.high_water_balance ?? starting ?? 0, balance ?? 0),
      low_water_equity: Math.min(row.low_water_equity ?? equity ?? 0, equity ?? 0),
      starting_balance: starting,
      target_balance:
        row.target_balance ?? (typeof starting === 'number' ? Math.round(starting * multiple * 100) / 100 : null),
      connection_status: 'connected',
      connection_note: '',
      synced_at: new Date().toISOString(),
    };
    await svc.entities.Challenge.update(row.id, patch).catch(() => null);

    return Response.json({
      ok: true,
      connected: true,
      login_masked: row.mt5_login ? `••••${String(row.mt5_login).slice(-4)}` : '',
      server: row.mt5_server || '',
      currency: patch.currency,
      balance,
      equity,
      floating_pnl: stats.floating_pnl,
      starting_balance: starting,
      target_balance: patch.target_balance,
      high_water_balance: patch.high_water_balance,
      low_water_equity: patch.low_water_equity,
      synced_at: patch.synced_at,
      stats,
      open,
      trades: trades.slice(0, 200),
    });
  }

  if (action === 'sync') {
    const who = await staff(svc, user);
    if (!who.owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const month = String(body.month || '');
    const page = await svc.entities.Challenge.filter(month ? { month } : {}, { sort: '-created_date', limit: 200 });
    const rows = page?.items ?? page ?? [];
    const out = [];
    for (const c of rows) {
      const account = c.account_ref ? await svc.entities.FxAccount.get(c.account_ref).catch(() => null) : null;
      const balance = typeof account?.balance === 'number' ? account.balance : c.balance;
      const equity = typeof account?.equity === 'number' ? account.equity : balance;
      const starting = typeof c.starting_balance === 'number' ? c.starting_balance : balance;
      const verdict = evaluate({ ...c, starting_balance: starting, balance, equity, now: Date.now() });
      const patch = {
        balance,
        equity,
        starting_balance: starting,
        high_water_balance: Math.max(c.high_water_balance ?? starting ?? 0, balance ?? 0),
        low_water_equity: Math.min(c.low_water_equity ?? equity ?? 0, equity ?? 0),
        connection_status: account ? (account.status === 'connected' ? 'connected' : account.status === 'blocked' ? 'blocked' : 'pending') : c.connection_status,
        synced_at: new Date().toISOString(),
      };
      if (verdict.changed) {
        patch.status = verdict.status;
        patch.result_reason = verdict.reason || '';
        patch.locked_at = new Date().toISOString();
        patch.final_balance = balance;
        patch.achieved_multiple = verdict.multiple;
      }
      await svc.entities.Challenge.update(c.id, patch);
      if (verdict.changed) {
        await tellOwner(svc, `10x Challenge ${verdict.status.toUpperCase()}\n${c.owner_name || ''} (${c.owner_email || ''})\nLogin ••••${String(c.mt5_login || '').slice(-4)} · ${c.mt5_server || ''}\nStart ${starting} → now ${balance} (${verdict.multiple ?? '—'}x)\n${verdict.reason || ''}`).catch(() => null);
      }
      out.push({ id: c.id, member: c.owner_name, status: patch.status || c.status, balance, starting });
    }
    return Response.json({ ok: true, synced: out.length, rows: out });
  }

  if (action === 'board') {
    const month = String(body.month || '');
    const flag = await svc.entities.OwnerSetting.filter({ key: 'challenge_leaderboard' }, { limit: 1 }).catch(() => null);
    const setting = (flag?.items ?? flag ?? [])[0];
    // The switch lives on its own OwnerSetting record (key: challenge_leaderboard);
    // absent means the leaderboard is on.
    const off = setting?.show_stocks === false;
    const who = await staff(svc, user);
    if (off && !who.owner && !who.groups.length) return Response.json({ ok: true, on: false, rows: [] });
    const page = await svc.entities.Challenge.filter(month ? { month } : {}, { sort: '-created_date', limit: 300 });
    // A LIVE ranking only ranks challenges that are still running, or that have
    // passed. A month whose every challenge finished without passing — a month
    // the desk called off — has no live ranking at all, so the section is not
    // drawn anywhere. Nothing is deleted: the month's records stay exactly as
    // they are and still read as history.
    const live = (page?.items ?? page ?? []).filter((c) => c.status !== 'failed' && c.status !== 'ended');
    if (!live.length) return Response.json({ ok: true, on: false, month, rows: [], me: null });
    const rows = live
      .filter((c) => who.owner || (c.group_id && who.groups.includes(c.group_id)))
      .map((c) => {
        const full = who.owner || who.groups.length > 0;
        const name = String(c.owner_name || '');
        const first = name.split(' ')[0] || 'Member';
        const initial = (name.split(' ')[1] || '').slice(0, 1);
        const multiple = typeof c.balance === 'number' && c.starting_balance > 0 ? Math.round((c.balance / c.starting_balance) * 100) / 100 : null;
        return {
          id: c.id,
          name: full ? name || c.owner_email : `${first} ${initial}`.trim(),
          email: full ? c.owner_email || '' : undefined,
          group: full ? c.group_id || '' : undefined,
          status: c.status,
          multiple,
          me: c.owner_user_id === user.id,
          locked: ['passed', 'failed', 'ended'].includes(c.status),
        };
      })
      .filter((r) => r.multiple != null)
      .sort((a, b) => b.multiple - a.multiple)
      .map((r, i) => ({ ...r, rank: i + 1 }));
    const mine = rows.find((r) => r.me) || null;
    return Response.json({ ok: true, on: true, month, rows, me: mine });
  }

  // The owner's (and the member's group admin's) list: every challenge of the
  // month with the figures the Control panel shows, scoped to their own group.
  if (action === 'adminList') {
    const who = await staff(svc, user);
    if (!who.owner && !who.groups.length) return Response.json({ ok: false, error: 'Staff only.' }, { status: 403 });
    const month = String(body.month || new Date().toISOString().slice(0, 7));
    const page = await svc.entities.Challenge.filter(MONTH.test(month) ? { month } : {}, { sort: '-created_date', limit: 300 });
    const rows = (page?.items ?? page ?? [])
      .filter((c) => who.owner || (c.group_id && who.groups.includes(c.group_id)))
      .map((c) => {
        const multiple = typeof c.balance === 'number' && c.starting_balance > 0 ? Math.round((c.balance / c.starting_balance) * 100) / 100 : null;
        const floor = typeof c.starting_balance === 'number' && typeof c.max_drawdown_pct === 'number' ? c.starting_balance * (1 - c.max_drawdown_pct / 100) : null;
        // On the balance: the bonus credit inside equity never counts here.
        const drawdown = floor != null && typeof c.balance === 'number' ? Math.max(0, Math.round(((floor - c.balance) / floor) * 10000) / 100) : null;
        return {
          id: c.id,
          month: c.month,
          name: c.owner_name || '',
          email: c.owner_email || '',
          group: c.group_id || '',
          starting_balance: c.starting_balance ?? null,
          balance: c.balance ?? null,
          equity: c.equity ?? null,
          multiple,
          status: c.status,
          drawdown,
          open_trades: Array.isArray(c.open_positions) ? c.open_positions.length : 0,
          synced_at: c.synced_at || null,
          locked: ['passed', 'failed', 'ended'].includes(c.status),
          result_reason: c.result_reason || '',
          target_balance: c.target_balance ?? null,
          target_multiple: c.target_multiple ?? 10,
          max_drawdown_pct: c.max_drawdown_pct ?? null,
          account_ref: c.account_ref || null,
          copying: c.copying === true,
          connection_status: c.connection_status || 'not_connected',
          mt5_login: c.mt5_login ? `••••${String(c.mt5_login).slice(-4)}` : '',
          audit: Array.isArray(c.audit) ? c.audit.slice(-20).reverse() : [],
        };
      });
    return Response.json({ ok: true, month, owner: who.owner, rows });
  }

  if (action === 'ownerUpdate') {
    const who = await staff(svc, user);
    if (!who.owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const id = String(body.id || '');
    if (!id) return Response.json({ ok: false, error: 'Which challenge?' }, { status: 400 });
    const row = await svc.entities.Challenge.get(id).catch(() => null);
    if (!row) return Response.json({ ok: false, error: 'That challenge no longer exists.' }, { status: 404 });

    const patch = {};
    const audit = Array.isArray(row.audit) ? [...row.audit] : [];
    const put = (field, value) => {
      if (value === undefined) return;
      const from = row[field] === undefined ? null : row[field];
      if (from === value) return;
      patch[field] = value;
      audit.push(auditLine(user, 'changed', field, from, value, body.note));
    };

    const next = body.patch || {};
    if (next.target_balance !== undefined) put('target_balance', next.target_balance == null ? null : Number(next.target_balance));
    if (next.max_drawdown_pct !== undefined) put('max_drawdown_pct', next.max_drawdown_pct == null || next.max_drawdown_pct === '' ? null : Number(next.max_drawdown_pct));
    if (next.starting_balance !== undefined) put('starting_balance', Number(next.starting_balance));
    if (next.account_ref !== undefined) put('account_ref', next.account_ref || null);
    if (next.ends_at !== undefined) put('ends_at', next.ends_at || null);
    if (next.copying !== undefined) put('copying', next.copying === true);

    // End or void: the result locks as "ended", with the owner's own sentence.
    if (body.op === 'end' || body.op === 'void') {
      const reason = body.op === 'void' ? 'Voided by the owner' : 'Ended by the owner';
      patch.status = 'ended';
      patch.result_reason = reason;
      patch.locked_at = new Date().toISOString();
      patch.final_balance = typeof row.balance === 'number' ? row.balance : null;
      audit.push(auditLine(user, body.op, 'status', row.status, 'ended', reason));
    }

    if (!Object.keys(patch).length) return Response.json({ ok: true, changed: 0, challenge: row });
    patch.audit = audit.slice(-60);
    const saved = await svc.entities.Challenge.update(id, patch);
    return Response.json({ ok: true, changed: Object.keys(patch).length - 1, challenge: saved || { ...row, ...patch } });
  }

  if (action === 'reopen') {
    const who = await staff(svc, user);
    if (!who.owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const row = await svc.entities.Challenge.get(String(body.id || '')).catch(() => null);
    if (!row) return Response.json({ ok: false, error: 'That challenge no longer exists.' }, { status: 404 });
    const audit = Array.isArray(row.audit) ? [...row.audit] : [];
    audit.push(auditLine(user, 'reopened', 'status', row.status, 'in_progress', body.note || row.result_reason || ''));
    const patch = {
      status: typeof row.starting_balance === 'number' ? 'in_progress' : 'not_started',
      result_reason: '',
      locked_at: null,
      final_balance: null,
      achieved_multiple: null,
      audit: audit.slice(-60),
    };
    const saved = await svc.entities.Challenge.update(row.id, patch);
    return Response.json({ ok: true, challenge: saved || { ...row, ...patch } });
  }

  // Mark the whole month failed: every unfinished challenge of that month is
  // locked into history as failed, with the owner's sentence and an audit line.
  // A result that is already locked is never touched — reopen is the only way a
  // lock moves.
  if (action === 'monthFail') {
    const who = await staff(svc, user);
    if (!who.owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const month = String(body.month || new Date().toISOString().slice(0, 7));
    if (!MONTH.test(month)) return Response.json({ ok: false, error: 'Pick the month.' }, { status: 400 });

    const page = await svc.entities.Challenge.filter({ month }, { limit: 300 });
    const rows = page?.items ?? page ?? [];
    const nowIso = new Date().toISOString();
    const reason = body.note ? String(body.note) : 'Marked failed by the owner';
    let locked = 0;
    for (const row of rows) {
      if (row.locked_at) continue;
      if (row.status !== 'in_progress' && row.status !== 'not_started') continue;
      const audit = Array.isArray(row.audit) ? [...row.audit] : [];
      audit.push(auditLine(user, 'failed', 'status', row.status, 'failed', reason));
      const start = Number(row.starting_balance);
      const balance = Number(row.balance);
      await svc.entities.Challenge.update(row.id, {
        status: 'failed',
        result_reason: reason,
        locked_at: nowIso,
        final_balance: Number.isFinite(balance) ? balance : null,
        achieved_multiple: start > 0 && Number.isFinite(balance) ? Math.round((balance / start) * 100) / 100 : null,
        audit: audit.slice(-60),
      });
      locked += 1;
    }
    return Response.json({ ok: true, month, locked });
  }

  if (action === 'monthStart') {
    const who = await staff(svc, user);
    if (!who.owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const month = String(body.month || new Date().toISOString().slice(0, 7));
    if (!MONTH.test(month)) return Response.json({ ok: false, error: 'Pick the month.' }, { status: 400 });
    const win = monthWindow(month);
    const page = await svc.entities.Challenge.filter({ month }, { limit: 300 });
    const rows = page?.items ?? page ?? [];
    let stamped = 0;
    for (const c of rows) {
      if (c.starts_at && c.ends_at) continue;
      await svc.entities.Challenge.update(c.id, { starts_at: win.starts_at, ends_at: win.ends_at });
      stamped += 1;
    }
    return Response.json({ ok: true, month, window: win, stamped, open: rows.length > 0 });
  }

  if (action === 'monthEnd') {
    const who = await staff(svc, user);
    if (!who.owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const now = Date.now();
    const month = String(body.month || previousMonth(now));
    if (!MONTH.test(month)) return Response.json({ ok: false, error: 'Pick the month.' }, { status: 400 });

    // One run per month, whatever calls it: the marker is claimed first.
    const cacheKey = 'challenge_monthend';
    const cachedRes = await svc.entities.RuntimeCache.filter({ key: cacheKey }, { limit: 1 }).catch(() => null);
    const cachedRow = (cachedRes?.items ?? cachedRes ?? [])[0];
    let done = {};
    try {
      done = cachedRow?.payload ? JSON.parse(cachedRow.payload) : {};
    } catch {
      done = {};
    }
    if (done?.[month]?.at) {
      return Response.json({ ok: true, month, alreadyDone: true, changed: 0, summary: done[month] });
    }

    const page = await svc.entities.Challenge.filter({ month }, { sort: 'created_date', limit: 300 });
    const rows = page?.items ?? page ?? [];
    const plan = planMonthEnd(rows, month, now);
    const names = { passed: [] as string[], failed: [] as string[], ended: [] as string[] };
    for (const lock of plan.locks) {
      const row = rows.find((r) => r.id === lock.id);
      const audit = Array.isArray(row?.audit) ? [...row.audit] : [];
      audit.push(auditLine({ id: 'system', email: 'month-end' }, 'month_end', 'status', row?.status, lock.status, lock.reason));
      await svc.entities.Challenge.update(lock.id, {
        status: lock.status,
        result_reason: lock.reason,
        locked_at: new Date().toISOString(),
        final_balance: lock.final_balance,
        achieved_multiple: lock.multiple,
        audit: audit.slice(-60),
      });
      const label = `${row?.owner_name || 'Member'}${row?.owner_email ? ` (${row.owner_email})` : ''}`;
      if (lock.status === 'passed') names.passed.push(label);
      else if (lock.status === 'failed') names.failed.push(label);
      else names.ended.push(label);
    }

    const summary = {
      at: new Date().toISOString(),
      month,
      passed: names.passed.length,
      failed: names.failed.length,
      ended: names.ended.length,
      leftAlone: plan.untouched,
      couldNotRun: plan.skipped,
    };
    done[month] = summary;
    const payload = JSON.stringify(done);
    if (cachedRow) await svc.entities.RuntimeCache.update(cachedRow.id, { key: cacheKey, payload, saved_at: new Date().toISOString() });
    else await svc.entities.RuntimeCache.create({ key: cacheKey, payload, saved_at: new Date().toISOString() });

    if (plan.locks.length) {
      const list = (arr) => (arr.length ? arr.join(', ') : 'none');
      await tellOwner(
        svc,
        `10x Challenge — ${month} closed\nPassed ${summary.passed}: ${list(names.passed)}\nFailed ${summary.failed}: ${list(names.failed)}\nEnded ${summary.ended}: ${list(names.ended)}`,
      ).catch(() => null);
    }
    return Response.json({ ok: true, month, changed: plan.locks.length, summary });
  }

  return Response.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
}