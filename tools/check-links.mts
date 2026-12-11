// Read-only: for the three link groups, who is in each (by user record AND by access request), and exactly which 10x link a given member sees.
// Usage: thesystem-run tools/check-links.mts [member-email ...]
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (s: string, a: any[] = []) => (await pool.query(s, a)).rows;
const link = (u: any) => (u ? String(u).slice(-30) : "SYSTEM DEFAULT");
console.log("== groups with their own 10x link ==");
for (const g of await q(`select id, data->>'name' name, data->>'code' code, data->>'challenge_url' url, data->>'admin_user' lead from e_group where coalesce(data->>'challenge_url','')<>'' order by 2`)) {
  const byUser = (await q(`select count(*)::int n from e_user where data->>'group_id'=$1`, [g.id]))[0].n;
  const byReq = (await q(`select count(distinct data->>'user_id')::int n from e_m_t_access_request where data->>'group_id'=$1`, [g.id]))[0].n;
  const lead = g.lead ? (await q(`select data->>'email' e, data->>'group_id' gid from e_user where id=$1`, [g.lead]))[0] : null;
  console.log(`${g.name} | code ${g.code} | link …${link(g.url)} | users in group ${byUser} | members via access request ${byReq} | lead ${lead?.e || "none"} (lead's own group_id: ${lead?.gid || "none"})`);
}
for (const email of process.argv.slice(2)) {
  console.log(`== what ${email} sees ==`);
  const u = (await q(`select id, data->>'group_id' gid from e_user where lower(data->>'email')=lower($1)`, [email]))[0];
  if (!u) { console.log("no such member"); continue; }
  let gid = u.gid;
  const reqs = await q(`select data->>'group_id' gid, data->>'status' st from e_m_t_access_request where data->>'user_id'=$1 order by created_date desc limit 5`, [u.id]);
  if (!gid) gid = reqs.find((r) => r.gid)?.gid;
  const g = gid ? (await q(`select data->>'name' name, data->>'challenge_url' url from e_group where id=$1`, [gid]))[0] : null;
  console.log(`user.group_id=${u.gid || "none"} | latest requests: ${reqs.map((r) => r.st).join(",") || "none"} | resolves to group: ${g?.name || "NONE"} | 10x link shown: …${link(g?.url)}`);
}
await pool.end();
