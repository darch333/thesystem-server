// Read-only: for each allowed feed account's open session, lists the broker's instrument names that contain the given text.
// Nothing secret is printed. Usage:  thesystem-run tools/session-symbols.mts NAS100 DJ30 SP500 GER40
import pg from "pg";
const pats = process.argv.slice(2).map((s) => s.toUpperCase());
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const logins = (process.env.FX_ALLOWED_LOGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const rows = (await pool.query(`SELECT data->>'mt5_login' l, data->>'mt5_server' s, data->>'fx_session_id' sid, data->>'label' label FROM e_fx_account WHERE data->>'fx_session_id' <> ''`)).rows
  .filter((r) => (!logins.length || logins.includes(r.l)) && r.label !== "LIVE TESTING");
await pool.end();
for (const r of rows) {
  const out: string[] = [];
  try {
    const res = await fetch(`https://fxrelayer.com:8443/sessions/${encodeURIComponent(r.sid)}/symbols?enabled_only=true&limit=1000`, { headers: { Authorization: `Bearer ${process.env.FXRELAYER_API_KEY}`, Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
    const p: any = await res.json().catch(() => null);
    const list: any[] = Array.isArray(p) ? p : (p?.data?.symbols ?? p?.data?.items ?? p?.data ?? p?.symbols ?? p?.items ?? []);
    const names = (Array.isArray(list) ? list : []).map((x: any) => String(x?.name ?? x?.symbol ?? x));
    out.push(`HTTP ${res.status}, ${names.length} symbols`);
    for (const pt of pats) out.push(`${pt}: ${names.filter((n) => n.toUpperCase().includes(pt)).slice(0, 8).join(" | ") || "none"}`);
  } catch (e: any) { out.push("error " + String(e?.message || e).slice(0, 100)); }
  console.log(`== ${r.l} ${r.s}\n${out.join("\n")}`);
}
