import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
import { tgFormatSignal, tgSend } from '../../shared/telegram/send.ts';
import { tickedChannels } from '../../shared/signals/access.ts';

// Telegram fan-out for desk signals, channel-based. Called by the "Signal
// Telegram Fanout" workflow whenever a Signal is created, and by the admin
// config UI (test message).
//
// A signal is stamped with the channel (Telegram chat) it came from. Every
// group that has that channel ticked receives it: broadcast to the group's
// own Telegram chat (unless the signal originated there) and DM'd to its
// approved members who connected their Telegram, honouring the group admin's
// per-signal client selection (allowed_clients; empty means all).
//
// An unassigned signal (a chat with no channel mapping) is owner-only and
// fans out to nobody. A signal born inside a group's own channel is not
// echoed back into it.

async function listAllUsers(svc) {
  const allUsers = await svc.entities.User.list();
  return Array.isArray(allUsers) ? allUsers : allUsers.items || [];
}

export default async function (req) {
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me();
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

  const body = await req.json().catch(() => ({}));
  const token = secrets.get('TELEGRAM_BOT_TOKEN');
  if (!token) return Response.json({ error: 'TELEGRAM_BOT_TOKEN not configured' }, { status: 500 });

  const cfgItems = await base44.asServiceRole.entities.TelegramConfig.filter(
    { config_key: 'main' },
    { limit: 1 }
  );
  const cfg = cfgItems.items[0] || {};
  const results = [];
  const sent = new Set();
  const sendOnce = async (chatId, label, text) => {
    if (!chatId || sent.has(String(chatId))) return null;
    sent.add(String(chatId));
    const r = await tgSend(token, chatId, text);
    results.push({ target: label, chat: String(chatId), ...r });
    return r;
  };

  // Admin test send from the config panel: goes ONLY to the requesting
  // admin's own linked Telegram — never to the channel or to members.
  if (body.test === true) {
    const text = '\u{1F9EA} The System — test alert. Telegram signal delivery is working.';
    if (user.telegram_chat_id) {
      await sendOnce(user.telegram_chat_id, 'admin_dm', text);
    } else {
      results.push({ target: 'admin_dm', ok: false, description: 'Your account is not linked to Telegram yet — connect it in Personal Settings first.' });
    }
    return Response.json({ ok: results.every((r) => r.ok), results });
  }

  if (!body.signal_id) return Response.json({ error: 'signal_id is required' }, { status: 400 });
  const svc = base44.asServiceRole;
  const sigItems = await svc.entities.Signal.filter({ id: body.signal_id }, { limit: 1 });
  const signal = sigItems.items[0];
  // A signal deleted before its fan-out ran: skip cleanly, nothing is sent —
  // this is what cancels a pending fan-out on delete.
  if (!signal) return Response.json({ ok: true, skipped: 'signal_deleted' });

  // Unassigned signals are owner-only — no fan-out at all.
  const channel = String(signal.channel || '');
  if (!channel) {
    return Response.json({ ok: true, fanout: 'skipped_unassigned', results: [] });
  }

  const text = tgFormatSignal(signal);

  // Every group whose ticks include this channel receives the signal.
  const groupsPage = await svc.entities.Group.filter({}, { limit: 100 });
  const targets = (groupsPage.items || []).filter((g) =>
    tickedChannels(g).includes(channel)
  );

  const allowed = Array.isArray(signal.allowed_clients)
    ? signal.allowed_clients.filter(Boolean).map(String)
    : [];
  const origin = signal.origin_chat_id ? String(signal.origin_chat_id) : null;

  for (const group of targets) {
    if (cfg.channel_enabled !== false && group.telegram_chat_id) {
      if (origin !== String(group.telegram_chat_id)) {
        await sendOnce(group.telegram_chat_id, `channel:${group.name}`, text);
      }
    }
    if (cfg.dm_enabled !== false) {
      const reqs = await svc.entities.MTAccessRequest.filter(
        { group_id: group.id, status: 'approved' },
        { limit: 1000 }
      );
      let memberIds = (reqs.items || []).map((r) => r.user_id).filter(Boolean);
      if (allowed.length) memberIds = memberIds.filter((uid) => allowed.includes(String(uid)));
      const members = (await listAllUsers(svc)).filter(
        (m) => memberIds.includes(m.id) && m.telegram_chat_id
      );
      for (const m of members) {
        await sendOnce(m.telegram_chat_id, `dm:${group.name}`, text);
      }
    }
  }

  if (cfg.id) {
    try {
      await svc.entities.TelegramConfig.update(cfg.id, {
        last_broadcast_at: new Date().toISOString(),
      });
    } catch {
      // non-blocking bookkeeping
    }
  }

  return Response.json({
    ok: results.every((r) => r.ok),
    results,
    groups_reached: targets.map((g) => g.name),
  });
}