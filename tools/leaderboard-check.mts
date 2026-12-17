// Phone-sized leaderboard check: runs the owner's read-only statsIntegrity sheet and prints a short summary.
// Usage:  cd /opt/thesystem && sudo thesystem-run tools/leaderboard-check.mts <owner-email>
// Makes no broker call and writes nothing. The sign-in token is made and used inside this tool and never printed.
import pg from "pg";
import { signToken } from "../server/auth.ts";
const email = (process.argv[2] || "").trim().toLowerCase();
if (!email) { console.error("usage: leaderboard-check.mts <owner-email>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email]);
await pool.end();
if (!u.rows[0]) { console.error("no member with that email"); process.exit(1); }
const token = signToken({ sub: u.rows[0].id }, process.env.JWT_SECRET!, 600);
const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/statsIntegrity`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}" });
const j: any = await r.json().catch(() => ({}));
if (!r.ok) { console.log(`HTTP ${r.status}: ${j.error || "failed"}`); process.exit(1); }
const g = j.giveaway;
if (!g) { console.log("No active giveaway/leaderboard found."); process.exit(0); }
console.log(`${g.name}\nWindow: ${String(g.starts_at).slice(0, 16)} to ${String(g.ends_at).slice(0, 16)}  min trades ${g.min_trades}`);
console.log(`Board built: ${String(g.snapshot_at || "").slice(0, 19)}  frozen: ${g.frozen_at ? "yes" : "no"}`);
console.log(`Entrants: ${g.entrants_total}`);
for (const [k, v] of Object.entries(g.counts || {})) console.log(`  ${g.labels?.[k] || k}: ${v}`);
const rc = g.reconcile || {};
console.log(`Balance check (ranked): ${rc.ranked_now}/${rc.ranked} reconcile (was ${rc.ranked_before} before cash clean-up); ignored cash rows ${g.ignored_cash_rows}`);
console.log(`Opening balance source: ${rc.on_ledger} ledger, ${rc.on_balance} balance`);
const chase = g.chase || [];
console.log(`\nNeeds attention: ${chase.length}`);
for (const c of chase.slice(0, 15)) console.log(`- ${c.name}: ${c.label} (board ${c.board_trades} vs actual ${c.raw_trades}) ${c.reason || ""}`);
const stale = (g.entrants || []).filter((e: any) => e.state === "ranked" && (e.last_ok_age_min == null || e.last_ok_age_min > 180));
console.log(`\nRanked but data older than 3h: ${stale.length}`);
for (const e of stale.slice(0, 10)) console.log(`- ${e.name}: last read ${e.last_ok_age_min == null ? "never" : Math.round(e.last_ok_age_min / 60) + "h ago"}`);
const top = (g.entrants || []).filter((e: any) => e.rank != null).sort((a: any, b: any) => a.rank - b.rank).slice(0, 10);
console.log(`\nTop ${top.length}:`);
for (const e of top) console.log(`${e.rank}. ${e.name}  ${e.gain_pct}%  trades ${e.board_trades}/${e.raw_trades}  ${e.reconciles_now ? "balance ok" : "BALANCE GAP " + e.ledger_gap}`);
