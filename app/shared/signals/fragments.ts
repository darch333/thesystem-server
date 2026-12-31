// ── Channels that post one signal in many short messages ────────────────────
//
// Some traders (GLM) never post a signal as one block. It arrives as pieces:
//
//     READY SIGNAL / SELL GOLD / @3570-3564 / SL 3572 / TP 1 3558 / TP 2 3555 ...
//
// or the targets first, then "ENTRY @3562-3559", with the stop only given later
// ("let's move SL to 3565"). A channel set to the "fragments" format has every
// post kept as a PIECE of one open draft (SignalDraft). Each time a piece
// arrives the draft is rebuilt from ALL its pieces in message order (the latest
// value of each field wins, and an edited post simply replaces its old text), and
// the moment it holds a direction (or one that the levels make obvious), an
// entry zone, a stop and a first target AND a second target it is written out in
// the plain bare-gold layout the normal reader already understands. A draft with
// only a first target is released as soon as the trader posts anything that is
// not a price piece (TP 1 SMASHED, BE HIT, ...), so a one-target signal is never
// stuck. A draft that never completes just expires. Nothing here touches a trade.
import { parseBareGold } from './formats.ts';
import { parseSignalMessage } from '../signalParser.ts';

const PRICE = '(\\d{3,6}(?:\\.\\d+)?|\\d{1,2}\\.\\d+)';
const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);
const OPEN_MS = 30 * 60_000; // a draft left alone this long is abandoned
const PATCH_MS = 30 * 60_000; // later targets can still join a signal this soon after it was made

// Everything she trades is gold unless she says otherwise.
const PAIRS: Record<string, string> = { gold: 'XAUUSD', xau: 'XAUUSD', xauusd: 'XAUUSD', silver: 'XAGUSD', xag: 'XAGUSD', xagusd: 'XAGUSD', btc: 'BTCUSD', btcusd: 'BTCUSD', bitcoin: 'BTCUSD', eth: 'ETHUSD', ethusd: 'ETHUSD', nas: 'NAS100', nas100: 'NAS100', nasdaq: 'NAS100', us100: 'NAS100', us30: 'US30', dow: 'US30', spx: 'US500', spx500: 'US500', us500: 'US500', oil: 'USOIL', usoil: 'USOIL', wti: 'USOIL', eurusd: 'EURUSD', gbpusd: 'GBPUSD', usdjpy: 'USDJPY', audusd: 'AUDUSD', usdcad: 'USDCAD', usdchf: 'USDCHF', nzdusd: 'NZDUSD', eurjpy: 'EURJPY', gbpjpy: 'GBPJPY', eurgbp: 'EURGBP' };
export type Pieces = { pair?: string; direction?: string; zone?: [number, number]; sl?: number; tps: Record<string, number>; reset?: boolean };

// What one message contributes. Returns null when it holds no price piece.
export function readPiece(raw: any): Pieces | null {
  const text = String(raw || '').replace(/\r/g, '');
  const low = text.toLowerCase();
  const out: Pieces = { tps: {} };
  let any = false;
  const dir = low.match(/\b(buy|sell)\b/);
  if (dir) { out.direction = dir[1]; any = true; }
  const pw = low.match(new RegExp('\\b(' + Object.keys(PAIRS).join('|') + ')\\b'));
  if (pw) out.pair = PAIRS[pw[1]];
  if (/\bready\s*signal\b/.test(low)) { out.reset = true; any = true; }
  // targets: "TP 1 3558", "tp2 - 3555"
  const tpRe = new RegExp(`\\btp\\s*([1-5])\\s*[-:=@–—]?\\s*${PRICE}`, 'g');
  let m: RegExpExecArray | null;
  while ((m = tpRe.exec(low))) { out.tps['tp' + m[1]] = Number(m[2]); any = true; }
  // the stop: "SL 3572", "SL - 3572", "move SL to 3565"
  const sl = low.match(new RegExp(`\\bsl\\s*(?:[-:=@–—]|to|at)?\\s*${PRICE}`));
  if (sl) { out.sl = Number(sl[1]); any = true; }
  // the entry zone: "@3570-3564", "entry @3562-3559", "3570 - 3564"; one price after "entry" also works
  const noTp = low.replace(tpRe, ' ').replace(new RegExp(`\\bsl\\s*(?:[-:=@–—]|to|at)?\\s*${PRICE}`, 'g'), ' ');
  const z = noTp.match(new RegExp(`${PRICE}\\s*[-–—]\\s*${PRICE}`)) || noTp.match(new RegExp(`\\bentry\\s*@?\\s*${PRICE}()`));
  if (z) { const a = Number(z[1]), b = z[2] ? Number(z[2]) : a; out.zone = [Math.min(a, b), Math.max(a, b)]; any = true; }
  else {
    const at = noTp.match(new RegExp(`@\\s*${PRICE}`));
    if (at) { out.zone = [Number(at[1]), Number(at[1])]; any = true; }
  }
  return any ? out : null;
}

