// FXRelayer MT5 session creation, shared by the direct session endpoint and
// the MT5 access-approval flow. Throws a generic Error on failure — the MT5
// password lives only in the request body and is never logged or echoed.
import { secrets } from 'base44:runtime';
import { FX_BASE, fxGet } from './urls.ts';
import { cleanServer, cleanLogin, cleanPassword } from './clean.ts';
import { normalizePlatform } from '../mtaccess/platform.ts';

// FXRelayer's session-open endpoint flaps 502/504s (and throttles 429s) under
// load, and its gateway error can lie: a 502 open has been observed creating
// the session anyway. A 502, 504 or a timed-out open is therefore an UNKNOWN
// outcome, never a failure: two checks of GET /sessions, 20 seconds apart, —
// a live session for the login is adopted as-is; only two misses mark the
// open as failed. And no session is ever closed or re-opened while a live
// one for the login exists — the adopt check runs before any close.
const OPEN_ATTEMPTS = 5;
const OPEN_BACKOFF_MS = [5000, 10000, 20000, 40000];
// How long the cross-run open lock survives without a refresh — a crashed
// run releases it after this, never blocking the next open forever. One minute
// is the ceiling: a stale lock must never hold a member's login for longer
// than that. A second open still cannot double a session — the adopt-before-
// close rule runs first, and a 423 waits for the running open and adopts it.
const OPEN_LOCK_TTL_MS = 60 * 1000;

// Stars out everything secret-shaped in a broker failure body before it is
// logged: the password, the login and the proxy credentials this request
// carried. The masked body is never stored on a record and never reaches the
// caller — run logs only, so it lives exactly as long as the platform keeps
// run logs.
function maskBody(text: unknown, login: string, password: string, proxyUrl: string): string {
  let out = String(text ?? '');
  for (const secret of [password, login, proxyUrl]) {
    if (secret && out.includes(secret)) out = out.split(secret).join('***');
  }
  // Any remaining user:pass@host shape — the proxy's credentials inside a URL.
  out = out.replace(/[A-Za-z0-9._~+=/-]{1,64}:[^@\s/]{1,128}@/g, '***@');
  return out.slice(0, 500);
}

// GET /sessions listing — the sessions the API key holds, across all logins.
async function listSessions(): Promise<any[]> {
  const apiKey = secrets.get('FXRELAYER_API_KEY');
  let res: Response;
  try {
    res = await fxGet('/sessions', {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return [];
  }
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
}

// Best-effort close of one session — 404 counts as closed since it is gone.
async function closeSession(id: string): Promise<number> {
  try {
    const del = await fetch(`${FX_BASE}/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${secrets.get('FXRELAYER_API_KEY')}` },
      signal: AbortSignal.timeout(15000),
    });
    return del.ok || del.status === 404 ? 1 : 0;
  } catch {
    return 0; // a session that refuses to close must not block the open attempt
  }
}

// FXRelayer now enforces one live session per broker login: opening a new one
// is rejected until the existing session for that login is closed. Best-effort
// close of every session the API key holds for this login — 404 counts as
// closed since the session is already gone.
export async function closeSameLoginSessions(login: string): Promise<number> {
  const list = await listSessions();
  let closed = 0;
  for (const s of list) {
    if (String(s?.login ?? s?.login_str ?? '') !== String(login)) continue;
    closed += await closeSession(String(s.id));
  }
  return closed;
}

// Adopt-or-clear for LIVE TESTING opens: if GET /sessions already shows a
// session for this login that answers a read probe, it is adopted as-is —
// never closed, never re-opened — and only extras beyond it for the same
// login are closed. When no live session exists, nothing is closed at all
// and the caller goes straight to its single open attempt.
export async function adoptOrClearLiveSession(
  login: string,
  probe: (sessionId: string) => Promise<boolean>
): Promise<{ adoptedId: string | null; closedExtras: number }> {
  const list = await listSessions();
  const mine = list.filter((s) => String(s?.login ?? s?.login_str ?? '') === String(login));
  for (const s of mine) {
    let live = false;
    try {
      live = await probe(String(s.id));
    } catch {
      live = false;
    }
    if (live) {
      let closedExtras = 0;
      for (const extra of mine) {
        if (String(extra.id) === String(s.id)) continue;
        closedExtras += await closeSession(String(extra.id));
      }
      return { adoptedId: String(s.id), closedExtras };
    }
  }
  return { adoptedId: null, closedExtras: 0 };
}

