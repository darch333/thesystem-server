// A very small Stripe client: plain fetch, no SDK. The secret key is read from the server's private settings
// (STRIPE_SECRET_KEY) and is never logged or returned.
import { secrets } from "base44:runtime";

const API = "https://api.stripe.com/v1";

// Stripe wants application/x-www-form-urlencoded with bracketed keys: a[b][0][c]=d
export function formEncode(obj: any, prefix = "", out: string[] = []): string {
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (typeof item === "object" ? formEncode(item, `${key}[${i}]`, out) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`)));
    else if (typeof v === "object") formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.join("&");
}

export const stripeConfigured = () => !!secrets.get("STRIPE_SECRET_KEY") && !!secrets.get("STRIPE_PRICE_ID");

export async function stripeCall(method: "GET" | "POST", path: string, params?: any): Promise<any> {
  const key = secrets.get("STRIPE_SECRET_KEY");
  if (!key) throw Object.assign(new Error("Billing is not set up yet."), { status: 503 });
  const body = method === "POST" ? formEncode(params) : undefined;
  const url = method === "GET" && params ? `${API}${path}?${formEncode(params)}` : `${API}${path}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || `Stripe error ${res.status}`;
    console.log(`[stripe] ${method} ${path} ${res.status} ${json?.error?.code || json?.error?.type || ""}`);
    throw Object.assign(new Error(msg), { status: res.status, code: json?.error?.code });
  }
  return json;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function hmacHex(secret: string, text: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}
function sameText(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Stripe-Signature: t=1700000000,v1=<hmac>,v1=<hmac>   signed text = `${t}.${rawBody}`
export async function verifyWebhook(rawBody: string, header: string | null, secret: string, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300) {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = parts.find((p) => p[0] === "t")?.[1];
  const sigs = parts.filter((p) => p[0] === "v1").map((p) => p[1]);
  if (!t || !sigs.length || !/^\d+$/.test(t)) return false;
  if (Math.abs(nowSec - Number(t)) > toleranceSec) return false;
  const expect = await hmacHex(secret, `${t}.${rawBody}`);
  return sigs.some((s) => sameText(s, expect));
}
export { hmacHex };
