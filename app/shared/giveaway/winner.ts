// ── The winner, taken from the frozen board at the close ─────────────────────
//
// When an auto-entry giveaway closes, its final board has already been frozen.
// The winner is simply the rank 1 row of that frozen board — the same ranking
// the board itself used, so nothing is recalculated here.
//
// The owner is told once, and only once:
//   • the record is stamped BEFORE anything is sent, so a re-run of the close
//     job (or a retry) finds the stamp and sends nothing;
//   • one push to the owner's own live devices, and one in-app notification.
//
// If the top two are level on the ranking figure, no winner is picked: the
// giveaway is marked "winner pending" and the owner is told both names.
import { sendWebPush } from '../push/webpush.ts';
import { OWNER_USER_ID } from '../access/owner.ts';

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);

const pctText = (v: any) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
};

// The saved snapshot, read back: a frozen row always wins over a duplicate.
async function frozenRows(svc: any, giveawayId: string) {
  const page = await svc.entities.GiveawayBoard
    .filter({ key: `giveaway:${giveawayId}` }, { limit: 5, sort: '-at' })
    .catch(() => null);
  const rows = rowsOf(page);
  const board = rows.find((r: any) => r.frozen === true) || rows[0] || null;
  return Array.isArray(board?.rows) ? board.rows : [];
}

// One push to the owner's own devices, plus one in-app notification. A phone
// that cannot be reached is counted, never thrown.
async function notifyOwner(svc: any, msg: { title: string; body: string; tag: string }) {
  const out = { in_app: false, push: 0, push_failed: 0 };

  const page = await svc.entities.PushSubscription
    .filter({ owner_user_id: OWNER_USER_ID }, { limit: 20 })
    .catch(() => null);
  for (const sub of rowsOf(page).filter((s: any) => s.active !== false)) {
    const res: any = await sendWebPush(
      { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
      { title: msg.title, body: msg.body, url: '/dashboard', tag: msg.tag, at: Date.now() },
      { ttl: 3600, urgency: 'high' },
    ).catch(() => ({ ok: false }));
    if (res?.ok) out.push += 1;
    else out.push_failed += 1;
  }

  const row = await svc.entities.Notification.create({
    title: msg.title,
    body: msg.body,
    kind: 'system',
    link: '/dashboard',
    read: false,
    recipient_user_id: OWNER_USER_ID,
  }).catch(() => null);
  out.in_app = !!row;
  return out;
}

export async function settleWinner(svc: any, g: any, boardRows?: any[]) {
  // Once, ever.
  if (str(g?.winner_notified_at)) return { skipped: 'already notified' };

  const rows = Array.isArray(boardRows) && boardRows.length
    ? boardRows
    : await frozenRows(svc, str(g?.id));
  const ranked = rows.filter((r: any) => r.rank != null && Number.isFinite(Number(r.gain_pct)));
  const top = ranked.find((r: any) => Number(r.rank) === 1) || null;
  if (!top) return { skipped: 'no ranked entrant' };

  const claimAt = new Date().toISOString();

  // ── Level on the ranking figure: nobody is picked ────────────────────────
  const level = ranked.filter((r: any) => Number(r.gain_pct) === Number(top.gain_pct));
  if (level.length > 1) {
    const names = level.map((r: any) => str(r.name)).filter(Boolean);
    const listed = names.join(' and ');
    await svc.entities.Giveaway.update(g.id, {
      winner_pending: true,
      winner_pending_names: listed,
      winner_notified_at: claimAt,
    }).catch(() => null);
    const delivered = await notifyOwner(svc, {
      title: 'GTA 6 giveaway — winner pending',
      body: `${listed} are level on ${pctText(top.gain_pct)}. No winner has been picked.`,
      tag: 'giveaway-winner-pending',
    });
    return { tie: true, names, notified: delivered };
  }

  // ── One clear leader ─────────────────────────────────────────────────────
  const page: any = await svc.entities.User
    .filter({ id: str(top.user_id) }, '-created_date', 1, 0)
    .catch(() => null);
  const person = rowsOf(page)[0] || null;
  const name = String(person?.full_name || '').trim() || str(top.name);
  const email = String(person?.email || '').trim();
  const phone = String(person?.phone || '').trim();
  const trades = Number(top.trades || 0);
  const stat = `${pctText(top.gain_pct)} across ${trades} ${trades === 1 ? 'trade' : 'trades'}`;

  // The claim is written first: a re-run finds it and sends nothing.
  await svc.entities.Giveaway.update(g.id, {
    winner_user_id: str(top.user_id),
    winner_name: name,
    winner_confirmed_at: claimAt,
    winner_confirmed_by: 'Automatic close',
    winner_pending: false,
    winner_pending_names: '',
    winner_notified_at: claimAt,
  }).catch(() => null);

  const delivered = await notifyOwner(svc, {
    title: 'GTA 6 giveaway — winner',
    body: `${name} · ${email || 'no email on profile'}${phone ? ` · ${phone}` : ' · no phone on profile'} · ${stat}`,
    tag: 'giveaway-winner',
  });

  return { winner: name, email, phone: phone || null, stat, notified: delivered };
}