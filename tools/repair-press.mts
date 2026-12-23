// The owner's "Repair connections" press, from the server. Usage: thesystem-run tools/repair-press.mts preview | repair
// preview lists who would be touched (touches nothing). repair needs a fresh preview, tries at most 15 members, 3 at a time, 20 s between batches.
import { signToken } from "../server/auth.ts";
const mode = process.argv[2] === "repair" ? "repair" : "preview";
const OWNER = "6a74f2003f7b0b8c2e11b5c6";
const token = signToken({ sub: OWNER }, process.env.JWT_SECRET!, 900);
const call = async (m: string) => { const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/repairConnections`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ mode: m }) }); const t = await r.text(); return `HTTP ${r.status} ${t.slice(0, 3500)}`; };
if (mode === "repair") console.log("preview:", (await call("preview")).slice(0, 1500), "\n");
console.log(mode + ":", await call(mode));