// GET /sessions filtered to one login, telling a failed listing apart from a
// genuinely empty one — ok=false means the listing could not be read (an
// unknown outcome), so a caller must never open a session on it.
export async function listLiveSessionsForLogin(
  login: string
): Promise<{ ok: boolean; ids: string[] }> {
  const list = await listSessions().catch(() => null);
  if (list == null) return { ok: false, ids: [] };
  return {
    ok: true,
    ids: list
      .filter(
        (s) =>
          String(s?.login ?? s?.login_str ?? '') === String(login) &&
          s?.alive === true &&
          s?.id
      )
      .map((s) => String(s.id)),
  };
}

// GET /sessions filtered to one login: the first live session's id, or null.
export async function findLiveSessionForLogin(login: string): Promise<string | null> {
  const mine = (await listSessions()).filter(
    (s) => String(s?.login ?? s?.login_str ?? '') === String(login)
  );
  const live = mine.find((s) => s?.alive === true && s?.id);
  return live ? String(live.id) : null;
}

// After an unknown open result (502, 504 or a timeout) FXRelayer may have
// created the session anyway. Two checks, 20 seconds apart: a live session
// for the login is adopted as-is; two misses mark the open as failed.
export async function adoptSessionAfterUnknown(
  login: string,
  gapMs = 20000
): Promise<string | null> {
  for (let check = 0; check < 2; check++) {
    if (check > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
    const found = await findLiveSessionForLogin(login).catch(() => null);
    if (found) return found;
  }
  return null;
}

// Proxy pinning: an account's session is always reopened on the proxy it was
// first opened with, so FXRelayer's per-login binding never drifts. A null
// override opens on the workspace proxy secrets; the caller stamps the proxy
// that was actually used onto the account record afterwards.
export async function createFxSession(
  server: string,
  login: string,
  password: string,
  proxyOverride: { host: string; port: string | number } | null = null,
  poolProxyUrl: string | null = null,
  base44: any = null,
  // adoptGapMs only shortens the two adopt checks after an unknown open result
  // (a 502, 504 or timeout); every existing caller leaves it at the 20s default,
  // so the main session code's timing is unchanged. The connect-time path passes
  // a shorter gap because it runs its own bounded retry loop around this call.
  // `platform` never changes an MT5 open: it is only ever sent for an MT4 one.
  opts: { skipPreClose?: boolean; adoptGapMs?: number; platform?: string } = {}
): Promise<string> {
  // Cross-run open lock: overlapping scheduled jobs (gap heal and bars
  // backfill fire in the same minute) must not double-open the same login —
  // every open first closes that login's existing sessions. The lock is held
  // for the whole close → settle → open cycle and expires after two minutes,
  // so a crashed run can never block the next open forever. A missing data
  // client or a failed lock write proceeds unlocked — availability beats
  // the lock.
  // The one cleaning rule for the two fields FXRelayer takes verbatim: a paste
  // or an autofill can carry a tab or a run of spaces, and the relay matches
  // both exactly. Cleaned here, before any body is built, so every caller of
  // this function — the connect path, the session keeper, polling reads, the
  // diagnostics — sends the same clean string. The stored record is not
  // rewritten; nothing else in this open changes.
  const srv = cleanServer(server);
  const log = cleanLogin(login);
  // The password keeps its characters exactly and only loses the whitespace and
  // invisible marks a paste drags in — applied here, once, so the body built
  // below carries the same cleaned value every caller sends.
  const pass = cleanPassword(password);

  const lockStore = base44?.asServiceRole?.entities?.FxOpenLock ?? base44?.entities?.FxOpenLock ?? null;
  let lockRecord: any = null;
  if (lockStore) {
    try {
      const page = await lockStore.filter({ key: String(log) });
      const rows: any[] = page?.items ?? page ?? [];
      const existing = rows[0] ?? null;
      const at = Date.parse(existing?.locked_at || '') || 0;
      if (existing && at && Date.now() - at < OPEN_LOCK_TTL_MS) {
        throw Object.assign(
          new Error('FXRelayer session open already in progress for this login'),
          { status: 423 }
        );
      }
      lockRecord = existing
        ? await lockStore.update(existing.id, { locked_at: new Date().toISOString() })
        : await lockStore.create({ key: String(log), locked_at: new Date().toISOString() });
    } catch (error: any) {
      if (error?.status === 423) throw error;
      lockRecord = null;
    }
  }
  try {
    return await openFxSession(srv, log, pass, proxyOverride, poolProxyUrl, opts);
  } finally {
    if (lockStore && lockRecord?.id) {
      await lockStore.delete(lockRecord.id).catch(() => {});
    }
  }
}

async function openFxSession(
  server: string,
  login: string,
  password: string,
  proxyOverride: { host: string; port: string | number } | null = null,
  poolProxyUrl: string | null = null,
  opts: { skipPreClose?: boolean; adoptGapMs?: number; platform?: string } = {}
): Promise<string> {
  const host = proxyOverride?.host ?? secrets.get('PROXY_HOST');
  const port = proxyOverride?.port ?? secrets.get('PROXY_PORT');
  // The egress every broker connection must leave through. The workspace proxy
  // listens on 1080 — a SOCKS port — so a socks5h:// URL is the right shape for
  // it (only the pool's own entries are converted to http://). It is built only
  // when every part is present: half a proxy is not a proxy, so an incomplete
  // configuration now refuses the open instead of sending the session out with
  // nothing, which is how traffic reaches the broker from our own address.
  const proxyUser = secrets.get('PROXY_USERNAME');
  const proxyPass = secrets.get('PROXY_PASSWORD');
  const proxyReady =
    Boolean(host) && /^\d+$/.test(String(port)) && Boolean(proxyUser) && Boolean(proxyPass);
  const proxyUrl = poolProxyUrl || (proxyReady ? `socks5h://${proxyUser}:${proxyPass}@${host}:${port}` : '');
  if (!proxyUrl) {
    console.log('[createFxSession] refusing to open: no complete proxy is configured (host, port, user and password are all required)');
    const err = new Error('FXRelayer session not opened: no proxy is configured');
    (err as any).status = 0;
    (err as any).noProxy = true;
    throw err;
  }
  // Which egress the open was actually sent with — host and port only, never a
  // credential — so any "went through with no proxy" report can be checked
  // against this app's own run logs.
  console.log(`[createFxSession] opening ${server} through proxy ${proxyUrl.replace(/\/\/[^@]*@/, '//***@')}`);
  // THE TERMINAL THE ACCOUNT LIVES ON.
  //
  // An MT5 account sends exactly the body it has always sent — server, login,
  // password, proxy, nothing else — because nothing about a working MT5 open may
  // change, and FXRelayer's own documented contract has no platform field for it.
  // An MT4 open carries the terminal it was opened for, which is the only
  // additive shape the relay could read; if it refuses that field the refusal is
  // reported to the member as normal and nothing else in the app is affected.
  const openBody: Record<string, unknown> = { server, login, password, proxy: proxyUrl };
  if (normalizePlatform(opts?.platform) === 'mt4') openBody.platform = 'mt4';
  const body = JSON.stringify(openBody);
  let lastStatus = 0;
  let lastCode: string | null = null;
  let lastMessage: string | null = null;
  let lastStage: string | null = null;
  let lastRejection: string | null = null;
  let sessionCleared = false;
  let unknown = false;

  // Never close or re-open while a live session for this login exists — an
  // earlier open attempt may have succeeded behind a gateway error. The
  // adopt check runs before any close: a live session is adopted as-is.
  // Otherwise the stale same-login sessions are cleared, and a fresh close
  // needs a moment to propagate before the open is accepted.
  if (!opts?.skipPreClose) {
    const existing = await findLiveSessionForLogin(login).catch(() => null);
    if (existing) {
      console.log(`[createFxSession] adopting live session ${String(existing).slice(0, 6)}… before any close`);
      return existing;
    }
    if ((await closeSameLoginSessions(login).catch(() => 0)) > 0) {
      await new Promise((resolve) => setTimeout(resolve, 12000));
    }
  }

  // A PROXYPOOL2 open gets exactly one attempt — no rotation, no retry.
  for (let attempt = 0; attempt < (poolProxyUrl ? 1 : OPEN_ATTEMPTS); attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, OPEN_BACKOFF_MS[attempt - 1]));
    }
    let res: Response;
    try {
      res = await fetch(`${FX_BASE}/sessions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${secrets.get('FXRELAYER_API_KEY')}`,
          'Content-Type': 'application/json'
        },
        body,
        signal: AbortSignal.timeout(30000)
      });
    } catch {
      // Timed out: the outcome is unknown, not failed — the broker may have
      // created the session anyway. No further open attempts after this.
      unknown = true;
      break;
    }

    let rawBody: string | null = null;
    try {
      rawBody = await res.text();
    } catch {
      rawBody = null;
    }
    let data: any = {};
    try {
      data = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      data = {};
    }
    if (res.ok) {
      // FXRelayer wraps the result: { ok: true, data: { session_id, ... } }
      const sessionId = data?.data?.session_id || data?.session_id;
      if (sessionId) return sessionId;
      continue; // malformed success body — try again
    }
    lastStatus = res.status;
    lastCode = typeof data?.error_code === 'string' ? data.error_code
      : typeof data?.code === 'string' ? data.code
      : typeof data?.error?.code === 'string' ? data.error.code
      : null;
    lastStage = typeof data?.error?.details?.failure_stage === 'string' ? data.error.details.failure_stage : null;
    lastRejection = typeof data?.error?.details?.broker_rejection === 'string' ? data.error.details.broker_rejection : null;
    lastMessage = typeof data?.error?.message === 'string' ? data.error.message
      : typeof data?.message === 'string' ? data.message
      : null;
    // Generic error only: FXRelayer's own error body could echo the account
    // details this request carried, so it must never reach the caller or a log.
    // A 429 means the API key is momentarily throttled, not that the
    // credentials are wrong — callers use that to retry instead of giving up.
    if (res.status === 429 || res.status === 500 || res.status === 503) {
      continue; // patient retry — the credentials were never the problem
    }
    if (res.status === 502 || res.status === 504) {
      // The 502 gateway body is the failure this system keeps hitting: log
      // it masked (login, password and proxy credentials starred out) so the
      // real error type is readable from the Logs explorer, kept only as
      // long as run logs are retained.
      if (res.status === 502 && rawBody) {
        console.log(`[createFxSession] HTTP 502 body (masked): ${maskBody(rawBody, login, password, proxyUrl)}`);
      }
      // A gateway flap: the outcome is unknown, not failed — FXRelayer may
      // have created the session anyway. No further open attempts.
      unknown = true;
      break;
    }
    // A 422 about an existing session means FXRelayer is holding a live
    // session for this login: close it, let the close settle, then try the
    // open again — once. A second 422 means the session cannot be cleared
    // from here, and hammering further would only fight the provider.
    if (res.status === 422 && lastMessage && /existing|session/i.test(lastMessage)) {
      // A live session for this login is adopted, never closed — the close
      // below runs only when the listing shows no live session to keep.
      const adopted = await findLiveSessionForLogin(login).catch(() => null);
      if (adopted) return adopted;
      if (sessionCleared) break;
      sessionCleared = true;
      await closeSameLoginSessions(login).catch(() => 0);
      await new Promise((resolve) => setTimeout(resolve, 12000));
      continue;
    }
    break; // a real rejection (bad credentials, bad server) — do not hammer
  }

  // The open's outcome was unknown: two adopt checks, 20 seconds apart — a
  // live session for the login is adopted; two misses mark the open failed.
  if (unknown) {
    const adoptedId = await adoptSessionAfterUnknown(login, opts.adoptGapMs).catch(() => null);
    if (adoptedId) {
      console.log(`[createFxSession] adopted live session ${String(adoptedId).slice(0, 6)}… after an unknown open result`);
      return adoptedId;
    }
  }

  // Surface only the machine code, never the body, which could echo the
  // account details this request carried. A message is attached only when it
  // cannot contain the login or password that were sent.
  // The relay's own machine words for WHERE it failed (proxy_negotiation, broker_handshake)
  // and why the broker said no (broker_invalid_account): fixed codes, never the account.
  const safeWord = (w: string | null) => (w && /^[a-z0-9_]{1,40}$/i.test(w) ? w : null);
  const detail =
    (lastCode ? ` code=${lastCode}` : '') +
    (safeWord(lastStage) ? ` stage=${safeWord(lastStage)}` : '') +
    (safeWord(lastRejection) ? ` rejection=${safeWord(lastRejection)}` : '');
  const safeMessage = lastMessage && !lastMessage.includes(login) && !lastMessage.includes(password)
    ? ` — ${lastMessage}` : '';
  const err = new Error(`FXRelayer rejected the session request (${lastStatus || 'unreachable'})${detail}${safeMessage}`);
  (err as any).status = lastStatus;
  (err as any).failureStage = lastStage;
  (err as any).brokerRejection = lastRejection;
  // The one failure the flow cannot burn its way through: FXRelayer holds a
  // session for this login that the API key cannot see or close — a stuck
  // provider-side binding. Callers mark the account connection-blocked and
  // the five-minute retry owns it from there.
  (err as any).bindingBlocked = lastStatus === 422 && Boolean(lastMessage && /existing|session/i.test(lastMessage));
  throw err;
}