// Marks one signal channel with a strict post format (or clears it). Only the owner's mapped channels (Admin Control → signal channels) can be marked.
// Usage: thesystem-run tools/set-channel-format.mts <chat-id> bare_gold|clear
import pg from "pg";
const [chat, fmt] = process.argv.slice(2);
if (!chat || !fmt || !["bare_gold", "clear"].includes(fmt)) { console.error("usage: set-channel-format.mts <chat-id> bare_gold|clear"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`UPDATE e_signal_channel SET data = data || jsonb_build_object('format',$2::text) WHERE data->>'chat_id'=$1 RETURNING data->>'name' name`, [chat, fmt === "clear" ? "" : fmt]);
console.log(r.rows.length ? `${r.rows[0].name || chat}: format ${fmt === "clear" ? "cleared" : fmt}` : "No signal channel is mapped to that chat id yet. Map it first in Admin Control.");
await pool.end();
