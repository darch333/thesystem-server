// WEB PUSH, END TO END, ON THE PLATFORM'S OWN WEB CRYPTO.
//
// RFC 8291 (message encryption) and RFC 8292 (VAPID) written out by hand, so
// there is no npm dependency to break and nothing to keep in step with Deno.
//
//   encrypt  → one aes128gcm record: salt, record size, the app's ephemeral
//              public key, then the JSON encrypted for this one device.
//   sign     → an ES256 JWT over the endpoint's origin, which the push service
//              checks against the public key the browser subscribed with.
//   POST     → the body and those headers to the browser's own endpoint.
import { vapidKeys, vipB64url, unB64url } from './vapid.ts';

const enc = new TextEncoder();

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

function concat(...parts: Uint8Array[]) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// The message, encrypted for exactly one subscription.
async function encryptFor(uaPublic: Uint8Array, authSecret: Uint8Array, plaintext: Uint8Array) {
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const uaKey = await crypto.subtle.importKey(
    'raw',
    uaPublic,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, ephemeral.privateKey, 256),
  );

  const ikm = await hkdf(
    shared,
    authSecret,
    concat(enc.encode('WebPush: info'), new Uint8Array([0]), uaPublic, asPublic),
    32,
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\u0000'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\u0000'), 12);

  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(
    // tagLength is in BITS: 128 is the 16-byte tag an aes128gcm record carries.
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aes,
      concat(plaintext, new Uint8Array([2]))),
  );

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, sealed);
}

async function vapidHeader(endpoint: string) {
  const { publicKey, privateJwk, subject } = vapidKeys();
  const key = await crypto.subtle.importKey(
    'jwk',
    privateJwk as JsonWebKey,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const header = vipB64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = vipB64url(
    enc.encode(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
        sub: subject,
      }),
    ),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${payload}`)),
  );
  return {
    authorization: `vapid t=${header}.${payload}.${vipB64url(signature)}, k=${publicKey}`,
    publicKey,
  };
}

export type PushTarget = { endpoint: string; p256dh: string; auth: string };

export type PushResult = { ok: boolean; status: number; gone: boolean; error: string };

// One notification, to one device. Never throws: a phone that cannot be reached
// is a line in the log, never a broken signal.
export async function sendWebPush(target: PushTarget, message: unknown, opts?: { ttl?: number; urgency?: string }): Promise<PushResult> {
  try {
    if (!target?.endpoint || !target?.p256dh || !target?.auth) {
      return { ok: false, status: 0, gone: true, error: 'incomplete subscription' };
    }
    const { authorization } = await vapidHeader(target.endpoint);
    const body = await encryptFor(
      unB64url(target.p256dh),
      unB64url(target.auth),
      enc.encode(JSON.stringify(message)),
    );
    const res = await fetch(target.endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(opts?.ttl ?? 900),
        Urgency: opts?.urgency || 'normal',
      },
      body,
      signal: AbortSignal.timeout(9000),
    });
    if (res.status === 201 || res.status === 200 || res.status === 202) {
      return { ok: true, status: res.status, gone: false, error: '' };
    }
    if (res.status === 404 || res.status === 410) {
      return { ok: false, status: res.status, gone: true, error: `gone (${res.status})` };
    }
    const detail = (await res.text().catch(() => '')).slice(0, 120);
    return { ok: false, status: res.status, gone: false, error: `push service ${res.status}${detail ? `: ${detail}` : ''}` };
  } catch (error: any) {
    const msg = String(error?.message || error).slice(0, 160);
    // A saved key that cannot be read will never work: retire the device so it stops failing, and the member can switch alerts on again.
    return { ok: false, status: 0, gone: /base64|decode/i.test(msg), error: msg };
  }
}