import { fxGet } from './urls.ts';

// How many sessions the relay is holding right now, and any concurrent-session
// limit it states.
//
// READ ONLY. This is the same GET /sessions listing the app already uses to
// find a member's session — it opens nothing, closes nothing and touches no
// session. It is read at the start and at the end of a repair press, so the
// owner can see what the press did to the relay's own count.
//
// A listing that cannot be read is reported as such (ok: false), never as
// "zero sessions": an unreadable count must not be mistaken for an empty relay.

const COUNT_TIMEOUT_MS = 15_000;
const LIMIT_TIMEOUT_MS = 6_000;

export type RelayHealth = {
  ok: boolean;
  live: number | null;
  total: number | null;
  // Only ever a number the relay itself stated; null means it stated none.
  limit: number | null;
};

export async function readRelayHealth(): Promise<RelayHealth> {
  const apiKey = process.env.FXRELAYER_API_KEY;
  const limit = await readStatedLimit(apiKey);
  if (!apiKey) return { ok: false, live: null, total: null, limit };

  let list: any[] | null = null;
  try {
    const res = await fxGet('/sessions', {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(COUNT_TIMEOUT_MS),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : null;
    }
  } catch {
    list = null;
  }
  if (!list) return { ok: false, live: null, total: null, limit };

  return {
    ok: true,
    // A session the listing does not mark dead counts as held.
    live: list.filter((s: any) => s?.alive !== false).length,
    total: list.length,
    limit,
  };
}

// A stated limit is the only thing that may raise or lower the cap; anything
// unexpected reads as "no limit stated" rather than a guess.
async function readStatedLimit(apiKey: string): Promise<number | null> {
  if (!apiKey) return null;
  try {
    const res = await fxGet('/capabilities', {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(LIMIT_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;
    const flat: any = {
      ...(data.limits && typeof data.limits === 'object' ? data.limits : {}),
      ...data,
    };
    for (const key of [
      'max_sessions',
      'max_concurrent_sessions',
      'session_limit',
      'sessions_limit',
      'concurrent_sessions',
    ]) {
      const n = Number(flat[key]);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  } catch {
    return null;
  }
}