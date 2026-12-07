// "Continue with Google". The browser is sent to Google, Google sends it back with a one-time code, and this server
// swaps that code (server to server, with the client secret) for the member's verified email. Only people who are already
// members get in, unless sign-up is open. No Google password ever touches this server.
import { randomBytes } from "node:crypto";
import { signToken, verifyToken } from "./auth.ts";

export type GoogleOpts = {
  clientId: string; clientSecret: string; appUrl: string; allowedOrigins: string[]; jwtSecret: string;
  fetch?: typeof fetch;
};
export type GoogleResult =
  | { redirect: string; cookie?: string }                       // send the browser here
  | { email: string; name: string; from: string; clear: string } // a verified Google identity; the caller finds the member
  | { redirect: string; clear: string; failed: true };

const COOKIE = "g_nonce";

export function createGoogle(o: GoogleOpts) {
  const f = o.fetch || fetch;
  const appUrl = o.appUrl.replace(/\/$/, "");
  const okOrigins = new Set([new URL(appUrl).origin, ...o.allowedOrigins.filter((x) => x !== "*")]);
  const redirectUri = `${appUrl}/api/apps/auth/google/callback`;
  // Only return to a page on this app. Anything else would let a crafted link carry the sign-in token to another site.
  const safeFrom = (v: string | null | undefined) => {
    try { const u = new URL(String(v || "/"), appUrl); if (okOrigins.has(u.origin)) return u.toString(); } catch { /* fall through */ }
    return `${appUrl}/`;
  };
  const cookieFor = (nonce: string, ttl: number) => `${COOKIE}=${nonce}; Path=/api/apps/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=${ttl}`;
  const readCookie = (h: string | undefined) => (h || "").split(";").map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || "";

  function start(fromUrl: string | null): GoogleResult {
    const nonce = randomBytes(16).toString("hex");
    const state = signToken({ n: nonce, from: safeFrom(fromUrl), k: "g" }, o.jwtSecret, 600);
    const q = new URLSearchParams({ client_id: o.clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid email profile", state, prompt: "select_account" });
    return { redirect: `https://accounts.google.com/o/oauth2/v2/auth?${q}`, cookie: cookieFor(nonce, 600) };
  }

  async function callback(params: URLSearchParams, cookieHeader: string | undefined): Promise<GoogleResult> {
    const clear = cookieFor("", 0);
    const st = verifyToken(params.get("state") || "", o.jwtSecret);
    const from = safeFrom(st?.from);
    const fail = (why: string): GoogleResult => ({ redirect: `${appUrl}/login?google_error=${why}`, clear, failed: true });
    if (!st || st.k !== "g" || !st.n || st.n !== readCookie(cookieHeader)) return fail("expired");   // not the browser that started it
    if (params.get("error") || !params.get("code")) return fail("cancelled");
    let idToken = "";
    try {
      const r = await f("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code: params.get("code")!, client_id: o.clientId, client_secret: o.clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }), signal: AbortSignal.timeout(10000) });
      if (!r.ok) return fail("google_refused");
      idToken = String(((await r.json()) as any).id_token || "");
    } catch { return fail("google_unreachable"); }
    // The token came straight from Google over TLS in answer to our own request, so its contents can be read as they are.
    let c: any; try { c = JSON.parse(Buffer.from(idToken.split(".")[1] || "", "base64url").toString("utf8")); } catch { return fail("google_refused"); }
    if (c.aud !== o.clientId || !["accounts.google.com", "https://accounts.google.com"].includes(c.iss) || c.email_verified !== true || !c.email) return fail("not_verified");
    return { email: String(c.email).toLowerCase(), name: String(c.name || ""), from, clear };
  }
  return { start, callback };
}
