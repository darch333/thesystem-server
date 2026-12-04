// One shared HTTP client for every session-scoped FXRelayer read.
//
// Every failed call is logged with the exact HTTP status and FXRelayer's own
// error code, split by part (account, positions, history, orders, quotes) so
// the app's logs can be filtered straight into a per-part failure report.
// Rate limits (429) and gateway errors (502/504) are retried with a short
// backoff, and the same read is put on a cooldown afterwards so a hammering
// client cannot deepen a rate limit. A dead session (404) is never retried —
// the caller re-opens the session instead. Candles are never read directly:
// they are folded from the quotes part server-side.

import { secrets } from 'base44:runtime';
import { fxGet } from './urls.ts';

export function fxPart(path: string): string {
  if (path.includes('/quote')) return 'quotes';
  if (path.endsWith('/account')) return 'account';
  if (path.endsWith('/positions')) return 'positions';
  if (path.endsWith('/history')) return 'history';
  if (path.endsWith('/orders')) return 'orders';
  return 'other';
}

// Per-read cooldown: after a 429 or a gateway error, the same read refuses to
// re-fire until the cooldown passes — callers fall back to their caches.
const cooldownUntil = new Map<string, number>();

// One in-flight request per FXRelayer session: the bridge answers a second
// concurrent request on the same session with 503 "session busy", so callers
// queue behind the previous request on that session instead of colliding.
// Interactive reads — a member's own scroll-back pull — are picked ahead of
// the queue's background traffic (the board's scheduled feed and catch-up
// pulls), so a chart's walk into history never waits behind a five-minute
// poll cycle to start.
interface QueueEntry {
  running: boolean;
  pending: Array<{ task: () => Promise<unknown>; priority: boolean; deadline?: number; resolve: (v: unknown) => void; reject: (e: unknown) => void }>;
}
const sessionQueues = new Map<string, QueueEntry>();

function pump(sessionId: string) {
  const entry = sessionQueues.get(sessionId);
  if (!entry || entry.running) return;
  // A task whose caller's deadline passed while it queued is expired: it is
  // dropped here, never run — so a slow stretch on the bridge can strand a
  // run's remaining budget behind a queue of stale requests.
  entry.pending = entry.pending.filter((t) => {
    if (t.deadline && Date.now() > t.deadline) {
      t.reject(new FxError(503, 'queue_expired', 'FXRelayer request expired its deadline while queued'));
      return false;
    }
    return true;
  });
  // The next task is the oldest interactive one if any is waiting, else the
  // oldest background one. One task at a time, whatever its priority.
  const idx = entry.pending.findIndex((t) => t.priority);
  const next = idx === -1 ? entry.pending.shift() : entry.pending.splice(idx, 1)[0];
  if (!next) {
    sessionQueues.delete(sessionId);
    return;
  }
  if (next.deadline && Date.now() > next.deadline) {
    next.reject(new FxError(503, 'queue_expired', 'FXRelayer request expired its deadline while queued'));
    pump(sessionId);
    return;
  }
  entry.running = true;
  Promise.resolve()
    .then(next.task)
    .then(next.resolve, next.reject)
    .finally(() => {
      entry.running = false;
      pump(sessionId);
    });
}

function runExclusive<T>(
  sessionId: string,
  task: () => Promise<T>,
  priority = false,
  deadline?: number,
): Promise<T> {
  let entry = sessionQueues.get(sessionId);
  if (!entry) {
    entry = { running: false, pending: [] };
    sessionQueues.set(sessionId, entry);
  }
  return new Promise<T>((resolve, reject) => {
    entry!.pending.push({ task, priority, deadline, resolve: resolve as (v: unknown) => void, reject });
    pump(sessionId);
  });
}

export class FxError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function fxSessionFetch(
  sessionId: string,
  path: string,
  opts: { method?: string; body?: string; timeoutMs?: number; retries?: number; honorCooldown?: boolean; priority?: boolean; deadlineMs?: number } = {},
): Promise<any> {
  return runExclusive(sessionId, async () => {
    const part = fxPart(path);
    const key = `${sessionId}:${path}`;
    const retries = opts.retries ?? 2;
    const timeoutMs = opts.timeoutMs ?? 15000;
    const honorCooldown = opts.honorCooldown !== false;

    if (honorCooldown && Date.now() < (cooldownUntil.get(key) || 0)) {
      throw new FxError(429, 'backing_off', `FXRelayer ${part} is backing off after a recent rate limit`);
    }

    const apiKey = secrets.get('FXRELAYER_API_KEY');
    for (let attempt = 0; ; attempt += 1) {
      let res: Response;
      try {
        res = await fxGet(`/sessions/${encodeURIComponent(sessionId)}/${path}`, {
          method: opts.method || 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: opts.body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error: any) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        console.log(`[fxrelayer] part=${part} path=${path} HTTP=network-error code=${String(error?.message || error).slice(0, 60)}`);
        throw new FxError(502, 'network_error', `FXRelayer ${part} read failed`);
      }

      let payload: any = null;
      try { payload = await res.json(); } catch {}

      if (res.ok) return payload;

      const rawCode = payload?.error_code ?? payload?.code ?? payload?.error?.code ?? null;
      const code = rawCode == null ? 'none' : typeof rawCode === 'string' ? rawCode : JSON.stringify(rawCode).slice(0, 60);
      const message = payload?.error?.message ?? payload?.message ?? null;
      // The audit line: exact status + broker error code, one per failed call.
      console.log(`[fxrelayer] part=${part} path=${path} HTTP=${res.status} code=${code}${message ? ` msg=${String(message).slice(0, 80)}` : ''}`);

      // 503 "session busy" is the bridge saying another request on this
      // session is still in flight — it says nothing about the session's
      // health and is never treated as a dead session. Wait it out with a
      // backoff and retry, even past the caller's own retry budget.
      if (res.status === 503 && attempt < Math.max(retries, 3)) {
        cooldownUntil.set(key, Date.now() + 2000 * (attempt + 1));
        await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** attempt, 4000)));
        continue;
      }

      const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
      if (retryable && attempt < retries) {
        cooldownUntil.set(key, Date.now() + (res.status === 429 ? 5000 : 2000) * (attempt + 1));
        await new Promise((r) => setTimeout(r, 750 * (attempt + 1)));
        continue;
      }
      throw new FxError(
        res.status,
        code === 'none' ? null : String(code).slice(0, 60),
        message ? String(message) : `FXRelayer ${part} request failed (${res.status})`,
      );
    }
  }, opts.priority === true, opts.deadlineMs);
}