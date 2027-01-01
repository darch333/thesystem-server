import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { vapidKeys } from '../../shared/push/vapid.ts';
import { sendWebPush } from '../../shared/push/webpush.ts';
import { prefsFor, savePrefs, rowsOf, deviceLabel } from '../../shared/push/store.ts';
import { publish, flushDigests, notifyChallengeTrade, messageFor, tradeAlertsFor, TRADE_KINDS } from '../../shared/push/events.ts';
import { sendSundayReset } from '../../shared/push/weekly.ts';
import { runNewsAlerts, sendNewsTest } from '../../shared/push/news.ts';
import { runEngagement } from '../../shared/push/engage.ts';
import { OWNER_USER_ID } from '../../shared/access/owner.ts';
import { fxGet } from '../../shared/fxrelayer/urls.ts';

// PUSH NOTIFICATIONS: ONE ENDPOINT FOR THE MEMBER'S OWN DEVICES, AND ONE FOR
// THE DESK'S EVENTS.
//
//   status / subscribe / unsubscribe / prefs / setPrefs / test   any signed-in member
//   log / flush / emit / challengeWatch                          the owner (admin), or a
//                                                                scheduled run
//
// Nothing here touches trading, sessions or the LIVE TESTING account: a
// challenge watch only reads positions through an account's own warm session,
// and a failed notification is a log line, never an error the caller sees.
const MONTH = /^\d{4}-\d{2}$/;

// Every switch the settings page draws, in one shape — the three desk types and
// the three trade alerts. A member with no row has them all on.
function prefsOut(prefs: any) {
  return {
    signals_desk: prefs.signals_desk,
    market_scanner: prefs.market_scanner,
    challenge_trades: prefs.challenge_trades,
    trade_breakeven: prefs.trade_breakeven,
    desk_updates: prefs.desk_updates,
    trade_targets: prefs.trade_targets,
    trade_stop_risk: prefs.trade_stop_risk,
    news_alerts: prefs.news_alerts === true,
    news_currencies: prefs.news_currencies || [],
    news_lead_min: prefs.news_lead_min || 15,
  };
}

function shape(sub: any) {
  return {
    endpoint: sub.endpoint,
    device: sub.device_label || '',
    active: sub.active !== false,
    at: sub.enabled_at || sub.created_date || null,
  };
}

