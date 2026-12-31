import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { signalVisible, groupAccess } from '../../shared/signals/access.ts';

// The interactive desk's feed: the channel messages of the last two days, each with what it asks for and the
// signal it belongs to. Read only. Messages that were themselves signals are left out (the board shows those).
// A message that links to a signal is shown only to members who may see that signal. Plain chatter is shown only
// for chats that have posted a signal in the last 30 days, so a private group's talk never reaches the desk.
const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);
const DAY = 86_400_000;

export default async function (req: Request) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    const svc = base44.asServiceRole;
    const access = await groupAccess(svc, user);

    const msgs = rowsOf(await svc.entities.DeskMessage.list({ sort: '-created_date', limit: 150 }).catch(() => null))
      .filter((m: any) => !m.is_signal && Date.now() - Date.parse(m.posted_at || m.created_date || '') < 2 * DAY);

    const signalIds = [...new Set(msgs.map((m: any) => m.signal_id).filter(Boolean))] as string[];
    const sigs = new Map<string, any>();
    await Promise.all(signalIds.slice(0, 40).map(async (id) => {
      const s = await svc.entities.Signal.get(id).catch(() => null);
      if (s) sigs.set(id, s);
    }));

    const recentSignals = rowsOf(await svc.entities.Signal.list({ sort: '-created_date', limit: 200 }).catch(() => null))
      .filter((s: any) => Date.now() - Date.parse(s.created_date || '') < 30 * DAY);
    const signalChats = new Set(recentSignals.map((s: any) => String(s.origin_chat_id || '')).filter(Boolean));

    const names = new Map<string, string>(
      rowsOf(await svc.entities.SignalChannel.filter({}, { limit: 50 }).catch(() => null)).map((c: any) => [String(c.chat_id || ''), String(c.name || '').trim()] as [string, string]),
    );
    const traderOf = (chat: any) => names.get(String(chat || '')) || 'Desk';
    const out: any[] = [];
    for (const m of msgs) {
      const s = m.signal_id ? sigs.get(String(m.signal_id)) : null;
      if (m.signal_id && !s) continue;
      if (s && !signalVisible(s, access, user.id)) continue;
      const chatter = Array.isArray(m.kinds) && m.kinds.length === 1 && m.kinds[0] === 'chatter';
      if (!s && chatter && !signalChats.has(String(m.chat_id))) continue;
      out.push({
        id: m.id,
        at: m.posted_at || m.created_date,
        text: m.text,
        kinds: m.kinds || [],
        tps: m.tps || [],
        price: m.price ?? null,
        pips: m.pips ?? null,
        conditional: !!m.conditional,
        link: m.link || '',
        trader: traderOf(s ? s.origin_chat_id || m.chat_id : m.chat_id),
        signal: s ? { id: s.id, pair: s.pair, symbol: s.broker_symbol || s.pair, direction: String(s.direction || '').toLowerCase(), status: s.status } : null,
      });
      if (out.length >= 60) break;
    }
    return Response.json({ ok: true, messages: out });
  } catch (e: any) {
    return Response.json({ error: e?.message || 'Desk feed failed' }, { status: 500 });
  }
}
