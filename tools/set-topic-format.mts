// Marks ONE topic (forum thread) inside a Telegram group with a strict post format, or clears it. Other topics in the same group are untouched.
// Usage: thesystem-run tools/set-topic-format.mts <chat-id> <topic-id> bare_gold|limit_orders|clear
import pg from "pg";
const [chat, topic, fmt] = process.argv.slice(2);
if (!chat || !topic || !["bare_gold", "limit_orders", "clear"].includes(fmt || "")) { console.error("usage: set-topic-format.mts <chat-id> <topic-id> bare_gold|limit_orders|clear"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const k = `${chat}:${topic}`;
const r = fmt === "clear"
  ? await pool.query(`UPDATE e_telegram_config SET data = jsonb_set(data,'{topic_formats}', coalesce(data->'topic_formats','{}'::jsonb) - $1::text, true) WHERE data->>'config_key'='main' RETURNING 1`, [k])
  : await pool.query(`UPDATE e_telegram_config SET data = jsonb_set(data,'{topic_formats}', coalesce(data->'topic_formats','{}'::jsonb) || jsonb_build_object($1::text,$2::text), true) WHERE data->>'config_key'='main' RETURNING 1`, [k, fmt]);
console.log(r.rows.length ? `topic ${k}: format ${fmt === "clear" ? "cleared" : fmt}` : "No Telegram config row found.");
await pool.end();
