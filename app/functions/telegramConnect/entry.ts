import { createClientFromRequest } from "npm:@base44/sdk@0.8.52";
import { secrets } from "base44:runtime";

// Member-facing: creates a one-time Telegram connect code for the current
// user and returns the deep link they open to confirm the connection. The
// bot confirms via the telegramWebhook /start handler, which stores the
// member's chat id for signal DMs.

export default async function (req) {
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  if (user.telegram_chat_id) {
    return Response.json({ connected: true, telegram_username: user.telegram_username || "" });
  }

  const token = secrets.get("TELEGRAM_BOT_TOKEN");
  const me = token
    ? await fetch(`https://api.telegram.org/bot${token}/getMe`)
        .then((r) => r.json())
        .catch(() => null)
    : null;
  const botUsername = me?.result?.username;
  if (!botUsername) {
    return Response.json({ error: "Telegram bot is not reachable — check TELEGRAM_BOT_TOKEN" }, { status: 500 });
  }

  const code = Math.random().toString(36).slice(2, 10).toUpperCase();
  await base44.asServiceRole.entities.User.update(user.id, { telegram_link_code: code });

  return Response.json({ link: `https://t.me/${botUsername}?start=${code}` });
}