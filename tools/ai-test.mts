// Asks the AI one tiny question through the server's own AI route, to prove the key and setting work. Costs a fraction of a cent.
// Usage:  thesystem-run tools/ai-test.mts
import { signToken } from "../server/auth.ts";
// Only backend functions may use the AI, so this uses the same short-lived backend token the functions get.
const token = signToken({ service: true }, process.env.JWT_SECRET!, 300);
const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/integration-endpoints/Core/InvokeLLM`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ prompt: "Reply with exactly: AI online" }) });
console.log("HTTP", r.status, (await r.text()).slice(0, 200));
