// Mark a channel as one that posts its signals in short pieces, and make sure it has a signal-channel row.
// Usage: thesystem-run tools/channel-format.mts <chat id> <name> fragments     (turn on)
//        thesystem-run tools/channel-format.mts <chat id> <name> none          (turn off)
import pg from "pg";
const [chat, name, fmt] = process.argv.slice(2);
if (!chat || !name || !fmt) { console.log("usage: channel-format.mts <chat id> <name> fragments|none"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const value = fmt === "none" ? "" : fmt;
const row = (await pool.query(`select id from e_signal_channel where data->>'chat_id' = $1 limit 1`, [chat])).rows[0];
if (row) {
  await pool.query(`update e_signal_channel set data = data || $2::jsonb, updated_date = now() where id = $1`, [row.id, JSON.stringify({ format: value })]);
  console.log(`channel ${chat} updated: format "${value}"`);
} else {
  await pool.query(`insert into e_signal_channel (id, data) values (gen_random_uuid()::text, $1::jsonb)`, [JSON.stringify({ chat_id: chat, name, format: value })]);
  console.log(`channel ${chat} created as "${name}": format "${value}"`);
}
for (const r of (await pool.query(`select data->>'chat_id' as c, data->>'name' as n, data->>'format' as f from e_signal_channel order by created_date`)).rows) console.log(`${r.c}\t${r.n}\t${r.f || ""}`);
await pool.end();
