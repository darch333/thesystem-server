import { installOutboundGate } from "./outboundGate.ts";
const calls: string[] = [];
const fake: any = { fetch: null, WebSocket: class { constructor(public u: string) {} } };
const real: typeof fetch = async (i: any, init?: any) => {
  const u = String(i instanceof URL ? i.href : i); calls.push((init?.method || "GET") + " " + u);
  if (u.endsWith("/sessions") && (init?.method || "GET") === "POST") return Response.json({ ok: true, data: { session_id: "S-DEMO" } });
  if (u.endsWith("/sessions")) return Response.json({ data: [{ id: "S-LIVE", login: "999" }, { id: "S-EXIST", login: "111" }] });
  return Response.json({ ok: true });
};
const env: Record<string, string> = { FX_ALLOWED_LOGINS: "111,222" };
installOutboundGate({ env: (k) => env[k] ?? "", realFetch: real, target: fake });
const B = "https://fxrelayer.com:8443";
const fails = async (p: Promise<unknown>) => { try { const r: any = await p; return r?.status === 404 && r.headers.get("x-safe-mode") === "blocked"; } catch (e: any) { return !!e.safeMode; } };
const ok = async (p: Promise<unknown>) => { try { await p; return true; } catch { return false; } };
const t: [string, boolean][] = [];
t.push(["news allowed", await ok(fake.fetch(B + "/news/forex"))]);
t.push(["telegram blocked", await fails(fake.fetch("https://api.telegram.org/bot1/sendMessage", { method: "POST" }))]);
t.push(["loopback allowed", await ok(fake.fetch("http://127.0.0.1:8080/x"))]);
t.push(["open other login blocked", await fails(fake.fetch(B + "/sessions", { method: "POST", body: JSON.stringify({ login: "999" }) }))]);
t.push(["open without body blocked", await fails(fake.fetch(B + "/sessions", { method: "POST" }))]);
t.push(["open allowed login", await ok(fake.fetch(B + "/sessions", { method: "POST", body: JSON.stringify({ login: "111" }) }))]);
t.push(["use own new session", await ok(fake.fetch(B + "/sessions/S-DEMO/positions"))]);
t.push(["close own new session", await ok(fake.fetch(B + "/sessions/S-DEMO", { method: "DELETE" }))]);
t.push(["touch live session blocked", await fails(fake.fetch(B + "/sessions/S-LIVE/positions"))]);
t.push(["close live session blocked", await fails(fake.fetch(B + "/sessions/S-LIVE", { method: "DELETE" }))]);
t.push(["listing allowed", await ok(fake.fetch(B + "/sessions"))]);
t.push(["listing hides other accounts' sessions", await (async () => { const d: any = await (await fake.fetch(B + "/sessions")).json(); const ids = d.data.map((x: any) => x.id); return ids.includes("S-EXIST") && !ids.includes("S-LIVE"); })()]);
t.push(["adopt listed own session", await ok(fake.fetch(B + "/sessions/S-EXIST/orders"))]);
t.push(["still blocks live after listing", await fails(fake.fetch(B + "/sessions/S-LIVE/orders", { method: "POST" }))]);
t.push(["unknown fx path blocked", await fails(fake.fetch(B + "/admin"))]);
t.push(["websocket to relay blocked", await (async () => { try { new fake.WebSocket("wss://fxrelayer.com:8443/stream"); return false; } catch (e: any) { return !!e.safeMode; } })()]);
// The price stream: allowed only as an upgrade, and only for an allowed account's session (checked on the subscribe message)
const sent: string[] = [];
class FakeStreamWS { l: Record<string, any[]> = {}; constructor(public u: string, public o: any) { setTimeout(() => (this.l.open || []).forEach((f) => f({})), 0); } addEventListener(t: string, f: any) { (this.l[t] ||= []).push(f); } send(d: string) { sent.push(d); } close() {} }
const fake3: any = { fetch: null, WebSocket: class {} };
installOutboundGate({ env: (k) => env[k] ?? "", realFetch: real, target: fake3, wsCtor: FakeStreamWS });
const UP = { headers: { Upgrade: "websocket", Connection: "Upgrade", Authorization: "Bearer k", "Sec-WebSocket-Protocol": "fxrelayer.v1" } };
t.push(["stream without upgrade blocked", await fails(fake3.fetch(B + "/stream"))]);
await fake3.fetch(B + "/sessions", { method: "POST", body: JSON.stringify({ login: "111" }) });
const sr: any = await fake3.fetch(B + "/stream", UP);
t.push(["stream opens as an upgrade", !!sr.webSocket]);
sr.webSocket.send(JSON.stringify({ type: "subscribe", session_id: "S-DEMO", symbols: ["EURUSD"] }));
t.push(["stream subscribe for allowed session sent", sent.length === 1]);
t.push(["stream subscribe for someone else's session refused", await (async () => { try { sr.webSocket.send(JSON.stringify({ type: "subscribe", session_id: "S-LIVE" })); return false; } catch (e: any) { return !!e.safeMode && sent.length === 1; } })()]);
const fake4: any = { fetch: null, WebSocket: class {} };
installOutboundGate({ env: () => "", realFetch: real, target: fake4, wsCtor: FakeStreamWS });
t.push(["stream blocked when no account is allowed", await fails(fake4.fetch(B + "/stream", UP))]);
// A fresh process (no earlier listing) must still recognise an allowed account's older session, and still refuse everyone else's
const fake2: any = { fetch: null, WebSocket: class {} };
installOutboundGate({ env: (k) => env[k] ?? "", realFetch: real, target: fake2 });
t.push(["after restart: allowed account's older session recognised", await ok(fake2.fetch(B + "/sessions/S-EXIST/account"))]);
t.push(["after restart: someone else's session still blocked", await fails(fake2.fetch(B + "/sessions/S-LIVE/account"))]);
let bad = 0; for (const [n, p] of t) { console.log(p ? "PASS" : "FAIL", n); if (!p) bad++; }
const none = installOutboundGate({ env: (k) => (k === "LIVE_MODE" ? "true" : ""), target: { fetch: real } });
console.log(none.active === false ? "PASS live mode leaves everything alone" : "FAIL live mode"); if (none.active) bad++;
Deno.exit(bad ? 1 : 0);