export default async function (req: Request): Promise<Response> {
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me().catch(() => null);
  if (!user) return Response.json({ ok: false, error: 'Please sign in again.' }, { status: 403 });
  const svc = base44.asServiceRole;
  const body = await req.json().catch(() => ({}));
  const action = String(body?.action || 'status');
  const owner = user.role === 'admin';

  // ── what the settings page needs to draw itself ───────────────────────────
  if (action === 'status') {
    const [{ publicKey }, prefs, page] = await Promise.all([
      Promise.resolve(vapidKeys()),
      prefsFor(svc, user.id),
      svc.entities.PushSubscription.filter({ owner_user_id: user.id }, { limit: 20, sort: '-created_date' }).catch(() => null),
    ]);
    const devices = rowsOf(page);
    return Response.json({
      ok: true,
      publicKey,
      prefs: prefsOut(prefs),
      devices: devices.map(shape),
      active_devices: devices.filter((d: any) => d.active !== false).length,
    });
  }

  // ── this device says yes: store it against this member only ───────────────
  if (action === 'subscribe') {
    const sub = body?.subscription || {};
    const endpoint = String(sub.endpoint || '');
    const p256dh = String(sub?.keys?.p256dh || '');
    const auth = String(sub?.keys?.auth || '');
    if (!endpoint || !p256dh || !auth) {
      return Response.json({ ok: false, error: 'That device did not send a usable subscription.' }, { status: 400 });
    }
    const now = new Date().toISOString();
    const label = String(body?.device_label || '').slice(0, 60) || deviceLabel(String(req.headers.get('user-agent') || ''));

    // A device that previously belonged to someone else is taken over, not left
    // pointing at the person who signed out of it.
    const same = rowsOf(await svc.entities.PushSubscription.filter({ endpoint }, { limit: 10 }).catch(() => null));
    const foreign = same.filter((s: any) => String(s.owner_user_id) !== String(user.id));
    if (foreign.length) {
      await svc.entities.PushSubscription
        .bulkUpdate(foreign.map((s: any) => ({ id: s.id, owner_user_id: user.id, active: false, invalid_reason: 'signed_out', invalid_at: now })))
        .catch(() => null);
    }
    const mine = same.find((s: any) => String(s.owner_user_id) === String(user.id));
    const saved = mine
      ? await svc.entities.PushSubscription.update(mine.id, {
          endpoint,
          p256dh,
          auth,
          device_label: label,
          platform: String(body?.platform || '').slice(0, 40),
          active: true,
          invalid_at: null,
          invalid_reason: '',
          enabled_at: now,
          fail_count: 0,
        })
      : await svc.entities.PushSubscription.create({
          owner_user_id: user.id,
          endpoint,
          p256dh,
          auth,
          device_label: label,
          platform: String(body?.platform || '').slice(0, 40),
          active: true,
          enabled_at: now,
        });
    const prefs = await prefsFor(svc, user.id);
    if (!prefs.has_row) await savePrefs(svc, user.id, {});
    return Response.json({ ok: true, device: shape(saved || { endpoint, device_label: label, active: true }) });
  }

  // ── this device says no, or the member signed out on it ───────────────────
  if (action === 'unsubscribe') {
    const endpoint = String(body?.endpoint || '');
    const reason = String(body?.reason || 'turned_off').slice(0, 40);
    const page = await svc.entities.PushSubscription
      .filter(endpoint ? { owner_user_id: user.id, endpoint } : { owner_user_id: user.id, active: true }, { limit: 20 })
      .catch(() => null);
    const rows = rowsOf(page);
    if (rows.length) {
      await svc.entities.PushSubscription
        .bulkUpdate(rows.map((r: any) => ({ id: r.id, active: false, invalid_reason: reason, invalid_at: new Date().toISOString() })))
        .catch(() => null);
    }
    return Response.json({ ok: true, stopped: rows.length });
  }

  if (action === 'prefs') {
    const prefs = await prefsFor(svc, user.id);
    return Response.json({ ok: true, prefs: prefsOut(prefs) });
  }

  if (action === 'setPrefs') {
    const saved: any = await savePrefs(svc, user.id, body?.prefs || {});
    const prefs = await prefsFor(svc, user.id);
    return Response.json({ ok: true, saved: Boolean(saved), prefs: prefsOut(prefs) });
  }

  // A notification to the caller's own devices only — never to anyone else's.
  if (action === 'test') {
    const page = await svc.entities.PushSubscription
      .filter({ owner_user_id: user.id, active: true }, { limit: 20 })
      .catch(() => null);
    const subs = rowsOf(page);
    if (!subs.length) return Response.json({ ok: false, error: 'No device of yours is enabled yet.' }, { status: 200 });
    const results = [];
    for (const sub of subs.slice(0, 6)) {
      results.push(
        await sendWebPush(
          { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
          { title: 'Notifications are on', body: 'This device will now get The System alerts.', url: '/dashboard?section=settings', tag: 'selftest' },
          { ttl: 300 },
        ),
      );
    }
    const ok = results.filter((r: any) => r.ok).length;
    return Response.json({ ok: ok > 0, delivered: ok, devices: subs.length, results: results.map((r: any) => ({ ok: r.ok, status: r.status, error: r.error })) });
  }

  // ── the Sunday reset ──────────────────────────────────────────────────────
  // sundayReset     the owner's own account only — the test, which leaves the
  //                 weekly claim untouched so Sunday's real run still reaches them.
  // sundayResetAll  every member with a live device, at most once per Sunday.
  if (action === 'sundayReset') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    return Response.json(await sendSundayReset(svc, { onlyUserId: OWNER_USER_ID }));
  }

  if (action === 'sundayResetAll') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    return Response.json(await sendSundayReset(svc, {}));
  }

  // ── the engagement pushes (motivation, come-back, desk doing well) ────────
  // engage      the scheduled pass: every member with a live device, at most one a day. body.dry_run counts only.
  // engageTest  the owner's own devices only, one of each kind on request (body.kind), no claim written.
  if (action === 'engage') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    return Response.json(await runEngagement(svc, { dryRun: body?.dry_run === true }));
  }
  if (action === 'engageTest') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const kind = ['comeback', 'desk', 'quote'].includes(body?.kind) ? body.kind : 'quote';
    return Response.json(await runEngagement(svc, { onlyUserId: OWNER_USER_ID, force: kind }));
  }

  // ── the owner's view: what has actually been sent, and what failed ────────
  if (action === 'log') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const page = await svc.entities.RepairLog
      .filter({ timeframe: 'PUSH' }, { limit: 40, sort: '-created_date' })
      .catch(() => null);
    return Response.json({
      ok: true,
      lines: rowsOf(page).map((r: any) => ({
        at: r.created_date || null,
        reason: r.reason || '',
        instrument: r.symbol || '',
        detail: r.old_value || null,
      })),
    });
  }

  // ── economic-news alerts ──────────────────────────────────────────────────
  // newsAlerts  the scheduled pass (owner or a scheduled run): reads the shared calendar and sends each opted-in
  //             member one push per high-impact event, a few minutes ahead. Read-only on every account.
  // newsTest    a sample to the caller's own devices only.
  if (action === 'newsAlerts') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    return Response.json(await runNewsAlerts(base44, svc, { dryRun: body?.dry_run === true }));
  }
  if (action === 'newsTest') {
    return Response.json(await sendNewsTest(svc, user.id));
  }

  // ── the scheduled passes ──────────────────────────────────────────────────
  if (action === 'flush') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const out = await flushDigests(svc);
    return Response.json(out);
  }

  // An event published by hand — the desk's own test, and the proof runs.
  if (action === 'emit') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const kind = String(body?.kind || '');
    const out = await publish(svc, {
      kind,
      eventId: String(body?.event_id || `${kind}:${Date.now()}`),
      instrument: body?.instrument,
      direction: body?.direction,
      detail: body?.detail,
      at: body?.at ? Date.parse(body.at) || Date.now() : Date.now(),
    });
    return Response.json({ ok: true, ...out, message: messageFor(kind, body || {}) });
  }

  // A trade appearing on any challenge account: read every linked account's
  // positions through its own warm stored session — no session is opened, no
  // order is touched — and announce each new ticket once.
  if (action === 'challengeWatch') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const month = MONTH.test(String(body?.month || '')) ? String(body.month) : '';
    const page = await svc.entities.Challenge
      .filter({ status: 'in_progress', ...(month ? { month } : {}) }, { limit: 100 })
      .catch(() => null);
    const rows = rowsOf(page).filter((c: any) => c.account_ref);
    const byAccount = new Map<string, any[]>();
    for (const c of rows) {
      const id = String(c.account_ref);
      if (!byAccount.has(id)) byAccount.set(id, []);
      byAccount.get(id)!.push(c);
    }
    const watched = [];
    let announced = 0;
    for (const [accountId, challenges] of byAccount) {
      try {
        const account = await svc.entities.FxAccount.get(accountId).catch(() => null);
        if (!account?.fx_session_id) {
          watched.push({ account: 'linked', note: 'no warm session to read' });
          continue;
        }
        const res = await fxGet(`/sessions/${encodeURIComponent(String(account.fx_session_id))}/positions`, {
          headers: { 'X-API-Key': String(process.env.FXRELAYER_API_KEY || '') },
          signal: AbortSignal.timeout(9000),
        });
        const payload = await res.json().catch(() => null);
        const positions = payload?.data?.positions;
        if (!Array.isArray(positions)) {
          watched.push({ account: 'linked', note: `positions read failed (${res.status})` });
          continue;
        }
        for (const p of positions) {
          const ticket = p?.ticket ?? p?.position ?? p?.id;
          if (ticket == null) continue;
          const out = await notifyChallengeTrade(svc, {
            ticket: String(ticket),
            symbol: p?.symbol,
            direction: /sell/i.test(String(p?.type || p?.direction || '')) ? 'sell' : 'buy',
            at: p?.open_time ? Date.parse(p.open_time) || Date.now() : Date.now(),
          });
          if (out && !out.duplicate && (out.sent || out.queued)) announced += 1;
        }
        watched.push({ account: 'linked', challenges: challenges.length, positions: positions.length });
      } catch (error: any) {
        watched.push({ account: 'linked', note: String(error?.message || error).slice(0, 80) });
      }
    }
    return Response.json({ ok: true, challenges: rows.length, accounts: byAccount.size, announced, watched });
  }

  // A sample of one trade alert, to the caller's OWN devices only. It is a test
  // message: nothing on any account is read, placed or changed.
  if (action === 'testAlert') {
    const kind = String(body?.kind || '');
    if (!TRADE_KINDS.includes(kind)) {
      return Response.json({ ok: false, error: 'Unknown alert type.' }, { status: 400 });
    }
    const page = await svc.entities.PushSubscription
      .filter({ owner_user_id: user.id, active: true }, { limit: 20 })
      .catch(() => null);
    const subs = rowsOf(page);
    if (!subs.length) return Response.json({ ok: false, error: 'No device of yours is enabled yet.' }, { status: 200 });
    const message = messageFor(kind, {
      instrument: 'XAUUSD',
      direction: 'buy',
      detail: kind === 'target' ? 'Target reached' : '',
    });
    const results = [];
    for (const sub of subs.slice(0, 6)) {
      results.push(
        await sendWebPush(
          { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
          { ...message, title: `${message.title} · test`, tag: `selftest:${kind}`, at: Date.now() },
          { ttl: 300 },
        ),
      );
    }
    const ok = results.filter((r: any) => r.ok).length;
    return Response.json({ ok: ok > 0, kind, delivered: ok, devices: subs.length });
  }

  // The trade-alert watch: reads the member's own open copied trades against the
  // cached quotes and raises the three reminders. A dry run counts the recipients
  // and sends nothing; a run for one member_id touches only that member. Nothing
  // here places an order, moves a stop or a target, or sends a Telegram message.
  if (action === 'tradeWatch') {
    if (!owner) return Response.json({ ok: false, error: 'Owner only.' }, { status: 403 });
    const dryRun = body?.dry_run === true || body?.dryRun === true;
    const only = String(body?.member_id || '');
    const out = await tradeAlertsFor(svc, { dryRun, userId: only });
    return Response.json(out);
  }

  return Response.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
}