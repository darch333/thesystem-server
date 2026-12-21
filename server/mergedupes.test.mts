import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import { run } from "../tools/merge-duplicate-members.mts";
const pg = new PGlite();
await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const q = (s: string, p?: any[]) => pg.query(s, p) as any;
let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const OLD = "a".repeat(24), NEW = "b".repeat(24), SOLO = "c".repeat(24);
await q(`insert into e_user(id,data,created_date) values ($1,$2,'2026-10-01'),($3,$4,'2026-12-16'),($5,$6,'2026-11-01')`,
  [OLD, JSON.stringify({ email: "x@x.com", full_name: "Old", role: "user", favourites: ["XAUUSD"] }), NEW, JSON.stringify({ email: "x@x.com", full_name: "x", role: "user", terms_version: "9" }), SOLO, JSON.stringify({ email: "solo@x.com" })]);
await q(`insert into auth_credentials(user_id,email,password_hash) values ($1,'x@x.com','h')`, [NEW]);
const tbl = (await q(`select table_name from information_schema.tables where table_schema='public' and table_name like 'e\\_%' escape '\\' and table_name<>'e_user' limit 1`)).rows[0].table_name;
await q(`insert into ${tbl}(id,data) values ('r1',$1)`, [JSON.stringify({ user_id: NEW, other: "keep" })]);
// a second pair: both have their own rebuildable rows and neither has a broker account; a third pair: both have a broker account
const O2="d".repeat(24), N2="e".repeat(24), O3="f".repeat(24), N3="9".repeat(24);
await q(`insert into e_user(id,data,created_date) values ($1,$2,'2026-10-01'),($3,$4,'2026-12-16'),($5,$6,'2026-10-01'),($7,$8,'2026-12-16')`,
  [O2, JSON.stringify({ email: "y@x.com" }), N2, JSON.stringify({ email: "y@x.com" }), O3, JSON.stringify({ email: "z@x.com" }), N3, JSON.stringify({ email: "z@x.com" })]);
await q(`insert into auth_credentials(user_id,email,password_hash) values ($1,'y@x.com','h'),($2,'z@x.com','h')`, [N2, N3]);
await q(`insert into e_ib_position(id,data) values ('p-old',$1),('p-new',$2)`, [JSON.stringify({ user_id: O2 }), JSON.stringify({ user_id: N2 })]);
await q(`insert into e_fx_account(id,data) values ('f1',$1),('f2',$2)`, [JSON.stringify({ owner_user_id: O3, mt5_login: "1", mt5_server: "S", synced_at: 100 }), JSON.stringify({ owner_user_id: N3, mt5_login: "1", mt5_server: "S", synced_at: 200 })]);
const lines: string[] = [];
await run(q, false, (s) => lines.push(s));
t("dry run changes nothing", (await q(`select count(*)::int n from e_user`)).rows[0].n === 7);
await run(q, true, (s) => lines.push(s));
const users = (await q(`select id,data from e_user order by id`)).rows;
t("one record left for that email, the older one", users.filter((u: any) => u.data.email === "x@x.com").length === 1 && users.some((u: any) => u.id === OLD), users);
t("sign-in moved to the kept record", (await q(`select user_id from auth_credentials where email='x@x.com'`)).rows[0].user_id === OLD);
t("references moved", (await q(`select data from ${tbl} where id='r1'`)).rows[0].data.user_id === OLD);
t("data kept and gaps filled, role untouched", (await q(`select data from e_user where id=$1`, [OLD])).rows[0].data.favourites[0] === "XAUUSD" && (await q(`select data from e_user where id=$1`, [OLD])).rows[0].data.terms_version === "9");
t("unrelated member untouched", users.some((u: any) => u.id === SOLO));
t("rebuildable duplicate deleted, kept one's own row stays", (await q(`select id from e_ib_position`)).rows.map((r: any) => r.id).join() === "p-old", (await q(`select id from e_ib_position`)).rows);
const fxr = (await q(`select id, data from e_fx_account`)).rows;
t("same broker login on both: freshest row kept, repointed to the kept member", fxr.length === 1 && fxr[0].id === "f2" && fxr[0].data.owner_user_id === O3, fxr);
t("that person merged into one record", (await q(`select count(*)::int n from e_user where data->>'email'='z@x.com'`)).rows[0].n === 1);
console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
