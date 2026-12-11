// Read-only: every group with its name, access code, member count and whether it has its own 10x link.
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`SELECT g.id, g.data->>'name' name, g.data->>'code' code, coalesce(g.data->>'challenge_url','') link, coalesce(g.data->>'autocopier_url','') ac, (SELECT count(*) FROM e_user u WHERE u.data->>'group_id'=g.id)::int members FROM e_group g ORDER BY lower(g.data->>'name')`);
for (const x of r.rows) console.log(`${x.name} | code ${x.code} | members ${x.members} | 10x link: ${x.link ? x.link.slice(-34) : "none"} | autocopier link: ${x.ac ? x.ac.slice(-34) : "none"}`);
await pool.end();
