// THE single FXRelayer address setting.
//
// Every relay call in the app builds its URL from these two values — the REST
// base URL and the stream URL — so an address move is one edit here, never a
// hunt through the functions. Keys, paths, payload formats, retry rules,
// sessions and trade intent ids are all unchanged by an address move, and no
// session re-login is needed: the sessions live on the relay, not the host
// name.
//
// The previous address (https://fxrelayer.com) is kept as a FALLBACK, used
// only when the primary host cannot be reached at all (a network-level
// failure: DNS, connect, TLS, timeout). It is never used to reinterpret an
// HTTP status — 429/502/503/504 keep the exact meaning and backoff the REST
// client already gives them. And it is never used for a write: a POST, PUT,
// PATCH or DELETE is attempted once, on the primary only, so no order, close,
// stop change or trade intent can ever be replayed against a second host.

export const FX_BASE = 'https://fxrelayer.com:8443';
export const FX_STREAM_URL = 'wss://fxrelayer.com:8443/stream';
// The stream's subprotocol, advertised by /capabilities.
export const FX_STREAM_SUBPROTOCOL = 'fxrelayer.v1';

// Previous address — fallback for reads only, and only while it still answers.
export const FX_LEGACY_BASE = 'https://fxrelayer.com';

// Cleared for the life of this function instance once the legacy host fails:
// a dead fallback is not retried on every read.
let legacyUsable = true;

function isRead(init: RequestInit): boolean {
  const method = String(init?.method || 'GET').toUpperCase();
  return method === 'GET';
}

// A read against the relay: primary address first, legacy address only if the
// primary could not be reached at the network level.
export async function fxGet(path: string, init: RequestInit = {}): Promise<Response> {
  const url = path.startsWith('http') ? path : `${FX_BASE}${path}`;
  try {
    return await fetch(url, init);
  } catch (error) {
    if (!isRead(init) || !legacyUsable || path.startsWith('http')) throw error;
    try {
      return await fetch(`${FX_LEGACY_BASE}${path}`, init);
    } catch {
      legacyUsable = false;
      throw error;
    }
  }
}