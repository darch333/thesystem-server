// Read-only: shows how Telegram signals are set up and what has arrived lately. Prints no tokens or secrets.
// Usage: thesystem-run tools/telegram-setup.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = (s: string, a: any[] = []) => pool.query(s, a).then((r) => r.rows);
console.log("== Telegram config (main) ==");
for (const r of await q(`select data from e_telegram_config where data->>'config_key'='main'`)) {
  const d = r.data;
  console.log("channel_enabled:", d.channel_enabled, " dm_enabled:", d.dm_enabled);
  const tn = d.topic_names || {};
  console.log("topic_formats:", JSON.stringify(Object.fromEntries(Object.entries(d.topic_formats || {}).map(([k, v]) => [`${k}${tn[k] ? ` (${tn[k]})` : ""}`, v]))));
  console.log("topic names learned so far:", JSON.stringify(tn));
  console.log("seen_chats:", JSON.stringify(Object.entries(d.seen_chats || {}).map(([k, v]: any) => [k, v?.title || v?.name || v?.type || ""])));
}
console.log("\n== Signal channels (chat -> name, format) ==");
for (const r of await q(`select data from e_signal_channel order by created_date`)) console.log(r.data.chat_id, "|", r.data.name, "| format:", r.data.format || "normal");
console.log("\n== Groups with a Telegram chat ==");
for (const r of await q(`select data from e_group where coalesce(data->>'telegram_chat_id','')<>''`)) console.log(r.data.telegram_chat_id, "|", r.data.name, "| ticks:", JSON.stringify(r.data.signal_channels ?? null));
const names = (await q(`select data->'topic_names' n from e_telegram_config where data->>'config_key'='main'`))[0]?.n || {};
console.log("\n== Signals in last 7 days, by chat and topic ==");
for (const r of await q(`select data->>'origin_chat_id' chat, data->>'origin_thread_id' thread, count(*)::int n, max(created_date) last, min(data->>'pair') ex from e_signal where created_date > now() - interval '7 days' group by 1,2 order by n desc`)) console.log(r.chat, "topic", r.thread ?? "-", names[`${r.chat}:${r.thread}`] ? `(${names[`${r.chat}:${r.thread}`]})` : "", "| signals:", r.n, "| last:", new Date(r.last).toISOString().slice(0, 16), "| e.g.", r.ex);
console.log("\n== Latest 8 signals ==");
for (const r of await q(`select created_date, data from e_signal order by created_date desc limit 8`)) { const d = r.data; console.log(new Date(r.created_date).toISOString().slice(5, 16), d.pair, d.direction, d.entry_min, "-", d.entry_max, "SL", d.stop_loss, "TP1", d.tp1, "|", d.origin_chat_id, "topic", d.origin_thread_id ?? "-", "|", d.status); }
console.log("\n== Posts that did not become signals (last 24h) ==");
for (const r of await q(`select created_date, data from e_signal_ingest_log where created_date > now() - interval '24 hours' order by created_date desc limit 15`)) console.log(new Date(r.created_date).toISOString().slice(5, 16), r.data.reason, "|", r.data.channel || "", "|", r.data.note || JSON.stringify(r.data).slice(0, 160));
await pool.end();
