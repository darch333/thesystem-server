// A desk is one channel (or one topic of a group). Its name is the owner's channel name if one was set, else the
// Telegram chat title; a topic adds its own name ("PCFX · Signals 2"). Its logo is the chat's picture, saved by
// tools/channel-logos.mts as assets/traders/c<chat digits>.jpg.
const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

export type DeskNames = { channels: Map<string, string>; seen: Record<string, any>; topics: Record<string, string>; overrides: Record<string, string> };

export async function loadDeskNames(svc: any): Promise<DeskNames> {
  const [ch, cfg] = await Promise.all([
    svc.entities.SignalChannel.filter({}, { limit: 100 }).catch(() => null),
    svc.entities.TelegramConfig.filter({ config_key: 'main' }, { limit: 1 }).catch(() => null),
  ]);
  const c: any = rowsOf(cfg)[0] || {};
  return {
    channels: new Map(rowsOf(ch).map((r: any) => [String(r.chat_id || ''), String(r.name || '').trim()] as [string, string])),
    seen: c.seen_chats || {},
    topics: c.topic_names || {},
    overrides: c.desk_names || {},
  };
}

export function deskInfo(n: DeskNames, chat: any, thread: any) {
  const cid = String(chat || '');
  const tid = thread != null && thread !== '' ? String(thread) : '';
  const base = n.channels.get(cid) || String(n.seen[cid]?.title || '').trim() || 'Channel';
  const topic = tid ? String(n.topics[`${cid}:${tid}`] || '').trim() : '';
  const own = String(n.overrides[cid + (tid ? `:${tid}` : '')] || n.overrides[cid] || '').trim();
  // one desk per channel: its topics share the channel's desk unless one was named on purpose (e.g. Corvax)
  const name = own || base;
  const sub = (topic ? topic.replace(/\s*\(([^)]*)\)\s*$/, ' · $1') : '') || 'Signals';
  return { sub, hidden: own === '__hide__', key: cid + (tid && n.overrides[cid + ':' + tid] ? `:${tid}` : ''), name, base, logo: 'c' + cid.replace(/[^0-9]/g, '') };
}