// Fold every piece, oldest first.
export function foldPieces(parts: Record<string, string>) {
  const ids = Object.keys(parts).sort((a, b) => Number(a) - Number(b));
  const d: { pair: string; direction: string; zone: [number, number] | null; sl: number | null; tps: Record<string, number> } = { pair: 'XAUUSD', direction: '', zone: null, sl: null, tps: {} };
  for (const id of ids) {
    const p = readPiece(parts[id]); if (!p) continue;
    if (p.pair) d.pair = p.pair;
    if (p.direction) d.direction = p.direction;
    if (p.zone) d.zone = p.zone;
    if (p.sl !== undefined) d.sl = p.sl;
    Object.assign(d.tps, p.tps);
  }
  return d;
}

// The plain layout parseBareGold reads. The side is taken from the levels when the trader never says it.
export function compose(d: ReturnType<typeof foldPieces>, needTps: number): { text: string; pair: string; std: boolean } | { why: string } {
  if (!d.zone) return { why: 'no entry yet' };
  if (d.sl === null) return { why: 'no stop yet' };
  const tps = Object.entries(d.tps).sort(([a], [b]) => a.localeCompare(b));
  if (tps.length < needTps || !d.tps.tp1) return { why: 'waiting for targets' };
  let dir = d.direction;
  if (!dir) {
    const t = Number(d.tps.tp1), mid = (d.zone[0] + d.zone[1]) / 2;
    dir = t < mid ? 'sell' : 'buy';
  }
  if (d.pair !== 'XAUUSD') {
    const std = [d.pair, dir[0].toUpperCase() + dir.slice(1), `Entry: ${d.zone[0]} - ${d.zone[1]}`, `SL: ${d.sl}`, ...tps.map(([k, v]) => `TP${k.slice(2)}: ${v}`)].join('\n');
    const chk: any = parseSignalMessage(std);
    if (!chk.ok) return { why: (chk.errors || []).join('; ') || 'levels do not fit a trade' };
    return { text: std, pair: d.pair, std: true };
  }
  const text = [`${d.zone[0]} - ${d.zone[1]}`, dir[0].toUpperCase() + dir.slice(1), `SL - ${d.sl}`, ...tps.map(([k, v]) => `TP${k.slice(2)} - ${v}`)].join('\n');
  const check: any = parseBareGold(text);
  if (!check.ok) return { why: (check.errors || []).join('; ') || 'levels do not fit a trade' };
  return { text, pair: 'XAUUSD', std: false };
}

type Ctx = { chatId: string; threadId?: any; messageId: string; text: string; edited?: boolean; now?: number };

async function findOpen(svc: any, chatId: string, threadId: string) {
  const rows = rowsOf(await svc.entities.SignalDraft.filter({ chat_id: chatId, thread_id: threadId }, { sort: '-created_date', limit: 3 }).catch(() => null));
  return rows;
}

