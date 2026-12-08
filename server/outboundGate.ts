// Safe-mode checkpoint for everything the backend functions send out of this server. Runs under Deno, before any function loads.
//  - Nothing leaves except to this server itself and to FXRelayer.
//  - FXRelayer: the news feed is open; a session may be opened, read or closed ONLY for a broker login named in FX_ALLOWED_LOGINS
//    (comma list). Sessions that belong to anyone else (including the live Base44 engine's) can be listed but never touched.
//  - Live sockets (WebSocket) are blocked except to this server and the FXRelayer price stream (read-only quotes), which may only be
//    subscribed for an allowed account's session.
// Off entirely when LIVE_MODE=true. Telegram, email, push and every other host are refused while it is on.
type Fetch = typeof fetch;
export function installOutboundGate(o: { env?: (k: string) => string; realFetch?: Fetch; target?: any; wsCtor?: any } = {}) {
  const env = o.env ?? ((k: string) => Deno.env.get(k) ?? "");
  const target = o.target ?? globalThis;
  if (env("LIVE_MODE") === "true") {
    // Live mode: nothing is gated, but the FXRelayer price stream still needs the bridge that hands back a real WebSocket as
    // response.webSocket (a plain Deno fetch of an upgrade request just returns 400). Everything else passes straight through.
    const liveFetch: Fetch = o.realFetch ?? target.fetch.bind(target);
    const LiveWS: any = o.wsCtor ?? target.WebSocket;
    target.fetch = async (input: any, init?: any) => {
      const req: Request | null = typeof Request !== "undefined" && input instanceof Request ? input : null;
      const url = new URL(req ? req.url : input instanceof URL ? input.href : String(input));
      const h = new Headers(init?.headers ?? req?.headers);
      if (/(^|\.)fxrelayer\.com$/i.test(url.hostname) && url.pathname.replace(/\/+$/, "") === "/stream" && (h.get("upgrade") || "").toLowerCase() === "websocket" && LiveWS) {
        const headers: Record<string, string> = {}; h.forEach((v, k) => { if (!["upgrade", "connection", "sec-websocket-protocol", "host"].includes(k.toLowerCase())) headers[k] = v; });
        const proto = h.get("sec-websocket-protocol") || undefined;
        const ws = new LiveWS(url.href.replace(/^http/i, "ws"), { protocols: proto ? [proto] : [], headers });
        await new Promise<void>((ok, bad) => { ws.addEventListener("open", () => ok(), { once: true }); ws.addEventListener("error", (e: any) => bad(new Error(`stream handshake failed: ${String(e?.message || "socket error").slice(0, 100)}`)), { once: true }); });
        const bridge = { accept() {}, addEventListener: (t: string, f: any) => ws.addEventListener(t, f), close: (c?: number, r?: string) => ws.close(c, r), send: (d: any) => ws.send(d) };
        const out: any = new Response(null, { status: 200 }); out.webSocket = bridge; return out;
      }
      return liveFetch(input, init);
    };
    return { active: false, streamBridge: true } as const;
  }
  const allowedLogins = new Set(env("FX_ALLOWED_LOGINS").split(",").map((s) => s.trim()).filter(Boolean));
  const allowedSessions = new Set<string>();
  let lastRefresh = 0;
  const seenBlocked = new Map<string, number>();
  const logBlocked = (what: string) => { const k = what.replace(/\/sessions\/[^/]+/, "/sessions/…"); if (Date.now() - (seenBlocked.get(k) ?? 0) > 60000) { seenBlocked.set(k, Date.now()); console.log(`[gate] not forwarded: ${k}`); } };
  const realFetch: Fetch = o.realFetch ?? target.fetch.bind(target);
  const StreamWS: any = o.wsCtor ?? target.WebSocket;
  const loopback = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
  const refuse = (what: string) => Object.assign(new Error(`safe mode: ${what} is blocked`), { safeMode: true });
  const learn = (list: any[]) => { for (const s of list) { const login = String(s?.login ?? s?.login_str ?? ""); if (s?.id && allowedLogins.has(login)) allowedSessions.add(String(s.id)); } };

  target.fetch = async (input: any, init?: any) => {
    const req: Request | null = typeof Request !== "undefined" && input instanceof Request ? input : null;
    const url = new URL(req ? req.url : input instanceof URL ? input.href : String(input));
    const method = String(init?.method || req?.method || "GET").toUpperCase();
    if (loopback.has(url.hostname)) return realFetch(input, init);
    if (!/(^|\.)fxrelayer\.com$/i.test(url.hostname)) throw refuse(`request to ${url.hostname}`);
    const path = url.pathname.replace(/\/+$/, "");
    if (method === "GET" && path === "/news/forex") return realFetch(input, init);
    if (method === "GET" && path === "/sessions") {
      const res = await realFetch(input, init);
      // Learn which sessions are an allowed account's, then hand the caller ONLY those: other accounts' sessions are invisible here,
      // so nothing can adopt, probe or close one (the live engine's sessions included).
      try {
        const d = await res.clone().json(); const list: any[] = Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : [];
        learn(list); const mine = list.filter((x) => allowedLogins.has(String(x?.login ?? x?.login_str ?? "")));
        return Response.json(Array.isArray(d) ? mine : { ...d, data: mine }, { status: res.status });
      } catch { return res; }
    }
    if (method === "POST" && path === "/sessions") {
      let login = "";
      try { const raw = init?.body ?? (req ? await req.clone().text() : ""); login = String(JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw))?.login ?? ""); } catch { /* unreadable body is refused below */ }
      if (!login || !allowedLogins.has(login)) throw refuse("opening a broker session for an account that is not on the allowed list");
      const res = await realFetch(input, init);
      try { const d = await res.clone().json(); const id = d?.data?.session_id || d?.session_id; if (id) allowedSessions.add(String(id)); } catch { /* nothing to learn */ }
      return res;
    }
    if (method === "GET" && path === "/stream") {
      // The live price stream: read-only quotes, opened as a real WebSocket and handed back the way the platform's own runtime does
      // (response.webSocket). It may only be subscribed for an allowed account's session - checked on the subscribe message itself.
      const h = new Headers(init?.headers ?? req?.headers);
      if (!allowedLogins.size || (h.get("upgrade") || "").toLowerCase() !== "websocket" || !StreamWS) throw refuse("the price stream");
      const headers: Record<string, string> = {}; h.forEach((v, k) => { if (!["upgrade", "connection", "sec-websocket-protocol", "host"].includes(k.toLowerCase())) headers[k] = v; });
      const proto = h.get("sec-websocket-protocol") || undefined;
      const ws = new StreamWS(url.href.replace(/^http/i, "ws"), { protocols: proto ? [proto] : [], headers });
      await new Promise<void>((ok, bad) => { ws.addEventListener("open", () => ok(), { once: true }); ws.addEventListener("error", (e: any) => bad(new Error(`stream handshake failed: ${String(e?.message || "socket error").slice(0, 100)}`)), { once: true }); });
      const bridge = {
        accept() {},
        addEventListener: (t: string, f: any) => ws.addEventListener(t, f),
        close: (c?: number, r?: string) => ws.close(c, r),
        send(data: any) {
          let sid = ""; try { const m = JSON.parse(String(data)); if (m?.type === "subscribe") sid = String(m.session_id ?? ""); } catch { /* not a subscribe */ }
          if (sid && !allowedSessions.has(sid)) { logBlocked("stream subscribe for a session that is not an allowed account's"); try { ws.close(1008, "safe mode"); } catch { /* closed */ } throw refuse("a stream subscription for an account that is not on the allowed list"); }
          ws.send(data);
        },
      };
      const out: any = new Response(null, { status: 200 }); out.webSocket = bridge; return out;
    }
    const m = path.match(/^\/sessions\/([^/]+)(\/.*)?$/);
    if (m && !allowedSessions.has(decodeURIComponent(m[1])) && allowedLogins.size && Date.now() - lastRefresh > 15000) {
      // A session opened before this process started (saved on the account) is not known yet: ask who owns it, at most every 15 seconds.
      lastRefresh = Date.now();
      try { const r = await realFetch(`${url.origin}/sessions`, { headers: { Authorization: `Bearer ${env("FXRELAYER_API_KEY")}`, Accept: "application/json" }, signal: AbortSignal.timeout(15000) }); const d = await r.json(); learn(Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : []); } catch { /* stays blocked */ }
    }
    if (m && allowedSessions.has(decodeURIComponent(m[1]))) return realFetch(input, init);
    // Not an allowed account's session. It is NOT forwarded; the caller is told "that session does not exist", which is the answer the
    // existing code already knows how to handle (it drops the id and, for an allowed login, opens a fresh session).
    if (m) { logBlocked(`${method} ${path}`); return Response.json({ ok: false, error: { code: "session_not_found", message: "Session does not exist or expired (safe mode: not an allowed account's session)" } }, { status: 404, headers: { "x-safe-mode": "blocked" } }); }
    throw refuse(`${method} ${path || "/"} on FXRelayer`);
  };

  const RealWS = target.WebSocket;
  if (RealWS) target.WebSocket = new Proxy(RealWS, { construct(t: any, args: any[]) { let h = ""; try { h = new URL(String(args[0])).hostname; } catch { /* refused below */ } if (!loopback.has(h)) throw refuse(`live socket to ${h || "unknown host"}`); return Reflect.construct(t, args); } });
  return { active: true, allowedLogins: [...allowedLogins] } as const;
}
