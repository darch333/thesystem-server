import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createClient } from "@base44/sdk";
import { createApp } from "./app.ts";
import { createIntegrations } from "./integrations.ts";

let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8")); const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const seen: any[] = [];
const fakeFetch: any = async (url: string, init: any) => { seen.push([url, JSON.parse(init.body), init.headers]); return url.includes("resend") ? new Response("{}", { status: 200 }) : new Response(JSON.stringify({ content: [{ type: "tool_use", input: { reply: "hi", handoff: false } }, { type: "text", text: "plain answer" }] }), { status: 200 }); };
const cfg: any = { port: 0, appId: "thesystem", jwtSecret: "s", databaseUrl: "", liveMode: false, allowRegister: true, allowedOrigins: [], publicUrl: "" };
const env: any = { RESEND_API_KEY: "rk", ANTHROPIC_API_KEY: "ak" };
const integ = createIntegrations({ cfg, filesDir: fs.mkdtempSync(path.join(os.tmpdir(), "files-")), env, fetchImpl: fakeFetch });
const app: any = createApp({ cfg, db: { query: (s, p) => pg.query(s, p) as any }, meta, rls, integrations: integ });
const srv = http.createServer(app.handler); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const url = `http://127.0.0.1:${(srv.address() as any).port}`; cfg.publicUrl = url;
const reg: any = await createClient({ serverUrl: url, appId: "thesystem" }).auth.register({ email: "a@x.com", password: "longpassword1" });
const A = createClient({ serverUrl: url, appId: "thesystem", token: reg.access_token });
const svc = createClient({ serverUrl: url, appId: "thesystem", serviceToken: app.signServiceToken() }).asServiceRole;

const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 5]);
const up: any = await A.integrations.Core.UploadPrivateFile({ file: new File([bytes], "shot.png", { type: "image/png" }) });
t("private upload returns a file_uri", /^private\/[0-9a-f]{32}\.png$/.test(up.file_uri), up);
const signed: any = await A.integrations.Core.CreateFileSignedUrl({ file_uri: up.file_uri, expires_in: 3600 });
const got = await fetch(signed.signed_url);
t("signed link downloads the same bytes", got.status === 200 && Buffer.compare(Buffer.from(await got.arrayBuffer()), Buffer.from(bytes)) === 0 && got.headers.get("content-type") === "image/png");
t("unsigned link refused", (await fetch(`${url}/files/${up.file_uri}`)).status === 403);
t("tampered signature refused", (await fetch(signed.signed_url.replace(/sig=./, "sig=Z"))).status === 403);
const expired: any = await A.integrations.Core.CreateFileSignedUrl({ file_uri: up.file_uri, expires_in: 30 });
const pub: any = await A.integrations.Core.UploadPublicFile({ file: new File([bytes], "face.jpg", { type: "image/jpeg" }) });
t("public file opens without a signature", (await fetch(pub.file_url)).status === 200, pub);
let anonBlocked = false; try { await createClient({ serverUrl: url, appId: "thesystem" }).integrations.Core.UploadPrivateFile({ file: new File([bytes], "x.png") }); } catch { anonBlocked = true; }
t("signed-out upload refused", anonBlocked);
let traversal = (await fetch(`${url}/files/private/..%2F..%2Fetc%2Fpasswd?exp=9999999999&sig=x`)).status; t("path tricks refused", traversal === 403 || traversal === 404, traversal);

// email and AI: blocked in safe mode, then allowed by name
let b1 = false; try { await svc.integrations.Core.SendEmail({ to: "x@y.com", subject: "s", body: "b" }); } catch { b1 = true; }
t("email blocked in safe mode", b1 && seen.length === 0, seen);
env.ALLOW_EMAIL = "true"; env.ALLOW_LLM = "true";
await svc.integrations.Core.SendEmail({ to: "x@y.com", subject: "Hello", body: "line1\nline2" });
t("email goes to Resend with the key held on the server", seen[0]?.[0].includes("resend") && seen[0][1].to[0] === "x@y.com" && seen[0][2].Authorization === "Bearer rk", seen[0]);
let b2 = false; try { await A.integrations.Core.SendEmail({ to: "x@y.com", subject: "s", body: "b" }); } catch { b2 = true; }
t("a member cannot send email", b2);
const obj: any = await svc.integrations.Core.InvokeLLM({ prompt: "hello", response_json_schema: { type: "object", properties: { reply: { type: "string" } } } });
t("AI with a schema returns the object", obj.reply === "hi" && seen[1][1].model === "claude-haiku-5-5" && seen[1][1].tool_choice?.name === "respond", [obj, seen[1]?.[1]]);
const txt: any = await svc.integrations.Core.InvokeLLM({ prompt: "hello" });
t("AI without a schema returns text", txt === "plain answer", txt);
let b3 = false; try { await A.integrations.Core.InvokeLLM({ prompt: "hi" }); } catch { b3 = true; }
t("a member cannot call the AI directly", b3);
srv.close(); console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
