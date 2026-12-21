// Sign-up with email + password: a 6-digit code is emailed and checked; when email cannot be sent the member is let straight in.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import http from "node:http";
import { createClient } from "@base44/sdk";
import { createApp } from "./app.ts";

const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8"));
const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite();
await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const cfg = { port: 0, appId: "thesystem", jwtSecret: "test-secret", databaseUrl: "", liveMode: false, allowRegister: true, allowedOrigins: [], publicUrl: "" };
let mailOn = true; const sent: Record<string, string> = {};
const app: any = createApp({ cfg, db: { query: (s, p) => pg.query(s, p) as any }, meta, rls, runFunction: async () => ({}),
  sendOtpEmail: async (email, code) => { if (!mailOn) throw new Error("off"); sent[email] = code; } });
const srv = http.createServer(app.handler); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const serverUrl = `http://127.0.0.1:${(srv.address() as any).port}`;
let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const anon = createClient({ serverUrl, appId: "thesystem" });
const svc = createClient({ serverUrl, appId: "thesystem", serviceToken: app.signServiceToken() }).asServiceRole;

const r1: any = await anon.auth.register({ email: "a@x.com", password: "password123" });
t("register with email working: not marked verified, code emailed", r1.verified === false && /^\d{6}$/.test(sent["a@x.com"] || ""), { r1, sent });
let wrong = false; try { await anon.auth.verifyOtp({ email: "a@x.com", otpCode: "000000" === sent["a@x.com"] ? "111111" : "000000" }); } catch { wrong = true; }
t("wrong code refused", wrong);
const v: any = await anon.auth.verifyOtp({ email: "a@x.com", otpCode: sent["a@x.com"] });
t("right code returns a token", !!v.access_token && v.user.email === "a@x.com", v);
let reused = false; try { await anon.auth.verifyOtp({ email: "a@x.com", otpCode: sent["a@x.com"] }); } catch { reused = true; }
t("a code cannot be used twice", reused);
const li: any = await anon.auth.loginViaEmailPassword("a@x.com", "password123");
t("can then sign in with the password", !!li.access_token);

mailOn = false;
const r2: any = await anon.auth.register({ email: "b@x.com", password: "password123" });
t("email unavailable: member is let straight in (verified true + token)", r2.verified === true && !!r2.access_token, r2);
let rs = 0; try { await anon.auth.resendOtp("a@x.com"); } catch (e: any) { rs = e?.response?.status || 1; }
t("resend says so plainly when email is down", rs !== 0, rs);
await svc.entities.User.create({ email: "imported@x.com", full_name: "Imported", role: "user" });
let blocked = 0; try { await anon.auth.register({ email: "Imported@x.com", password: "password123" }); } catch (e: any) { blocked = 1; }
const cnt = (await pg.query(`select count(*)::int n from e_user where lower(data->>'email')='imported@x.com'`)).rows[0].n;
t("imported member pressing Create account is refused and no second record is made", blocked === 1 && cnt === 1, { blocked, cnt });
srv.close(); console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
