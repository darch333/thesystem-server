import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
import { memberGroupMap } from '../../shared/access/scope.ts';
import { readOwnerAlert, sendOwnerAlert } from '../../shared/telegram/ownerAlert.ts';

// A client reports a problem from their Personal Settings tab.
//
// The report is saved FIRST, by the client's own session, so it carries their
// created_by_id and only they (and the owner) can ever read it directly. The
// admin surfaces read it through supportReports, which scopes it server-side.
//
// The owner notification goes ONLY to the owner's personal Telegram chat. When
// no personal chat id is stored, nothing is sent to Telegram at all — the report
// is saved, shown in the Reports tab, and carries the note why no alert went
// out. There is no fallback to a channel, group, signal chat, client or group
// admin, and a negative (channel/group) id is refused before any send.

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const MAX_DESCRIPTION = 2000;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const description = String(body.description || '').trim();
    if (!description) return Response.json({ error: 'Please describe the problem.' }, { status: 400 });
    if (description.length > MAX_DESCRIPTION) {
      return Response.json({ error: `Please keep the description under ${MAX_DESCRIPTION} characters.` }, { status: 400 });
    }

    const svc = base44.asServiceRole;
    const groupOf = await memberGroupMap(svc, [user]);
    const groupId = groupOf[user.id] || null;
    let groupName = null;
    if (groupId) {
      const g = await svc.entities.Group.get(groupId).catch(() => null);
      groupName = g?.name || null;
    }

    // The device in plain words ("iPad Safari"), read from the user agent the
    // app sends. Anything it cannot recognise says so rather than guessing.
    const describeDevice = (d: any) => {
      const ua = String(d?.ua || '');
      if (!ua) return '';
      const kind = /iPad/.test(ua) || (/Macintosh/.test(ua) && /Mobile|Safari/.test(ua) && d?.touch)
        ? 'iPad'
        : /iPhone/.test(ua) ? 'iPhone'
        : /Android/.test(ua) ? 'Android'
        : /Macintosh/.test(ua) ? 'Mac'
        : /Windows/.test(ua) ? 'Windows'
        : /Linux/.test(ua) ? 'Linux' : 'Unknown device';
      const br = /CriOS/.test(ua) ? 'Chrome' : /FxiOS/.test(ua) ? 'Firefox' : /EdgiOS|Edg\//.test(ua) ? 'Edge'
        : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser';
      return `${kind} ${br}`;
    };
    // An account number never leaves the app in full: last four digits only.
    const maskAccount = (v: any) => {
      const s = String(v || '').replace(/\D/g, '');
      return s.length >= 4 ? `••••${s.slice(-4)}` : '';
    };
    const screenLine = [
      String(body?.device?.screen || ''),
      body?.device?.viewport ? `view ${body.device.viewport}` : '',
      String(body?.device?.orientation || ''),
      body?.device?.standalone ? 'installed' : '',
      body?.device?.fullscreen ? 'fullscreen' : '',
    ].filter(Boolean).join(' · ');

    const sentAt = new Date().toISOString();
    const report = await base44.entities.SupportReport.create({
      description,
      page_path: String(body.page_path || '').slice(0, 300),
      page_label: String(body.page_label || '').slice(0, 120),
      screenshot_uri: body.screenshot_uri ? String(body.screenshot_uri).slice(0, 600) : undefined,
      user_id: user.id,
      user_name: user.full_name || user.email || 'Client',
      user_email: user.email || '',
      group_id: groupId,
      group_name: groupName,
      // Read from the signed-in account and the device, never typed by the
      // member and never optional — so a report always says who sent it.
      reporter_role: user.role || 'user',
      device_label: describeDevice(body?.device),
      screen_label: String(body?.device?.screen || '') + (body?.device?.viewport ? ` (view ${body.device.viewport})` : '')
        + (body?.device?.orientation ? ` ${body.device.orientation}` : '')
        + (body?.device?.standalone ? ' · installed' : '')
        + (body?.device?.fullscreen ? ' · fullscreen' : ''),
      mt5_masked: maskAccount(body?.mt5_account),
      status: 'new',
      sent_at: sentAt,
      telegram_ok: false,
    });

    // Notify the owner's personal chat only — never allowed to lose the report,
    // and never sent anywhere else when that personal chat is missing.
    const token = secrets.get('TELEGRAM_BOT_TOKEN');
    const target = await readOwnerAlert(svc);
    let telegramOk = false;
    let telegramError = null;

    if (!target.chat) {
      telegramError = target.refused
        || 'No personal Telegram chat id is set for the owner, so nothing was sent to Telegram.';
    } else if (!token) {
      telegramError = 'TELEGRAM_BOT_TOKEN is not configured.';
    } else {
      const when = new Date(sentAt).toLocaleString('en-GB', {
        timeZone: 'Europe/Dublin',
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
      const lines = [
        '\u{1F6E0} <b>New problem report</b>',
        `<b>Client:</b> ${esc(user.full_name || user.email)}`,
        `<b>Email:</b> ${esc(user.email)}`,
        `<b>Group:</b> ${esc(groupName || 'No group')}`,
        `<b>Device:</b> ${esc(describeDevice(body?.device) || 'unknown')}`,
        `<b>Screen:</b> ${esc(screenLine || 'unknown')}`,
        `<b>MT5:</b> ${esc(maskAccount(body?.mt5_account) || 'not provided')}`,
        `<b>Page:</b> ${esc(body.page_label || body.page_path || '—')}${body.page_path ? ` (${esc(body.page_path)})` : ''}`,
        `<b>When:</b> ${esc(when)} (Dublin)`,
        '',
        esc(description),
      ];
      if (report?.screenshot_uri) lines.push('', 'A screenshot is attached in the Reports tab.');
      const res = await sendOwnerAlert(token, target.chat, lines.join('\n'));
      telegramOk = !!res.ok;
      if (!res.ok) telegramError = res.description || 'Telegram refused the message.';
    }

    try {
      await svc.entities.SupportReport.update(report.id, {
        telegram_ok: telegramOk,
        telegram_chat: target.chat || '',
        telegram_error: telegramOk ? '' : String(telegramError || ''),
      });
    } catch {
      // The report itself is saved; the delivery note is bookkeeping.
    }

    return Response.json({
      ok: true,
      report: {
        id: report.id,
        status: 'new',
        sent_at: sentAt,
        telegram_ok: telegramOk,
        telegram_chat: target.chat || null,
        telegram_via: target.via,
        telegram_error: telegramOk ? null : telegramError,
      },
    });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not send the report.' }, { status: 500 });
  }
}