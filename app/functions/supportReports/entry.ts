import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
import { resolveScope } from '../../shared/access/scope.ts';
import { writeAudit } from '../../shared/audit/log.ts';
import {
  readOwnerAlert,
  saveOwnerAlert,
  sendOwnerAlert,
  noteOwnerAlertResult,
} from '../../shared/telegram/ownerAlert.ts';

// Every report read and every status change, scoped on the server.
//
//  - the owner sees every report and may change any status
//  - a group admin sees only reports from clients in the group(s) they admin,
//    and may change only those
//  - a client sees only their own reports, and may not change a status
//
// Nothing here writes anything except a report's own status.

const STATUSES = ['new', 'looking_into_it', 'fixed'];

const shape = (r) => ({
  id: r.id,
  description: r.description || '',
  page_path: r.page_path || '',
  page_label: r.page_label || '',
  screenshot_uri: r.screenshot_uri || null,
  user_id: r.user_id || null,
  user_name: r.user_name || 'Client',
  user_email: r.user_email || '',
  group_id: r.group_id || null,
  group_name: r.group_name || null,
  status: STATUSES.includes(r.status) ? r.status : 'new',
  sent_at: r.sent_at || r.created_date || null,
  telegram_ok: !!r.telegram_ok,
  telegram_chat: r.telegram_chat || null,
  telegram_error: r.telegram_error || null,
});

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || 'list');
    const scope = await resolveScope(svc, user);

    // ── the app's private alert chat ────────────────────────────────────────
    // App-level configuration, so every admin reads and changes it — the owner
    // is an admin. A group lead never reaches it.
    const canAdmin = Boolean(scope.isAdmin);
    const alertInfo = async () => {
      const t = await readOwnerAlert(svc);
      return {
        chat: t.chat,
        source: t.source,
        refused: t.refused,
        test_at: t.record?.telegram_alert_test_at || null,
        last_error: t.record?.telegram_alert_last_error || null,
        warning: t.chat
          ? null
          : t.refused
          || 'No personal Telegram chat id is set, so problem-report alerts are not sent to Telegram at all — never to a channel, group or client.',
      };
    };

    if (action === 'owner_alert' || action === 'save_owner_alert' || action === 'test_owner_alert') {
      if (!canAdmin) return Response.json({ error: 'Forbidden' }, { status: 403 });

      if (action === 'save_owner_alert') {
        const before = await readOwnerAlert(svc);
        const saved = await saveOwnerAlert(svc, body.chat_id);
        if (!saved.ok) return Response.json({ error: saved.error }, { status: 400 });
        await writeAudit(svc, {
          actor: user,
          action: 'setting_change',
          targetType: 'setting',
          targetId: 'owner_alert_telegram',
          targetLabel: 'Private alert chat',
          before: { chat: before.chat || null },
          after: { chat: String(body.chat_id || '').trim() || null },
        });
        return Response.json({ ok: true, owner_alert: await alertInfo() });
      }

      if (action === 'test_owner_alert') {
        const t = await readOwnerAlert(svc);
        if (!t.chat) {
          return Response.json(
            { error: t.refused || 'No personal chat id is set, so there is no private chat to test.' },
            { status: 400 }
          );
        }
        const token = secrets.get('TELEGRAM_BOT_TOKEN');
        if (!token) return Response.json({ error: 'TELEGRAM_BOT_TOKEN is not configured.' }, { status: 500 });

        const when = new Date().toLocaleString('en-GB', {
          timeZone: 'Europe/Dublin',
          day: '2-digit',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        });
        const text = [
          '\u{1F6E0} <b>The System test alert</b>',
          'Problem-report alerts arrive only in this private chat.',
          `<b>Chat id:</b> ${t.chat}`,
          `<b>Sent:</b> ${when} (Dublin)`,
        ].join('\n');
        const res = await sendOwnerAlert(token, t.chat, text);
        await noteOwnerAlertResult(svc, { ok: !!res.ok, error: res.ok ? '' : res.description });
        if (!res.ok) {
          return Response.json(
            { error: `Telegram refused the test message: ${res.description || 'unknown error'}`, owner_alert: await alertInfo() },
            { status: 400 }
          );
        }
        return Response.json({ ok: true, tested_chat: t.chat, owner_alert: await alertInfo() });
      }

      return Response.json({ ok: true, owner_alert: await alertInfo() });
    }

    if (action === 'set_status') {
      const status = String(body.status || '');
      if (!STATUSES.includes(status)) return Response.json({ error: 'Unknown status' }, { status: 400 });
      const report = body.report_id
        ? await svc.entities.SupportReport.get(String(body.report_id)).catch(() => null)
        : null;
      if (!report) return Response.json({ error: 'Report not found' }, { status: 404 });

      const maySet =
        scope.canEditAll ||
        (scope.kind === 'group' && !!report.group_id && scope.groupIds.includes(report.group_id));
      if (!maySet) return Response.json({ error: 'Forbidden' }, { status: 403 });

      await svc.entities.SupportReport.update(report.id, { status });
      await writeAudit(svc, {
        actor: user,
        action: 'report_status',
        targetType: 'report',
        targetId: report.id,
        targetLabel: report.user_name || report.user_email || report.page_label || report.id,
        before: { status: report.status || null },
        after: { status },
      });
      return Response.json({ ok: true, id: report.id, status });
    }

    // ── list ────────────────────────────────────────────────────────────────
    // Every admin sees every report; a group lead their own group's; a client
    // only their own.
    const query = scope.seesAll
      ? {}
      : scope.kind === 'group'
      ? { group_id: { $in: scope.groupIds } }
      : { created_by_id: user.id };

    const page = await svc.entities.SupportReport
      .filter(query, { sort: '-sent_at', limit: 300 })
      .catch(() => ({ items: [] }));

    const reports = (page.items || []).map(shape);
    return Response.json({
      scope: scope.kind,
      owner_alert: canAdmin ? await alertInfo() : null,
      can_change_status: scope.canEditAll || scope.kind === 'group',
      counts: {
        total: reports.length,
        new: reports.filter((r) => r.status === 'new').length,
        looking_into_it: reports.filter((r) => r.status === 'looking_into_it').length,
        fixed: reports.filter((r) => r.status === 'fixed').length,
      },
      reports,
    });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not load reports' }, { status: 500 });
  }
}