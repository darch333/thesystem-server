// Retries every MT5 account that failed to connect, using the app's own reconnect run (autoReconnect), as the owner.
// It skips LIVE TESTING, staff, accounts a member switched off, and accounts whose password/server a retry cannot fix.
// Usage: thesystem-run tools/reconnect-run.mts start | status
// If the timed workflow "MT5 Reconnect Run" is not enabled on this server, start also works through the queue itself (5 accounts, 20 s apart, per round).
import { signToken } from "../server/auth.ts";
const mode = process.argv[2] || "status";
const OWNER = "6a74f2003f7b0b8c2e11b5c6";
const token = signToken({ sub: OWNER }, process.env.JWT_SECRET!, 3000);
const call = async (body: any) => { const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/autoReconnect`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); const t = await r.text(); try { return JSON.parse(t); } catch { return { error: t.slice(0, 200) }; } };
if (mode === "status") { console.log(JSON.stringify(await call({ action: "status" }))); process.exit(0); }
const en = (process.env.WORKFLOWS_ENABLED || "").trim();
const timed = en === "all" || /MT5 Reconnect Run/i.test(en);
const s = await call({ action: "start" });
console.log("start:", JSON.stringify(s));
if (!s.ok) process.exit(1);
if (timed) { console.log("The timed workflow is on: it keeps going by itself. Check with: reconnect-run.mts status"); process.exit(0); }
console.log("Timed workflow is off, working through the queue here (leave this window open).");
for (let i = 0; i < 60; i++) {
  const t = await call({ action: "tick" });
  console.log(`tick ${i + 1}:`, JSON.stringify({ attempted: t.attempted, left: t.left, more: t.more, hold: t.hold, skipped: t.skipped, stop: t.stop }));
  if (!t.ok || !t.more || t.hold) break;
  await new Promise((r) => setTimeout(r, 15000));
}
console.log("final:", JSON.stringify(await call({ action: "status" })));
