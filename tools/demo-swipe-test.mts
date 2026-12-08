// One-swipe test on the DEMO account only: open 0.01 EURUSD, move stop, set target, break-even, close; then a double-send check.
// Refuses to run unless the account's server name says Demo. Closes every position it opened, even if a step fails.
// Prints no secrets. Usage:  thesystem-run tools/demo-swipe-test.mts 1610132509
import pg from "pg";
import { signToken } from "../server/auth.ts";
const login = process.argv[2]; if (!login) { console.error("usage: demo-swipe-test.mts <login>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const pool2 = () => pool;
const a = await pool.query(`select data from e_fx_account where data->>'mt5_login'=$1 limit 1`, [login]);
const acc = a.rows[0]?.data; if (!acc) { console.error("no such account"); process.exit(1); }
if (!/demo/i.test(String(acc.mt5_server))) { console.error("REFUSED: not a demo server:", acc.mt5_server); process.exit(1); }
const token = signToken({ sub: acc.owner_user_id }, process.env.JWT_SECRET!, 900);
const url = `http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/`;
const call = async (fn: string, body: any = {}) => { const r = await fetch(url + fn, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); const t = await r.text(); let j: any = null; try { j = JSON.parse(t); } catch {} return { status: r.status, text: t, json: j }; };
const show = (step: string, r: any) => console.log(`${step}: HTTP ${r.status} ${r.text.slice(0, 260).replace(/\s+/g, " ")}`);
const listOf = (j: any): any[] => Array.isArray(j) ? j : Array.isArray(j?.positions) ? j.positions : Array.isArray(j?.list) ? j.list : Array.isArray(j?.data) ? j.data : [];
const tk = (p: any) => String(p.ticket ?? p.id ?? p.position_id ?? p.order ?? "");
const positions = async () => { const r = await call("getFxRelayerPositions", {}); return { r, list: listOf(r.json) }; };
// A swipe must point at a real active signal, so one TEST signal is made for this run and deleted at the end.
const q = await pool2().query(`select data from e_quote_cache where data->>'symbol'='EURUSD' limit 1`);
const mid = Number(q.rows[0]?.data?.mid ?? 0); if (!(mid > 0)) { console.error("no live EURUSD price in the cache - try again in a minute"); process.exit(1); }
const sigId = "demo-test-" + Date.now().toString(36);
await pool2().query(`insert into e_signal (id, created_by, data) values ($1, 'demo-swipe-test', $2::jsonb)`, [sigId, JSON.stringify({ telegram_message_id: sigId, pair: "EURUSD", direction: "buy", entry_min: +(mid - 0.0030).toFixed(5), entry_max: +(mid + 0.0030).toFixed(5), stop_loss: +(mid - 0.0100).toFixed(5), tp1: +(mid + 0.0050).toFixed(5), status: "active", source: "session_trade", channel: "demo-test" })]);
console.log("test signal made:", sigId, "price", mid);
const before = await positions(); show("positions before", before.r);
const known = new Set(before.list.map(tk));
const opened = async () => (await positions()).list.filter((p) => !known.has(tk(p)));
let ok = true;
try {
  const intent = "demo-" + Date.now().toString(36);
  const order = { symbol: "EURUSD", side: "buy", volume: 0.01, signal_id: sigId, intent_id: intent, swipe_received_at: new Date().toISOString() };
  const o1 = await call("submitFxRelayerOrder", order); show("open order", o1);
  await new Promise((r) => setTimeout(r, 2500));
  const mine = await opened(); console.log("new positions after open:", mine.length);
  if (mine.length !== 1) { ok = false; console.log("CHECK: expected exactly 1 new position"); }
  const p = mine[0];
  if (p) {
    const t = tk(p), px = Number(p.price_open ?? p.open_price ?? p.price ?? 0);
    if (px > 0) {
      show("move stop", await call("setPositionStop", { ticket: t, sl: +(px - 0.0100).toFixed(5) }));
      show("set target", await call("setTargetTp", { ticket: t, tp: +(px + 0.0100).toFixed(5) }));
    } else console.log("no open price on position, skipping stop/target. keys:", Object.keys(p).join(","));
    show("break-even", await call("setBreakeven", { ticket: t, symbol: "EURUSD", direction: "buy" }));
  }
  const o2 = await call("submitFxRelayerOrder", order); show("same swipe sent again", o2);
  await new Promise((r) => setTimeout(r, 2500));
  const after2 = await opened(); console.log("new positions after double-send:", after2.length, after2.length > 1 ? "<-- DUPLICATE" : "(no duplicate)");
  if (after2.length > 1) ok = false;
} catch (e: any) { ok = false; console.log("ERROR:", e?.message || e); }
finally {
  for (const p of await opened()) show("close " + tk(p), await call("closeFxRelayerPosition", { ticket: tk(p), symbol: String(p.symbol || "EURUSD"), direction: "buy" }));
  await new Promise((r) => setTimeout(r, 2000));
  await pool.query(`delete from e_signal where id=$1`, [sigId]); console.log("test signal deleted");
  const left = await opened(); console.log("test positions still open:", left.length, left.length ? "<-- CLOSE BY HAND ON DEMO" : "(clean)");
}
await pool.end();
console.log(ok ? "RESULT: all steps ran" : "RESULT: something needs a look");
