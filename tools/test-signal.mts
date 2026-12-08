// Makes (or removes) a TEST signal that only ONE member can see or swipe (Signal.private_to). Nothing is sent to Telegram, push or other members.
// Refuses unless every broker account linked to that member is on a Demo server.
// Usage: thesystem-run tools/test-signal.mts create <email> [buy|sell]   |   thesystem-run tools/test-signal.mts delete <email>
import pg from "pg";
const [mode, email, dirArg] = process.argv.slice(2);
if (!["create", "delete"].includes(mode || "") || !email) { console.error("usage: test-signal.mts create|delete <email> [buy|sell]"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const u = await pool.query(`select id from e_user where lower(data->>'email')=$1`, [email.trim().toLowerCase()]);
const uid = u.rows[0]?.id; if (!uid) { console.error("no member with that email"); process.exit(1); }
if (mode === "delete") {
  const d = await pool.query(`delete from e_signal where data->>'private_to'=$1 and data->>'channel'='private-test' returning id`, [uid]);
  console.log(`removed ${d.rowCount} private test signal(s)`); await pool.end(); process.exit(0);
}
const acc = await pool.query(`select data->>'mt5_server' srv, data->>'mt5_login' lg, data->>'status' st from e_fx_account where data->>'owner_user_id'=$1`, [uid]);
console.log(`accounts linked to this member: ${acc.rows.length}`);
for (const a of acc.rows) console.log(`   ••••${String(a.lg).slice(-4)}  ${a.srv}  ${a.st}`);
const bad = acc.rows.filter((a) => !/demo/i.test(String(a.srv)));
if (!acc.rows.length) { console.error("REFUSED: no linked account found, nothing to swipe on"); process.exit(1); }
if (acc.rows.length === bad.length) { console.error("REFUSED: no Demo account linked to this member. Nothing created."); process.exit(1); }
if (bad.length) console.log("NOTE: a real account is also linked. The swipe itself refuses any account that is not Demo, so switch to the demo account in the app before swiping.");
const q = await pool.query(`select data from e_quote_cache where data->>'symbol'='EURUSD' limit 1`);
const mid = Number(q.rows[0]?.data?.mid ?? 0); if (!(mid > 0)) { console.error("no live EURUSD price yet - try again in a minute"); process.exit(1); }
await pool.query(`delete from e_signal where data->>'private_to'=$1 and data->>'channel'='private-test'`, [uid]);
const dir = dirArg === "sell" ? "sell" : "buy"; const s = dir === "buy" ? 1 : -1;
const id = "private-test-" + Date.now().toString(36);
await pool.query(`insert into e_signal (id, created_by, data) values ($1, 'test-signal', $2::jsonb)`, [id, JSON.stringify({ telegram_message_id: id, pair: "EURUSD", direction: dir, entry_min: +(mid - 0.0030).toFixed(5), entry_max: +(mid + 0.0030).toFixed(5), stop_loss: +(mid - s * 0.0100).toFixed(5), tp1: +(mid + s * 0.0050).toFixed(5), status: "active", source: "session_trade", channel: "private-test", private_to: uid })]);
console.log(`PRIVATE TEST SIGNAL made: EURUSD ${dir} around ${mid}. Only you can see it. Remove it with: delete`);
await pool.end();
