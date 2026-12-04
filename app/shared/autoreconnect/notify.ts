// ── The member's one notification from the automatic reconnect job ──────────
//
// It uses the app's existing push mechanism and nothing else: the member's own
// live devices (subsFor), the same sender every other member push uses
// (sendWebPush), and the member's own notification settings. A member who has
// switched connection alerts off, or who has no device, is never written to.
//
// It never mentions a login, a password, a server name or a session, and it
// never blames the member: the wording says what to do next.

import { subsFor } from '../push/store.ts';
import { sendWebPush } from '../push/webpush.ts';

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

export async function notifyMember(
  svc: any,
  memberId: string,
  message: { title: string; body: string; url: string },
): Promise<{ ok: boolean; sent: number; reason: string }> {
  const subs = await subsFor(svc, memberId);
  if (!subs.length) return { ok: false, sent: 0, reason: 'no device' };

  const page = await svc.entities.NotificationSetting
    .filter({ owner_user_id: memberId }, { limit: 1 })
    .catch(() => null);
  const setting = rowsOf(page)[0];
  // A member with no row is all-on, exactly as the settings page promises.
  if (setting && setting.connection_alerts === false) return { ok: false, sent: 0, reason: 'switched off' };

  let sent = 0;
  for (let i = 0; i < subs.length; i += 6) {
    const batch = subs.slice(i, i + 6);
    const results = await Promise.allSettled(
      batch.map((sub: any) =>
        sendWebPush(
          { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
          { title: message.title, body: message.body, url: message.url, tag: 'mt5-reconnect', at: Date.now() },
          { ttl: 3600, urgency: 'normal' },
        ),
      ),
    );
    for (const res of results) {
      if (res.status === 'fulfilled' && res.value?.ok) sent += 1;
    }
  }
  return { ok: sent > 0, sent, reason: sent > 0 ? '' : 'send failed' };
}