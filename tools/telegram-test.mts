// Sends ONE fake channel post to this server's own Telegram receiver, checks the signal was parsed and stored, then deletes it.
// Also checks a post with a wrong secret is refused. Sends nothing to Telegram or members. Prints no secrets.
// Usage:  thesystem-run tools/telegram-test.mts
import pg from "pg";
const secret = process.env.TELEGRAM_WEBHOOK_SECRET; if (!secret) { console.error("no TELEGRAM_WEBHOOK_SECRET"); process.exit(1); }
const url = `http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/telegramWebhook`;
const mid = 900000000 + Math.floor(Math.random() * 99999999);
const update = { update_id: mid, channel_post: { message_id: mid, date: Math.floor(Date.now() / 1000), chat: { id: -1009999999999, type: "channel", title: "demo-test" }, text: "EURUSD Buy\nEntry 1.0800 - 1.0810\nSL 1.0750\nTP1 1.0900\nTP2 1.0950" } };
const post = async (sec: string | null) => { const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(sec ? { "X-Telegram-Bot-Api-Secret-Token": sec } : {}) }, body: JSON.stringify(update) }); const t = await r.text(); try { const j = JSON.parse(t); if (j.id) made.push(j.id); } catch {} return `HTTP ${r.status} ${t.slice(0, 200)}`; };
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
// Clean-up mode:  telegram-test.mts delete <signal id>   removes one test signal left behind.
if (process.argv[2] === "delete" && process.argv[3]) { const d = await pool.query(`delete from e_signal where id=$1 and data->>'channel' is distinct from 'x' and data::text like '%demo-test%' or id=$1 and data::text like '%-1009999999999%'`, [process.argv[3]]); console.log("deleted:", d.rowCount); await pool.end(); process.exit(0); }
const made: string[] = [];
try {
  console.log("wrong secret  :", await post("wrong-secret"));
  console.log("no secret     :", await post(null));
  console.log("right secret  :", await post(secret));
  await new Promise((r) => setTimeout(r, 1500));
  const s = await pool.query(`select id, data from e_signal where id = any($1)`, [made]);
  console.log("signals stored:", s.rows.length);
  for (const r of s.rows) { const d = r.data; console.log("  pair", d.pair, d.direction, "entry", d.entry_min, "-", d.entry_max, "SL", d.stop_loss, "TP1", d.tp1, "status", d.status); }
  console.log("same post again:", await post(secret));
  const s2 = await pool.query(`select count(*)::int n from e_signal where data->>'channel' = 'demo-test' or data::text like '%-1009999999999%'`);
  console.log("signals after repeat:", s2.rows[0].n, s2.rows[0].n === 1 ? "(no duplicate)" : "<-- DUPLICATE");
} finally {
  const d = await pool.query(`delete from e_signal where id = any($1)`, [[...new Set(made)]]);
  console.log("test signals deleted:", d.rowCount);
  await pool.end();
}
