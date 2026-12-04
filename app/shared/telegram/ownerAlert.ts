// The owner's private Telegram chat for problem-report alerts.
//
// A report alert is only ever allowed into a PERSONAL Telegram chat. Telegram
// gives channels and groups negative chat ids, so an id that is negative (or
// not a plain number) is refused before any send is attempted. There is no
// fallback of any kind: with no personal chat id stored, nothing is sent to
// Telegram at all — never a channel, group, signal chat, client or group admin.
//
// The id is kept in OwnerSetting (readable by the owner only). It is learned in
// one of two legitimate ways: the owner types it in Admin Control, or the bot
// received a private message from the owner (the webhook stores that chat on
// the owner's own User record) and it is copied here.

import { OWNER_USER_ID } from "../access/scope.ts";
import { tgSend } from "./send.ts";

export const OWNER_ALERT_KEY = "owner_alert_telegram";

// A usable personal chat id: digits only and greater than zero.
// Negative ids (channels/groups) and anything non-numeric fail here.
export function privateChatId(raw) {
  const v = String(raw ?? "").trim();
  if (!/^\d+$/.test(v)) return null;
  if (!(Number(v) > 0)) return null;
  return v;
}

// Why a value cannot be used, or null when it is a personal chat id.
export function refusedReason(raw) {
  const v = String(raw ?? "").trim();
  if (!v) return null;
  if (/^-\d+$/.test(v)) {
    return "That is a channel or group id (negative). Report alerts are only ever sent to a personal chat.";
  }
  if (!privateChatId(v)) return "That is not a valid personal Telegram chat id.";
  return null;
}

async function readSetting(svc) {
  const page = await svc.entities.OwnerSetting
    .filter({ key: OWNER_ALERT_KEY }, { limit: 1 })
    .catch(() => ({ items: [] }));
  return (page?.items || [])[0] || null;
}

// The one chat a report alert may go to, plus where it came from.
//   1. the private chat id saved for owner alerts
//   2. the owner's own linked Telegram chat, set only when the owner sent the
//      bot a private message — copied into the setting the first time it is seen
// Refused stored values (negative ids) are reported, never used.
export async function readOwnerAlert(svc) {
  const rec = await readSetting(svc);
  const stored = rec?.telegram_alert_chat_id || "";
  const storedChat = privateChatId(stored);
  if (storedChat) return { chat: storedChat, source: "setting", refused: null, record: rec };
  const refused = refusedReason(stored);

  const owner = await svc.entities.User.get(OWNER_USER_ID).catch(() => null);
  const linked = privateChatId(owner?.telegram_chat_id);
  if (linked) {
    const saved = rec
      ? await svc.entities.OwnerSetting.update(rec.id, { telegram_alert_chat_id: linked }).catch(() => null)
      : await svc.entities.OwnerSetting
          .create({ key: OWNER_ALERT_KEY, telegram_alert_chat_id: linked })
          .catch(() => null);
    return { chat: linked, source: "owner_private_link", refused: null, record: saved || rec };
  }

  return { chat: null, source: "none", refused, record: rec };
}

// Save (or clear) the personal alert chat. A negative id is refused outright.
export async function saveOwnerAlert(svc, raw) {
  const v = String(raw ?? "").trim();
  const refused = refusedReason(v);
  if (refused) return { ok: false, error: refused };
  const chat = v ? privateChatId(v) : "";
  const rec = await readSetting(svc);
  const data = { key: OWNER_ALERT_KEY, telegram_alert_chat_id: chat };
  const saved = rec
    ? await svc.entities.OwnerSetting.update(rec.id, data)
    : await svc.entities.OwnerSetting.create(data);
  return { ok: true, chat, record: saved };
}

// Record the outcome of a test message on the setting.
export async function noteOwnerAlertResult(svc, { ok, error }) {
  const rec = await readSetting(svc);
  if (!rec) return null;
  return svc.entities.OwnerSetting
    .update(rec.id, {
      telegram_alert_test_at: new Date().toISOString(),
      telegram_alert_last_error: ok ? "" : String(error || ""),
    })
    .catch(() => null);
}

// The only send path for a report alert: personal chats only, everything else
// is refused before Telegram is contacted.
export async function sendOwnerAlert(token, chat, text) {
  const id = privateChatId(chat);
  if (!id) {
    return { ok: false, description: "Refused: a report alert may only go to a personal chat." };
  }
  return tgSend(token, id, text);
}