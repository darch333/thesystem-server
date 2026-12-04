import { createClientFromRequest } from "npm:@base44/sdk@0.8.52";
import { secrets } from "base44:runtime";

// Admin-only helper: resolves a chat id to its real Telegram display name via
// the bot's getChat API, so the signal-channel picker never shows a raw ID
// when a real channel is linked but the bot has not received a message from
// it yet.

export default async function (req) {
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me();
  if (!user || user.role !== "admin") {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => ({}));
  const chatId = String(body.chat_id || "").trim();
  if (!chatId) {
    return Response.json({ error: "chat_id required" }, { status: 400 });
  }

  const token = secrets.get("TELEGRAM_BOT_TOKEN");
  if (!token) {
    return Response.json({ error: "Telegram bot is not configured" }, { status: 500 });
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/getChat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId }),
  })
    .then((r) => r.json())
    .catch(() => null);

  if (res?.ok && res.result) {
    return Response.json({
      title: res.result.title || res.result.username || "chat",
      type: res.result.type || "",
    });
  }
  return Response.json({ error: res?.description || "Chat not found" }, { status: 404 });
}