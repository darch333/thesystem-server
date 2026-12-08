// Adds members who joined Base44 after the last full export, from the "App Users" download (no id column), and refreshes
// a safe set of fields for existing members. Matches by email. Ids for new members are taken from their access request
// (user_id) or trading account (owner_user_id, matched by MT5 login) in the final export folder; otherwise a fresh id.
// Usage: tsx tools/import-new-users.mts <users.csv> <export-folder> [--dry]
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { parse } from "csv-parse/sync";

const [usersFile, dir, ...flags] = process.argv.slice(2);
if (!usersFile || !dir) { console.error("usage: import-new-users.mts <users.csv> <export-folder> [--dry]"); process.exit(2); }
const dry = flags.includes("--dry");
const rd = (f: string): Record<string, string>[] => fs.existsSync(f) && fs.statSync(f).size ? parse(fs.readFileSync(f, "utf8"), { columns: true, bom: true, relax_quotes: true, relax_column_count: true, skip_empty_lines: true }) : [];
const users = rd(usersFile);
const mt = rd(`${dir}/MTAccessRequest_export.csv`), fx = rd(`${dir}/FxAccount_export.csv`);
const idByEmail = new Map<string, string>(), idByLogin = new Map<string, string>();
for (const r of mt) { if (r.email && r.user_id) idByEmail.set(r.email.toLowerCase(), r.user_id); if (r.mt5_login && r.user_id) idByLogin.set(r.mt5_login, r.user_id); }
for (const r of fx) if (r.mt5_login && r.owner_user_id && !idByLogin.has(r.mt5_login)) idByLogin.set(r.mt5_login, r.owner_user_id);

const SAFE = ["role","username","bio","avatar_uri","group_id","signup_code","phone","account_name","mt5_login","mt5_server","access_code","details_needed","details_missing","details_needed_at","access_status","access_revoked_at","access_revoked_by","telegram_chat_id","telegram_username","last_active_at","terms_version","terms_accepted_at","full_name"];
const BOOL = new Set(["details_needed"]);
const ts = (v?: string) => (v ? (/(Z|[+-]\d\d:?\d\d)$/.test(v) ? v : `${v}Z`) : null);
const meta = JSON.parse(fs.readFileSync(new URL("../db/entities.json", import.meta.url), "utf8")).User;
const val = (k: string, raw: string): any => { const t = meta.fields?.[k]?.type; if (BOOL.has(k) || t === "boolean") return raw === "true" || raw === "TRUE" || raw === "1"; if (t === "number" || t === "integer") { const n = Number(raw); return Number.isFinite(n) ? n : raw; } if (t === "array" || t === "object") { try { return JSON.parse(raw); } catch { return raw; } } return raw; };
const full = (k: string, raw: string): any => { const t = meta.fields?.[k]?.type; return t === "array" || t === "object" || t === "boolean" || t === "number" || t === "integer" ? val(k, raw) : raw; };

const pg = (await import("pg")).default; const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const have = new Map<string, any>(); for (const r of (await pool.query(`SELECT id, data FROM ${meta.table}`)).rows) if (r.data?.email) have.set(String(r.data.email).toLowerCase(), r);
const usedIds = new Set((await pool.query(`SELECT id FROM ${meta.table}`)).rows.map((r: any) => r.id));
let added = 0, updated = 0, same = 0, mapped = 0, fresh = 0;
for (const u of users) {
  const email = (u.email || "").trim().toLowerCase(); if (!email) continue;
  const row = have.get(email);
  if (row) {
    const patch: Record<string, any> = {};
    for (const k of SAFE) { const raw = u[k]; if (raw === undefined || raw === "") continue; const v = val(k, raw); if (JSON.stringify(row.data[k]) !== JSON.stringify(v)) patch[k] = v; }
    if (!Object.keys(patch).length) { same++; continue; }
    updated++; if (!dry) await pool.query(`UPDATE ${meta.table} SET data = data || $2::jsonb, updated_date = now() WHERE id = $1`, [row.id, JSON.stringify(patch)]);
    continue;
  }
  let id = idByEmail.get(email) || (u.mt5_login ? idByLogin.get(u.mt5_login) : undefined);
  if (id && !usedIds.has(id)) mapped++; else { id = "6b" + randomBytes(11).toString("hex"); fresh++; }
  usedIds.add(id);
  const data: Record<string, any> = {};
  for (const [k, raw] of Object.entries(u)) { if (["created_date","updated_date","status"].includes(k) || raw === "") continue; data[k] = full(k, raw); }
  data.email = u.email.trim();
  added++; console.log(`  new member: ${email} (${id})`);
  if (!dry) await pool.query(`INSERT INTO ${meta.table}(id, created_date, updated_date, created_by, created_by_id, is_sample, data) VALUES ($1, COALESCE($2::timestamptz, now()), COALESCE($3::timestamptz, $2::timestamptz, now()), $4, $5, false, $6::jsonb)`, [id, ts(u.created_date), ts(u.updated_date), u.email.trim(), id, JSON.stringify(data)]);
}
const total = (await pool.query(`SELECT count(*)::int n FROM ${meta.table}`)).rows[0].n;
console.log(`${dry ? "DRY RUN - nothing written. " : ""}users file ${users.length}: new ${added} (${mapped} matched to their own id, ${fresh} given a fresh id), refreshed ${updated}, unchanged ${same}. Users table now holds ${total}`);
await pool.end();
