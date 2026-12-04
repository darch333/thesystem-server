import { readOwnerAlert } from '../telegram/ownerAlert.ts';
import { tgSend } from '../telegram/send.ts';

// One private alert to the owner when a client's MT5 connection could not be
// opened after the connect retries. It names the member and the step that
// failed — never a password, a proxy or the broker's body.
//
// Only the owner's PERSONAL chat is ever used: readOwnerAlert refuses channel
// and group ids. With no personal chat set, nothing is sent anywhere and the
// silence is reported back to the caller (it is logged either way).

const esc = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .slice(0, 200);

export async function alertConnectFailure(
  svc: any,
  { name, email, login, step, detail }: { name?: string; email?: string; login?: string; step?: string; detail?: string }
): Promise<{ ok: boolean; error: string | null }> {
  try {
    const target = await readOwnerAlert(svc);
    if (!target.chat) {
      return {
        ok: false,
        error: target.refused || 'No personal Telegram chat id is set for owner alerts, so nothing was sent.',
      };
    }
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured.' };

    const text = [
      '⚠️ <b>MT5 connection failed</b>',
      `Member: ${esc(name || 'member')}${email ? ` (${esc(email)})` : ''}`,
      `Login: ${esc(login || '—')}`,
      `Step: ${esc(step || 'opening the broker session')}`,
      detail ? `Detail: ${esc(detail)}` : '',
      '',
      'The member sees a friendly message with a Retry button. Logged in Admin Control → MT Access Requests.',
    ]
      .filter(Boolean)
      .join('\n');

    const res = await tgSend(token, target.chat, text);
    return { ok: res.ok, error: res.ok ? null : res.description };
  } catch (error: any) {
    return { ok: false, error: error?.message || 'The alert could not be sent.' };
  }
}