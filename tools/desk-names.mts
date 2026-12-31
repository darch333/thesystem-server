// List every desk (channel / topic signals come from) and optionally name one.
// Usage: thesystem-run tools/desk-names.mts                       (list)
//        thesystem-run tools/desk-names.mts "<key>" "Corvax"      (key from the list, e.g. -1003921716499:7)
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const cfgRow = (await pool.query(`select id, data from e_telegram_config where data->>'config_key'='main' limit 1`)).rows[0];
const data = cfgRow?.data || {};
const seen = data.seen_chats || {}, topics = data.topic_names || {}, ov = data.desk_names || {};
const [key, name] = [process.argv[2], process.argv[3]];
if (key && name) {
  if (!cfgRow) { console.log("no Telegram config row"); process.exit(1); }
  // the first argument is a key from the list, or the current name of a desk (applies to the whole chat)
  const byName = (await pool.query(`select distinct data->>'origin_chat_id' as c from e_signal where data->>'origin_chat_id' is not null`)).rows.map((r: any) => String(r.c)).filter((c: string) => String(ov[c] || seen[c]?.title || "").trim().toLowerCase() === key.trim().toLowerCase());
  ov[byName.length === 1 ? byName[0] : key] = name;
  await pool.query(`update e_telegram_config set data = data || $2::jsonb, updated_date = now() where id = $1`, [cfgRow.id, JSON.stringify({ desk_names: ov })]);
  console.log(`named ${key} -> ${name}`);
}
const rows = (await pool.query(`select data->>'origin_chat_id' as c, coalesce(data->>'origin_thread_id','') as t, count(*) n, max(created_date) last from e_signal where data->>'origin_chat_id' is not null group by 1,2 order by 4 desc`)).rows;
for (const r of rows) {
  const k = r.c + (r.t ? ":" + r.t : "");
  console.log(`${k}\t${ov[k] || (seen[r.c]?.title || "?") + (topics[k] ? " · " + topics[k] : "")}\t${r.n} signals\tlast ${new Date(r.last).toISOString().slice(0, 16)}`);
}
await pool.end();
