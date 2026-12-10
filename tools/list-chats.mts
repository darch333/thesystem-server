// Read-only: every Telegram chat the bot has seen, and which ones are mapped as signal channels (with any strict format).
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const cfg = (await pool.query(`SELECT data->'seen_chats' seen FROM e_telegram_config WHERE data->>'config_key'='main' LIMIT 1`)).rows[0]?.seen || {};
const ch = (await pool.query(`SELECT data->>'chat_id' id, data->>'name' name, coalesce(data->>'format','') format FROM e_signal_channel`)).rows;
const map = new Map(ch.map((c) => [c.id, c]));
for (const [id, v] of Object.entries<any>(cfg)) { const c = map.get(id); console.log(`${id} | ${v.title} | ${v.type} | ${c ? `SIGNAL CHANNEL "${c.name}"${c.format ? ` format=${c.format}` : ""}` : "not mapped"}`); }
for (const c of ch) if (!(c.id in cfg)) console.log(`${c.id} | (not seen lately) | SIGNAL CHANNEL "${c.name}"${c.format ? ` format=${c.format}` : ""}`);
await pool.end();
