// Shared Telegram helpers used by the webhook (connect confirmations) and the
// signal fan-out function. The bot token is read from app secrets by the
// caller and never logged or returned.

export async function tgSend(token, chatId, text) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    const out = await res.json().catch(() => ({}));
    const ok = res.ok && out.ok !== false;
    return { ok, description: ok ? "sent" : out.description || `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, description: e?.message || "network error" };
  }
}

// Formats a desk Signal record into the Telegram alert message.
export function tgFormatSignal(sig) {
  const s = sig || {};
  const flag = s.direction === "buy" ? "\u{1F7E2}" : "\u{1F534}";
  const lines = [
    `${flag} <b>${s.pair || "Signal"} — ${String(s.direction || "").toUpperCase()}</b>${s.order_type === "Limit" ? " \u{1F4CC} LIMIT ORDER" : s.order_type ? ` (${s.order_type})` : ""}`,
  ];
  if (s.entry_min != null && s.entry_max != null && s.entry_min !== s.entry_max) {
    lines.push(`Entry: ${s.entry_min} – ${s.entry_max}`);
  } else if (s.entry_min != null) {
    lines.push(`Entry: ${s.entry_min}`);
  }
  if (s.stop_loss != null) lines.push(`Stop Loss: ${s.stop_loss}`);
  for (let i = 1; i <= 5; i++) {
    const tp = s[`tp${i}`];
    const label = s.take_profit_labels?.[`tp${i}`];
    if (tp != null) lines.push(`TP${i}: ${tp}`);
    else if (label) lines.push(`TP${i}: ${label}`);
  }
  lines.push("", `Open the desk: https://thesystemplatform.com/dashboard`);
  return lines.join("\n");
}