// Moves ONE member into a group: their user record, their access requests and their join rows all point at the new group together.
// Usage: thesystem-run tools/move-member-group.mts <member-email> <group-access-code>
import pg from "pg";
const [email, code] = process.argv.slice(2);
if (!email || !code) { console.error("usage: move-member-group.mts <email> <group-code>"); process.exit(2); }
const key = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (s: string, a: any[] = []) => (await pool.query(s, a)).rows;
const g = await q(`select id, data->>'name' name from e_group where upper(regexp_replace(coalesce(data->>'code_key',data->>'code'),'[^A-Za-z0-9]','','g'))=$1`, [key]);
if (g.length !== 1) { console.error(`found ${g.length} groups for code ${code}; nothing changed`); process.exit(1); }
const u = await q(`select id, data->>'group_id' gid from e_user where lower(data->>'email')=lower($1)`, [email]);
if (u.length !== 1) { console.error(`found ${u.length} members for ${email}; nothing changed`); process.exit(1); }
const old = u[0].gid ? (await q(`select data->>'name' name from e_group where id=$1`, [u[0].gid]))[0]?.name : "none";
console.log(`member ${email}: group ${old} -> ${g[0].name}`);
const set = `data = jsonb_set(data, '{group_id}', to_jsonb($1::text))`;
console.log("user rows:", (await pool.query(`update e_user set ${set} where id=$2`, [g[0].id, u[0].id])).rowCount);
console.log("access requests:", (await pool.query(`update e_m_t_access_request set ${set} where data->>'user_id'=$2`, [g[0].id, u[0].id])).rowCount);
console.log("join rows:", (await pool.query(`update e_client_request set ${set} where data->>'user_id'=$2`, [g[0].id, u[0].id])).rowCount);
await pool.end();
