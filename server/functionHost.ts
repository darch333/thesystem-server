// Runs under Deno. Loads a backend function the first time it is called, then keeps it warm.
// Listens on loopback only; the main server is the only thing that talks to it.
import { installOutboundGate } from "./outboundGate.ts";
// Safe mode: nothing leaves this server except to FXRelayer, and only for the accounts named in FX_ALLOWED_LOGINS.
console.log("[gate]", JSON.stringify(installOutboundGate()));
const FUNCTIONS_DIR = Deno.env.get("FUNCTIONS_DIR")!;
const PORT = Number(Deno.env.get("HOST_PORT") || 8081);
const loaded = new Map<string, (req: Request) => Promise<Response>>();

async function load(name: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("bad function name");
  let fn = loaded.get(name);
  if (!fn) {
    const mod = await import(new URL(`file://${FUNCTIONS_DIR}/${name}/entry.ts`).href);
    fn = mod.default;
    if (typeof fn !== "function") throw new Error(`function ${name} has no default export`);
    loaded.set(name, fn!);
  }
  return fn!;
}

Deno.serve({ hostname: "127.0.0.1", port: PORT }, async (req) => {
  const url = new URL(req.url);
  const m = url.pathname.match(/^\/run\/([^/]+)$/);
  if (!m) return new Response("not found", { status: 404 });
  try {
    const fn = await load(m[1]);
    return await fn(req);
  } catch (e) {
    console.error(`[host] ${m[1]}:`, (e as Error)?.stack || e);
    return Response.json({ error: String((e as Error)?.message || e) }, { status: 500 });
  }
});
console.log(`[host] functions host on 127.0.0.1:${PORT}`);
