// Continue with Google, against a pretend Google.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import http from "node:http";
import { createApp } from "./app.ts";
import { createGoogle } from "./google.ts";
import { verifyToken } from "./auth.ts";

const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8"));
const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite();
await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const cfg = { port: 0, appId: "thesystem", jwtSecret: "test-secret", databaseUrl: "", liveMode: false, allowRegister: false, allowedOrigins: [], publicUrl: "https://app.example.com" };
let googleEmail = "member@x.com", verified = true, aud = "cid";
const fakeFetch: any = async () => {
  const payload = Buffer.from(JSON.stringify({ aud, iss: "https://accounts.google.com", email: googleEmail, email_verified: verified, name: "Mem Ber" })).toString("base64url");
  return new Response(JSON.stringify({ id_token: `x.${payload}.y` }), { status: 200 });
};
const google = createGoogle({ clientId: "cid", clientSecret: "sec", appUrl: "https://app.example.com", allowedOrigins: [], jwtSecret: cfg.jwtSecret, fetch: fakeFetch });
const app: any = createApp({ cfg, db: { query: (s, p) => pg.query(s, p) as any }, meta, rls, runFunction: async () => ({}), google });
const srv = http.createServer(app.handler); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const base = `http://127.0.0.1:${(srv.address() as any).port}`;
let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
await pg.query(`INSERT INTO e_user(id,data) VALUES ('u1', '{"email":"member@x.com","role":"user"}')`);
const get = (p: string, cookie = "") => fetch(base + p, { redirect: "manual", headers: cookie ? { cookie } : {} });
const begin = async (from: string) => {
  const r = await get(`/api/apps/auth/login?app_id=thesystem&from_url=${encodeURIComponent(from)}`);
  const loc = new URL(r.headers.get("location")!); const ck = (r.headers.get("set-cookie") || "").split(";")[0];
  return { r, loc, ck, state: loc.searchParams.get("state")! };
};

const a = await begin("https://app.example.com/dashboard");
t("sends the browser to Google with the right client and return address", a.loc.host === "accounts.google.com" && a.loc.searchParams.get("client_id") === "cid" && a.loc.searchParams.get("redirect_uri") === "https://app.example.com/api/apps/auth/google/callback", a.loc.href);
const ok = await get(`/api/apps/auth/google/callback?code=abc&state=${a.state}`, a.ck);
const okLoc = new URL(ok.headers.get("location")!);
t("a member comes back to the page they were on with a sign-in token", okLoc.pathname === "/dashboard" && verifyToken(okLoc.searchParams.get("access_token") || "", "test-secret")?.sub === "u1", okLoc.href);

const b = await begin("https://app.example.com/");
const other = await get(`/api/apps/auth/google/callback?code=abc&state=${b.state}`, "g_nonce=somebodyelse");
t("a different browser than the one that started it is refused", new URL(other.headers.get("location")!).searchParams.get("google_error") === "expired");

googleEmail = "stranger@x.com";
const c = await begin("https://app.example.com/");
const stranger = await get(`/api/apps/auth/google/callback?code=abc&state=${c.state}`, c.ck);
const sl = new URL(stranger.headers.get("location")!);
t("someone who is not a member gets no token", sl.pathname === "/login" && sl.searchParams.get("google_error") === "not_a_member" && !sl.searchParams.get("access_token"), sl.href);
t("and no account was made", (await pg.query(`SELECT 1 FROM e_user WHERE data->>'email'='stranger@x.com'`)).rows.length === 0);

googleEmail = "member@x.com"; verified = false;
const d = await begin("https://app.example.com/");
const unv = await get(`/api/apps/auth/google/callback?code=abc&state=${d.state}`, d.ck);
t("an unverified Google email is refused", new URL(unv.headers.get("location")!).searchParams.get("google_error") === "not_verified");
verified = true;

const e = await begin("https://evil.example.net/steal");
const ev = await get(`/api/apps/auth/google/callback?code=abc&state=${e.state}`, e.ck);
const evl = new URL(ev.headers.get("location")!);
t("a return link to another site is ignored: token goes only to this app", evl.origin === "https://app.example.com", evl.href);

const f = await get(`/api/apps/auth/google/callback?error=access_denied&state=${(await begin("/")).state}`, "");
t("cancelling at Google lands back on the login page", new URL(f.headers.get("location")!).pathname === "/login");
const lo = await get(`/api/apps/auth/logout?from_url=${encodeURIComponent("https://app.example.com/login")}`);
t("logout sends the browser back to where it came from", lo.status === 302 && lo.headers.get("location") === "https://app.example.com/login", lo.headers.get("location"));
const lo2 = await get(`/api/apps/auth/logout?from_url=${encodeURIComponent("https://evil.example.net/")}`);
t("logout never sends the browser to another site", lo2.headers.get("location") === "https://app.example.com/", lo2.headers.get("location"));
const info: any = await (await fetch(`${base}/api/apps/public/prod/login-info`)).json().catch(() => ({}));
srv.close(); console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
