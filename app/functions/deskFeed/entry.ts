import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { signalVisible, groupAccess } from '../../shared/signals/access.ts';
import { loadDeskNames, deskInfo } from '../../shared/desk/names.ts';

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

    const dn = await loadDeskNames(svc);
    const out: any[] = [];
    for (const m of msgs) {
      const s = m.signal_id ? sigs.get(String(m.signal_id)) : null;
      if (m.signal_id && !s) continue;
      if (s && !signalVisible(s, access, user.id)) continue;
      const chatter = Array.isArray(m.kinds) && m.kinds.length === 1 && m.kinds[0] === 'chatter';
      if (!s && chatter && !signalChats.has(String(m.chat_id))) continue;
      if (deskInfo(dn, s?.origin_chat_id || m.chat_id, s ? s.origin_thread_id : m.thread_id).hidden) continue;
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
        ...(() => { const d = deskInfo(dn, s?.origin_chat_id || m.chat_id, s ? s.origin_thread_id : m.thread_id); return { desk: d.key, trader: d.name, logo: d.logo, sub: d.sub }; })(),
        signal: s ? { id: s.id, pair: s.pair, symbol: s.broker_symbol || s.pair, direction: String(s.direction || '').toLowerCase(), status: s.status } : null,
      });
      if (out.length >= 60) break;
    }
    // every channel / topic a signal has come from lately, so each has a desk even before an update is posted
    const deskMap = new Map<string, any>();
    for (const s of recentSignals) {
      if (!s.origin_chat_id || !signalVisible(s, access, user.id)) continue;
      const d = deskInfo(dn, s.origin_chat_id, s.origin_thread_id);
      if (d.hidden) continue;
      if (!deskMap.has(d.key)) deskMap.set(d.key, { key: d.key, name: d.name, logo: d.logo, sub: d.sub });
    }
    // The signals themselves (last two days), so a trade shows on its desk the moment it is posted, before any update.
    // A limit order is a real pending order at the broker: say which of them this member has set, and which are filled.
    const mineOrders = rowsOf(await svc.entities.AutoCopyOrder.filter({ owner_user_id: user.id }, { sort: '-created_date', limit: 120 }).catch(() => null));
    const pendingSet = new Set(mineOrders.filter((o: any) => String(o.status) === 'pending_limit').map((o: any) => String(o.signal_id)));
    const sigList: any[] = [];
    for (const sg of recentSignals) {
      // today's signals (Irish day), plus anything older that is still open
      const dayOf = (t: any) => new Date(Date.parse(t || '')).toLocaleDateString('en-CA', { timeZone: 'Europe/Dublin' });
      const old = dayOf(sg.created_date) !== dayOf(new Date().toISOString());
      if (old && (Date.now() - Date.parse(sg.created_date || '') > 2 * DAY || /^(closed|stopped|expired|cancel)/i.test(String(sg.status || '')) || sg.archived)) continue;
      if (!sg.origin_chat_id || !signalVisible(sg, access, user.id)) continue;
      const d = deskInfo(dn, sg.origin_chat_id, sg.origin_thread_id);
      if (d.hidden) continue;
      sigList.push({
        id: sg.id, at: sg.created_date, desk: d.key, trader: d.name, logo: d.logo, sub: d.sub,
        pair: sg.pair, symbol: sg.broker_symbol || sg.pair, direction: String(sg.direction || '').toLowerCase(), status: sg.status,
        limit: String(sg.order_type || '') === 'Limit', entry_min: sg.entry_min, entry_max: sg.entry_max, sl: sg.stop_loss,
        tps: [sg.tp1, sg.tp2, sg.tp3, sg.tp4, sg.tp5].filter((x: any) => x !== null && x !== undefined && x !== ''),
        entry_hit: sg.entry_hit === true, set: pendingSet.has(String(sg.id)),
      });
      if (sigList.length >= 40) break;
    }
    return Response.json({ ok: true, messages: out, desks: [...deskMap.values()], signals: sigList });
  } catch (e: any) {
    return Response.json({ error: e?.message || 'Desk feed failed' }, { status: 500 });
  }
}
