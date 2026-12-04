// ── One read that either answers or says so ─────────────────────────────────
//
// The app shares one entity rate limit (210 list calls per 60 s per caller), and
// the old habit of `.catch(() => [])` on every read turned a rate-limited read
// into "this IB owns no groups", "there are no clients", or "this member is not
// an IB" — the exact reason IBs were told their portal was not theirs, saw zero
// clients, and could not accept a request. A failed read must never look like an
// empty board.
//
// So: a rate-limited read is retried (the platform says how long to wait), and a
// read that still fails throws a message the screen can show with a Retry button.
// Every other error is re-thrown at once, unchanged.

const RETRYABLE = /rate limit|too many requests|\b429\b/i;

export const isBusyError = (error: any): boolean => RETRYABLE.test(String(error?.message || error || ""));
export const isBusy = isBusyError;

function waitFrom(error: any): number {
  const said = /retry after (\d+)\s*s/i.exec(String(error?.message || ""));
  if (said) return Math.min(6000, Number(said[1]) * 1000 + 200);
  return 0;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function read<T>(fn: () => Promise<T>, opts: { tries?: number; label?: string } = {}): Promise<T> {
  const tries = Math.max(1, opts.tries ?? 4);
  let last: any = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      return await fn();
    } catch (error: any) {
      last = error;
      if (!isBusyError(error)) throw error;
      await sleep(waitFrom(error) || Math.min(2500, 400 * 2 ** attempt));
    }
  }
  const busy = isBusyError(last);
  throw new Error(
    busy
      ? `${opts.label || "The portal"} is busy right now — the app's read limit was reached. Try again in a moment.`
      : String(last?.message || last || "The read failed"),
  );
}

// ── One read per invocation ─────────────────────────────────────────────────
// A page's actions all need the same group list, IB roster and member list, and
// re-reading them for every action is what exhausted the limit in the first
// place. The cache is keyed by the SDK client object, which is created once per
// function invocation — so it can never serve one request's data to another.
const invocations = new WeakMap<object, Map<string, Promise<any>>>();

export function once<T>(svc: any, key: string, fn: () => Promise<T>): Promise<T> {
  if (!svc || typeof svc !== "object") return fn();
  let store = invocations.get(svc);
  if (!store) {
    store = new Map();
    invocations.set(svc, store);
  }
  const held = store.get(key);
  if (held) return held as Promise<T>;
  const started = fn();
  store.set(key, started);
  // A failed read is never cached: the next caller retries it.
  started.catch(() => store!.delete(key));
  return started;
}

// ── One read for the whole app, for 60 seconds ──────────────────────────────
// The group list, the IB roster and the member list are the same for every
// caller, so several IBs opening their portal at the same moment must not each
// pay for them. This cache is keyed by a plain string and shared across
// invocations in the same worker, and it only ever holds service-role reads
// (no caller-scoped data). Sixty seconds is short enough that a group created
// in Admin Control appears at once on the next refresh.
const SHARED_MS = 60_000;
const shared = new Map<string, { at: number; value: any }>();

export function cached<T>(key: string, fn: () => Promise<T>, ms = SHARED_MS): Promise<T> {
  const hit = shared.get(key);
  if (hit && Date.now() - hit.at < ms) return Promise.resolve(hit.value as T);
  const started = fn().then((value) => {
    shared.set(key, { at: Date.now(), value });
    return value;
  });
  // A failed read is never cached: the next caller tries again.
  started.catch(() => shared.delete(key));
  return started;
}

// Drop a shared entry now, so a write is visible without waiting the minute.
export function forgetShared(prefix?: string) {
  if (!prefix) {
    shared.clear();
    return;
  }
  for (const key of [...shared.keys()]) if (key.startsWith(prefix)) shared.delete(key);
}

export function forget(svc: any, prefix?: string) {
  if (!svc || typeof svc !== "object") return;
  const store = invocations.get(svc);
  if (!store) return;
  if (!prefix) {
    store.clear();
    return;
  }
  for (const key of [...store.keys()]) if (key.startsWith(prefix)) store.delete(key);
}