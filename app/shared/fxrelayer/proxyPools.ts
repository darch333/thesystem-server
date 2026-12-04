// PROXYPOOL2: a second proxy pool, used ONLY by the LIVE TESTING account.
// One entry per line, separated by newlines and/or spaces, in either shape:
//   http://user:pass@host:port
//   socks5h://user:pass@host:port   (converted into the http:// shape)
//   host:port:user:pass             (converted into the http:// shape)
// The pool's first entry is used; a pinned entry is reused when the account
// already opened on it. A failed open is reported and never rotated or
// retried on another entry.

export type PoolProxy = { url: string; host: string; port: number };

export function parseProxyPool(raw: string | undefined | null): PoolProxy[] {
  return String(raw || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((line): PoolProxy | null => {
      // socks5h:// (and socks5://) entries are converted to the http:// shape
      // so every open empirically tests HTTP proxy compatibility.
      const bare = line.replace(/^socks5h?:\/\//i, '');
      // user:pass@host:port — the pass may contain '@', so split on
      // the LAST '@' before the host.
      const at = bare.lastIndexOf('@');
      if (at > 0) {
        const hp = bare.slice(at + 1).match(/^([^\s:]+):(\d+)$/);
        if (hp) return { url: `http://${bare}`, host: hp[1], port: Number(hp[2]) };
      }
      // host:port:user:pass — the pass may itself contain colons.
      const parts = bare.split(':');
      if (parts.length >= 4 && /^\d+$/.test(parts[1])) {
        const [host, port, user, ...passParts] = parts;
        return { url: `http://${user}:${passParts.join(':')}@${host}:${port}`, host, port: Number(port) };
      }
      return null;
    })
    .filter((e): e is PoolProxy => e !== null);
}

export const LIVE_TESTING_LABEL = 'LIVE TESTING';

// The pool entry one login opens on: the entry the account is already pinned
// to, otherwise an entry chosen from the login itself. Spreading accounts over
// the pool instead of always taking the first entry is what stops every
// account sharing a single proxy IP — the shape a broker's anti-abuse refuses.
export function poolEntryFor(
  raw: string | undefined | null,
  login: unknown,
  pinnedHost?: unknown,
  pinnedPort?: unknown
): PoolProxy | null {
  const entries = parseProxyPool(raw);
  if (!entries.length) return null;
  const pinned = entries.find(
    (e) => String(e.host) === String(pinnedHost) && e.port === Number(pinnedPort)
  );
  if (pinned) return pinned;
  const s = String(login ?? '');
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  return entries[hash % entries.length];
}

// The pool entry a LIVE TESTING reopen uses: the pinned entry when the record
// was already opened on one of the pool's proxies, otherwise the first entry.
export function pickPoolProxy(
  entries: PoolProxy[],
  pinnedHost: unknown,
  pinnedPort: unknown
): PoolProxy | null {
  if (!entries.length) return null;
  const pinned = entries.find(
    (e) => String(e.host) === String(pinnedHost) && e.port === Number(pinnedPort)
  );
  return pinned ?? entries[0];
}