// Returns { composed, messageId } when a complete signal is ready, else { note }.
export async function assemble(svc: any, c: Ctx): Promise<{ composed?: string; std?: boolean; messageId?: string; flushed?: boolean; note?: string }> {
  const now = c.now ?? Date.now();
  const chatId = String(c.chatId), thread = c.threadId != null && c.threadId !== '' ? String(c.threadId) : '';
  const mid = String(c.messageId);
  const piece = readPiece(c.text);
  const drafts = await findOpen(svc, chatId, thread);
  let cur = drafts[0] || null;
  const age = (d: any) => now - (Date.parse(d.updated_at || d.created_date || '') || now);

  // An edited post replaces its own earlier text inside whichever draft holds it.
  // (An edit to a post that was never a piece, such as "3572" edited into "SL 3572", falls through and counts as a new piece.)
  if (c.edited) {
    const holder = drafts.find((d: any) => d?.parts && d.parts[mid] !== undefined);
    if (holder) {
      if (holder.status === 'emitted') return { note: 'edited after the signal was made (not changed)' };
      const parts = { ...holder.parts, [mid]: c.text };
      await svc.entities.SignalDraft.update(holder.id, { parts, updated_at: new Date(now).toISOString() });
      return finish(svc, holder, parts, mid, false, now);
    }
  }

  if (!piece) {
    // Not a price piece (TP 1 SMASHED, BE HIT ...): releases a draft that is only waiting on more targets.
    if (cur && cur.status === 'open' && age(cur) < OPEN_MS) {
      const r = compose(foldPieces(cur.parts || {}), 1);
      if ('text' in r) return release(svc, cur, r, String(cur.last_message_id || mid), now, true);
    }
    return { note: 'not a price piece' };
  }
  if (cur && cur.parts && cur.parts[mid] !== undefined) return { note: 'duplicate piece' };

  // Later targets join the signal that was just made instead of starting a new draft.
  const onlyLaterTargets = !piece.zone && piece.sl === undefined && !piece.direction && !piece.reset && Object.keys(piece.tps).some((k) => k !== 'tp1');
  if (cur && cur.status === 'emitted' && onlyLaterTargets && age(cur) < PATCH_MS && cur.signal_id) {
    const sig = await svc.entities.Signal.get(String(cur.signal_id)).catch(() => null);
    if (sig) {
      const patch: any = {};
      for (const [k, v] of Object.entries(piece.tps)) if (sig[k] == null) patch[k] = v;
      if (Object.keys(patch).length) await svc.entities.Signal.update(sig.id, patch).catch(() => null);
      await svc.entities.SignalDraft.update(cur.id, { parts: { ...(cur.parts || {}), [mid]: c.text }, updated_at: new Date(now).toISOString() });
      return { note: `added ${Object.keys(patch).join(', ') || 'nothing new'} to the signal already made` };
    }
  }

  // A new draft starts after "READY SIGNAL", after a finished or stale draft, or when there is none.
  if (!cur || cur.status !== 'open' || age(cur) >= OPEN_MS || piece.reset) {
    if (cur && cur.status === 'open' && !piece.reset && age(cur) >= OPEN_MS) await svc.entities.SignalDraft.update(cur.id, { status: 'expired' }).catch(() => null);
    if (cur && cur.status === 'open' && piece.reset) await svc.entities.SignalDraft.update(cur.id, { status: 'expired' }).catch(() => null);
    cur = await svc.entities.SignalDraft.create({ chat_id: chatId, thread_id: thread, parts: {}, status: 'open', updated_at: new Date(now).toISOString() });
  }
  const parts = { ...(cur.parts || {}), [mid]: c.text };
  await svc.entities.SignalDraft.update(cur.id, { parts, last_message_id: mid, updated_at: new Date(now).toISOString() });
  return finish(svc, cur, parts, mid, false, now);
}

async function finish(svc: any, draft: any, parts: Record<string, string>, mid: string, flushed: boolean, now: number) {
  const r = compose(foldPieces(parts), 2);
  if ('text' in r) return release(svc, draft, r, mid, now, flushed);
  return { note: r.why };
}

async function release(svc: any, draft: any, r: { text: string; std: boolean }, mid: string, now: number, flushed: boolean) {
  await svc.entities.SignalDraft.update(draft.id, { status: 'emitted', emitted_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(), last_message_id: mid });
  return { composed: r.text, std: r.std, messageId: mid, flushed };
}

// After storeSignal made the signal, remember which one it was so later targets can join it.
export async function linkDraft(svc: any, chatId: string, threadId: any, signalId: string) {
  const thread = threadId != null && threadId !== '' ? String(threadId) : '';
  const rows = rowsOf(await svc.entities.SignalDraft.filter({ chat_id: String(chatId), thread_id: thread, status: 'emitted' }, { sort: '-created_date', limit: 1 }).catch(() => null));
  if (rows[0] && !rows[0].signal_id) await svc.entities.SignalDraft.update(rows[0].id, { signal_id: String(signalId) }).catch(() => null);
  // Her pieces were saved on the desk before the signal existed: put them inside this trade's box.
  for (const mid of Object.keys(rows[0]?.parts || {})) {
    const m = rowsOf(await svc.entities.DeskMessage.filter({ key: `${chatId}:${mid}` }, { limit: 1 }).catch(() => null))[0];
    if (m && !m.signal_id) await svc.entities.DeskMessage.update(m.id, { signal_id: String(signalId), link: 'draft' }).catch(() => null);
  }
}
