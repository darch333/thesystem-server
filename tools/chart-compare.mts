// Compares the stored candles with the broker's own for one instrument and timeframe, and reports what could look broken.
// Read-only. Usage:  thesystem-run tools/chart-compare.mts <member-email> EURUSD M5 [slots]
import pg from "pg";
import { signToken } from "../server/auth.ts";
const [email, symbol, tf, slotsArg] = process.argv.slice(2); const slots = Number(slotsArg) || 600;
const STEP: Record<string, number> = { M1: 6e4, M5: 3e5, M15: 9e5, M30: 18e5, H1: 36e5, H4: 144e5, D1: 864e5 }; const step = STEP[tf] || 3e5;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email.trim().toLowerCase()]); await pool.end();
const token = signToken({ sub: u.rows[0].id }, process.env.JWT_SECRET!, 600);
const call = async (fn: string, body: any) => (await (await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/api/apps/${process.env.APP_ID}/functions/${fn}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).json()) as any;
const iso = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");
const report = (name: string, bars: any[]) => {
  const b = [...bars].sort((x, y) => x[0] - y[0]);
  if (!b.length) { console.log(`${name}: no bars`); return; }
  let off = 0, dup = 0, bad = 0, gaps: string[] = [];
  const g0 = ((b[b.length - 1][0] % step) + step) % step;
  for (let i = 0; i < b.length; i++) {
    const [t, o, h, l, c] = b[i];
    if (((t % step) + step) % step !== g0) off++;
    if (i && t === b[i - 1][0]) dup++;
    if (!(h >= l && o <= h + 1e-9 && o >= l - 1e-9 && c <= h + 1e-9 && c >= l - 1e-9 && o > 0 && c > 0)) bad++;
    if (i && t - b[i - 1][0] > step * 1.6) gaps.push(`${iso(b[i - 1][0])}→${iso(t)}`);
  }
  console.log(`${name}: ${b.length} bars  first ${iso(b[0][0])}  last ${iso(b[b.length - 1][0])} UTC  off-grid ${off}  duplicate ${dup}  invalid ${bad}  gaps ${gaps.length}${gaps.length ? " (" + gaps.slice(-6).join(", ") + ")" : ""}`);
  console.log(`   newest: ${b.slice(-3).map((x) => `${iso(x[0])} c=${x[4]}`).join(" | ")}`);
};
const s = await call("storedBars", { symbol, timeframe: tf, limit: slots }); report("STORED ", s.bars || []);
const k = await call("brokerChart", { mode: "history", symbol, timeframe: tf, slots }); report("BROKER ", k.bars || []);
console.log(`now ${iso(Date.now())} UTC`);
