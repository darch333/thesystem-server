// Give a Telegram topic a name the desk can show (for topics whose name Telegram never sent).
// Usage: thesystem-run tools/topic-name.mts "<chat id>:<topic id>" "Signals"
import pg from "pg";
const [key, name] = process.argv.slice(2);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const row = (await pool.query(`select id, data from e_telegram_config where data->>'config_key'='main' limit 1`)).rows[0];
if (!row) { console.log("no Telegram config row"); process.exit(1); }
const topics = row.data.topic_names || {};
if (key && name) { topics[key] = name; await pool.query(`update e_telegram_config set data = data || $2::jsonb, updated_date = now() where id = $1`, [row.id, JSON.stringify({ topic_names: topics })]); console.log(`topic ${key} -> ${name}`); }
for (const [k, v] of Object.entries(topics)) console.log(`${k}\t${v}`);
await pool.end();
