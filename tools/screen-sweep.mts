// Calls the read-only screen functions as the account owner and reports which answer properly. Changes nothing.
// Usage:  thesystem-run tools/screen-sweep.mts [member-email]    (default: the owner of the demo broker account)
import pg from "pg";
import { signToken } from "../server/auth.ts";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const email = process.argv[2];
let uid: string | undefined;
if (email) uid = (await pool.query(`select id from e_user where lower(data->>'email')=$1`, [email.toLowerCase()])).rows[0]?.id;
else uid = (await pool.query(`select data->>'owner_user_id' id from e_fx_account where data->>'mt5_login'='1610132509' limit 1`)).rows[0]?.id;
await pool.end(); if (!uid) { console.error("no such member"); process.exit(1); }
const token = signToken({ sub: uid }, process.env.JWT_SECRET!, 600);
const base = `http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/`;
const READS: [string, any][] = [
  ["accessState", {}], ["adminMembers", {}], ["adminIbs", {}], ["adminAdmins", {}], ["mainAdmins", {}], ["adminAudit", {}],
  ["myGroup", {}], ["groupMembers", {}], ["groupAdminOverview", {}], ["groupOwnerProfiles", {}], ["mtAccessBoard", {}],
  ["loungeStats", {}], ["loungeWinners", {}], ["signalFeed", {}], ["dailyWinRate", {}], ["scannerSignalRate", {}],
  ["onboardingVideo", {}], ["designAccess", {}], ["symbolDataIssues", {}], ["tradeAccounts", {}], ["newsCalendar", {}], ["fxSymbols", {}],
];
let bad = 0;
for (const [fn, body] of READS) {
  const t0 = Date.now(); let line: string;
  try { const r = await fetch(base + fn, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); const t = await r.text();
    const ok = r.status === 200; if (!ok) bad++;
    line = `${ok ? "ok  " : "FAIL"} ${fn.padEnd(20)} HTTP ${r.status}  ${Date.now() - t0}ms  ${t.length}b  ${ok ? "" : t.slice(0, 140).replace(/\s+/g, " ")}`;
  } catch (e: any) { bad++; line = `FAIL ${fn.padEnd(20)} ${e?.message}`; }
  console.log(line);
}
console.log(bad ? `${bad} need a look` : "all answered");
