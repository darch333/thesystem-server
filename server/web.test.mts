// The app's screens served from this server, the sign-in set-up calls, and the member-reset path.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { createClient } from "@base44/sdk";
import { createApp } from "./app.ts";
import { setPassword } from "../tools/set-password.mts";

let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const APP = "6a74f2003f7b0b8c2e11b5c5";
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8")); const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const db: any = { query: (s: string, p?: any[]) => pg.query(s, p) };

// a tiny built site
const web = fs.mkdtempSync(path.join(os.tmpdir(), "web-")); fs.mkdirSync(path.join(web, "assets"));
fs.writeFileSync(path.join(web, "index.html"), "<html>app</html>");
const js = "console.log('hi');".repeat(50); fs.writeFileSync(path.join(web, "assets/app-abc.js"), js); fs.writeFileSync(path.join(web, "assets/app-abc.js.gz"), zlib.gzipSync(js));
fs.writeFileSync(path.join(os.tmpdir(), "secret-outside.txt"), "nope");

const cfg: any = { port: 0, appId: APP, jwtSecret: "s", databaseUrl: "", liveMode: false, allowRegister: false, allowedOrigins: [], publicUrl: "" };
const sent: string[] = [];
const app: any = createApp({ cfg, db, meta, rls, webDir: web, sendResetEmail: async (_e, tok) => { sent.push(tok); } });
const srv = http.createServer(app.handler); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const url = `http://127.0.0.1:${(srv.address() as any).port}`;

// ---- serving the screens ----
let r = await fetch(`${url}/`); t("home page is the app", r.status === 200 && (await r.text()).includes("app") && r.headers.get("cache-control") === "no-cache");
r = await fetch(`${url}/Dashboard/chart`); t("an app page address gets the app (its own routing takes over)", r.status === 200 && (await r.text()).includes("<html>"));
r = await fetch(`${url}/assets/app-abc.js`, { headers: { "accept-encoding": "identity" } }); t("script served, cached for a year", r.status === 200 && /immutable/.test(r.headers.get("cache-control") || "") && (await r.text()) === js);
r = await fetch(`${url}/assets/app-abc.js`, { headers: { "accept-encoding": "gzip" } }); t("compressed copy used when the browser accepts it", r.headers.get("content-encoding") === "gzip" && (await r.text()) === js);
r = await fetch(`${url}/assets/nope.js`); t("a missing script is a 404, not the app", r.status === 404);
r = await fetch(`${url}/..%2f..%2fsecret-outside.txt`); t("cannot read outside the folder", r.status !== 200 || !(await r.text()).includes("nope"));
r = await fetch(`${url}/api/apps/${APP}/nothing`); t("api addresses are never answered with the app", r.status === 404 && (r.headers.get("content-type") || "").includes("json"));
t("health still works", (await (await fetch(`${url}/health`)).json()).ok === true);

// ---- sign-in set-up calls the screens make ----
let j: any = await (await fetch(`${url}/api/apps/public/prod/public-settings/by-id/${APP}`)).json(); t("public settings answer", j.id === APP && typeof j.public_settings === "object", j);
j = await (await fetch(`${url}/api/apps/public/login-info/by-id/${APP}`)).json(); t("sign-in options answer: password sign-in on, no MFA", j.auth_config?.enable_username_password === true && j.auth_config?.mfa_policy === "none", j);
r = await fetch(`${url}/api/apps/${APP}/analytics/track/batch`, { method: "POST", body: "{}" }); t("usage pings accepted quietly", r.status === 200);
r = await fetch(`${url}/api/app-logs/${APP}/log-user-in-app/Home`, { method: "POST", body: "{}" }); t("page-visit pings accepted quietly", r.status === 200);

// ---- a member who came over from Base44 (no password here yet) can set one by email reset ----
await db.query(`INSERT INTO e_user(id, created_by, created_by_id, is_sample, data) VALUES ('6ad2424d581eedda7fa0d516','x','x',false,$1::jsonb)`, [JSON.stringify({ email: "Member@Example.com", full_name: "M", role: "user" })]);
const anon = createClient({ serverUrl: url, appId: APP });
let refused = false; try { await anon.auth.loginViaEmailPassword("member@example.com", "whatever123"); } catch { refused = true; } t("imported member cannot sign in before setting a password", refused);
await anon.auth.resetPasswordRequest("member@example.com");
t("reset email is sent for an imported member", sent.length === 1, sent);
let tooShort = false; try { await anon.auth.resetPassword({ resetToken: sent[0], newPassword: "short" }); } catch { tooShort = true; } t("short new password refused", tooShort);
await anon.auth.resetPassword({ resetToken: sent[0], newPassword: "a-good-password-1" });
const login: any = await createClient({ serverUrl: url, appId: APP }).auth.loginViaEmailPassword("MEMBER@example.com", "a-good-password-1");
t("then they sign in, with the same id they had on Base44", login.user?.id === "6ad2424d581eedda7fa0d516", login.user);
const me = createClient({ serverUrl: url, appId: APP, token: login.access_token }); const who: any = await me.auth.me();
t("and the screens' own 'who am I' call returns their record", who.email === "Member@Example.com" && who.role === "user", who);
await anon.auth.resetPasswordRequest("nobody@example.com"); t("unknown email gets no email and no error", sent.length === 1);

// ---- set-password tool ----
await setPassword(db, "member@example.com", "typed-at-keyboard-1");
const again: any = await createClient({ serverUrl: url, appId: APP }).auth.loginViaEmailPassword("member@example.com", "typed-at-keyboard-1");
t("set-password tool replaces the password", !!again.access_token);
let noMember = false; try { await setPassword(db, "ghost@example.com", "longenough1"); } catch { noMember = true; } t("set-password refuses an unknown member", noMember);
let shortPw = false; try { await setPassword(db, "member@example.com", "short"); } catch { shortPw = true; } t("set-password refuses a short password", shortPw);

srv.close(); console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
