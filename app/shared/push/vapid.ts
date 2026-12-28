// THE APP'S PUSH SIGNING KEY.
//
// Every notification is signed with this one P-256 key (VAPID, RFC 8292) so a
// push service will accept it for this app's own endpoints. The public half is
// handed to the browser when a device subscribes; the private half never leaves
// the backend.
//
// The pair below is generated for this app. It can be replaced at any time by
// setting VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (the private key as its JWK
// JSON) in the app's secrets — every device that re-enables notifications then
// picks up the new key, and old subscriptions are retired by the push service.
const EMBEDDED_PUBLIC =
  'BIy-r38T_-RrKIBfWWSX2jDA8Sv3zknPaiB7jQY2Jwf0e7Z60BO7r6D7mnaPFussF55nsH2XCvP1gxei6CkmNwA';
const EMBEDDED_PRIVATE_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'jL6vfxP_5GsogF9ZZJfaMMDxK_fOSc9qIHuNBjYnB_Q',
  y: 'e7Z60BO7r6D7mnaPFussF55nsH2XCvP1gxei6CkmNwA',
  d: '3YUM2GN8Uq2IaeeT5CmGYNVia9udGTGmqg7x9PaNrW8',
};

// The contact a push service can use if the app sends too much. RFC 8292 wants
// a mailto: or https: URL — the app's own address, never a placeholder domain.
const SUBJECT = 'https://thesystem-hub.base44.app';

export function vipB64url(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += String.fromCharCode(b);
  return btoa(out).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unB64url(text: string): Uint8Array {
  const pad = String(text || '').replace(/\s+/g, '').replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(pad + '='.repeat((4 - (pad.length % 4)) % 4));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

export function vapidKeys() {
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim() || EMBEDDED_PUBLIC;
  let privateJwk: any = EMBEDDED_PRIVATE_JWK;
  const raw = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.d && parsed?.x && parsed?.y) privateJwk = parsed;
    } catch {
      /* a malformed override is ignored: the app keeps sending with its own key */
    }
  }
  return { publicKey, privateJwk, subject: String(process.env.VAPID_SUBJECT || '').trim() || SUBJECT };
}