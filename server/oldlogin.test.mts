// A member who came over from Base44 with no password here signs in once with the old password; after that the old system is never asked.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import http from "node:http";
import { createClient } from "@base44/sdk";
import { createApp } from "./app.ts";

const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8"));
const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite();
await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const cfg = { port: 0, appId: "thesystem", jwtSecret: "test-secret", databaseUrl: "", liveMode: false, allowRegister: false, allowedOrigins: [], publicUrl: "" };
let asked = 0;
const app: any = createApp({ cfg, db: { query: (s, p) => pg.query(s, p) as any }, meta, rls, runFunction: async () => ({}),
  checkOldLogin: async (email, pw) => { asked++; return email === "old@x.com" && pw === "old-password-1"; } });
const srv = http.createServer(app.handler); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const serverUrl = `http://127.0.0.1:${(srv.address() as any).port}`;
let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const svc = createClient({ serverUrl, appId: "thesystem", serviceToken: app.signServiceToken() }).asServiceRole;
await svc.entities.User.create({ email: "old@x.com", full_name: "Old", role: "user" });
await svc.entities.User.create({ email: "other@x.com", full_name: "Other", role: "user" });
const anon = createClient({ serverUrl, appId: "thesystem" });
const fails = async (e: string, p: string) => { try { await anon.auth.loginViaEmailPassword(e, p); return false; } catch { return true; } };

t("wrong old password is refused", await fails("old@x.com", "nope-nope-nope"));
t("someone who is not a member is refused and the old system is not asked", await fails("ghost@x.com", "old-password-1") && asked === 1);
const first: any = await anon.auth.loginViaEmailPassword("old@x.com", "old-password-1");
t("old password lets an imported member straight in", !!first.access_token && first.user.email === "old@x.com", first);
const before = asked;
const second: any = await anon.auth.loginViaEmailPassword("old@x.com", "old-password-1");
t("second sign-in uses the stored password, old system not asked", !!second.access_token && asked === before, { asked, before });
t("a wrong password after that is refused without asking the old system", await fails("old@x.com", "nope-nope-nope") && asked === before);
t("another member's password does not work for them", await fails("other@x.com", "old-password-1"));
srv.close(); console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
