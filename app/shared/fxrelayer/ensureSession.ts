// Keeps a member's FXRelayer session actually usable. Sessions expire server
// side after a short TTL, so a stored session id goes stale — before use, it
// is probed and re-opened from the member's stored (encrypted) MT5 credentials
// when dead. The MT5 password only ever travels to FXRelayer.
//
// Connection-blocked accounts: when FXRelayer rejects an open with its
// "close the existing account session" 422 — a provider-side binding the API
// key cannot see or close — the account is marked blocked and the flow backs
// off to one shared close → 12s settle → open retry every five minutes. The
// moment an open succeeds the block is cleared and every live reader (P&L,
// scanners, backfill, trade execution) resumes through the stored session
// with no manual step.

import { deriveKey, decryptText } from '../mtaccess/crypto.ts';
import { createFxSession, closeSameLoginSessions } from './session.ts';
import { platformOf } from '../mtaccess/platform.ts';
import { parseProxyPool, pickPoolProxy, LIVE_TESTING_LABEL } from './proxyPools.ts';
import { cleanLogin, credentialsIssue } from './clean.ts';
import { healStoredCredentials } from '../mtaccess/heal.ts';
import { fxGet } from './urls.ts';
// How long a successfully probed session is trusted without re-probing.
const PROBE_TTL_MS = 5 * 60 * 1000;
// Blocked accounts are retried at most once every five minutes, however much
// desk traffic arrives — the first caller after the window IS the retry.
const BLOCKED_RETRY_MS = 5 * 60 * 1000;
export const BLOCKED_MESSAGE = 'Connection blocked, waiting on broker link';
// The shared open lock is held by createFxSession for the whole close →
// settle → open cycle; a lock younger than this means an open for that login
// is still running, so this cycle must not start a second one. One minute is
// the ceiling, the same as the lock in session.ts: a stale lock must never
// hold a login for longer than that.
const OPEN_LOCK_TTL_MS = 60 * 1000;
export const BUSY_MESSAGE = 'Your MT5 connection is being restored — please try again in a moment';

export async function ensureFxSession(base44, request, entity = null, options = {}) {
  // The session-refresh write defaults to the member's MT access request, but
  // other link types (e.g. the dedicated autocopier account) pass their own
  // entity so the reopened session id is persisted on the right record.
  const store = entity ?? base44.asServiceRole.entities.MTAccessRequest;
  // The MT access request's own status is an approval state — connection
  // status and proxy pinning apply only to the dedicated account records.
  const isMtRequest = Boolean(request?.user_id) && !request?.owner_user_id;
  const markVerified = () => {
    const patch: any = { session_verified_at: new Date().toISOString() };
    // A probe that answered clears the consecutive-failure counter.
    if (Number(request.probe_fails) > 0) patch.probe_fails = 0;
    store.update(request.id, patch).catch(() => {});
  };

  const blockedAt = Date.parse(request?.blocked_at || '') || 0;
  const verifiedAt = Date.parse(request?.session_verified_at || '') || 0;
  let blocked = Boolean(blockedAt);
  // A session verified after the block began means the link recovered on its
  // own (or a manual relink landed) — drop the block rather than close a
  // freshly working session.
  if (blocked && verifiedAt > blockedAt) blocked = false;

  if (blocked) {
    // With no retry stamped yet, the open that discovered the block counts as
    // the first attempt — the window opens five minutes after blocked_at.
    const lastRetry = Date.parse(request?.last_retry_at || '') || blockedAt;
    if (Date.now() - lastRetry < BLOCKED_RETRY_MS) {
      return { ok: false, blocked: true, error: BLOCKED_MESSAGE };
    }
    // The five-minute window is open: stamp the attempt before touching the
    // broker, so readers arriving mid-attempt cannot stack extra retries.
    await store.update(request.id, { last_retry_at: new Date().toISOString() }).catch(() => {});
  } else if (request?.fx_session_id) {
    // A session verified moments ago skips the probe entirely — without this,
    // every per-second P&L tick re-probed the broker and burned the request
    // budget the actual reads needed.
    if (!options?.forceProbe && Date.now() - verifiedAt < PROBE_TTL_MS) {
      return { ok: true, sessionId: request.fx_session_id };
    }

    // Probe rule: only a 404 says the session is dead. A 500, 502, 429 or a
    // timeout says nothing about the session itself — the stored session is
    // kept and the re-open skipped, but the failure is counted on the record;
    // three in a row mean the session is genuinely unreachable and one
    // re-open is allowed. A kept session is NOT re-marked verified: the next
    // call re-probes instead of trusting it for the whole probe window.
    const countProbeFailure = async (detail: string): Promise<boolean> => {
      const fails = (Number(request.probe_fails) || 0) + 1;
      await store.update(request.id, { probe_fails: fails }).catch(() => {});
      if (fails < 3) {
        console.log(`[ensureSession] probe ${String(request.fx_session_id).slice(0, 6)}… ${detail} — keeping stored session (${fails}/3)`);
        return true; // keep
      }
      await store.update(request.id, { probe_fails: 0 }).catch(() => {});
      console.log(`[ensureSession] probe ${String(request.fx_session_id).slice(0, 6)}… ${detail} — three failures in a row, treating the session as dead (one re-open)`);
      return false; // dead — re-open once
    };
    try {
      const res = await fxGet(`/sessions/${encodeURIComponent(request.fx_session_id)}/account`, {
        headers: { Authorization: `Bearer ${process.env.FXRELAYER_API_KEY}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000)
      });
      if (res.ok) {
        markVerified();
        return { ok: true, sessionId: request.fx_session_id };
      }
      console.log(`[ensureSession] probe ${String(request.fx_session_id).slice(0, 6)}… rejected: HTTP ${res.status}`);
      if (res.status !== 404) {
        if (await countProbeFailure(`HTTP ${res.status}`)) {
          // The relay's own answer is carried out with the kept session: a
          // 429/502/504 here means the relay is flapping even though the
          // stored session survived, so a caller that must stop on it can.
          return { ok: true, sessionId: request.fx_session_id, probe_status: res.status };
        }
      }
    } catch {
      if (await countProbeFailure('timeout')) {
        return { ok: true, sessionId: request.fx_session_id };
      }
    }
  }

  const encKey = process.env.MT_ACCESS_ENC_KEY;
  if (!encKey || !request?.mt5_password) {
    return {
      ok: false,
      error: request?.fx_session_id
        ? 'Your FXRelayer session has expired and could not be reopened'
        : 'No active FXRelayer session for your account — your MT5 access request may not be approved yet'
    };
  }

  // Proxy pinning: the account's session is reopened on the proxy stored on
  // the record. Only if the workspace proxy itself rotated is the pin left —
  // and even then a live session is closed and allowed to settle before the
  // account ever opens on the new proxy.
  const curHost = process.env.PROXY_HOST;
  const curPort = process.env.PROXY_PORT;
  let proxyOverride = null;
  let usedHost = curHost;
  let usedPort = curPort;
  // PROXYPOOL2 is used ONLY by the LIVE TESTING account — every other account
  // keeps the workspace's single proxy. A pinned pool entry is reused; the
  // pool's first entry otherwise. A failed open is reported, never rotated.
  const liveTesting = !isMtRequest && String(request?.label || '') === LIVE_TESTING_LABEL;
  const poolEntry = liveTesting
    ? pickPoolProxy(parseProxyPool(process.env.PROXYPOOL2), request?.proxy_host, request?.proxy_port)
    : null;
  const poolProxyUrl: string | null = poolEntry?.url ?? null;
  if (poolEntry) {
    usedHost = poolEntry.host;
    usedPort = poolEntry.port;
  }
  if (!isMtRequest && request?.proxy_host && request?.proxy_port) {
    if (poolEntry) {
      // The pin is stale (still the old workspace proxy): close the live
      // session and let it settle before the account opens on the pool.
      if (String(request.proxy_host) !== String(poolEntry.host) || Number(request.proxy_port) !== poolEntry.port) {
        if (request?.fx_session_id) {
          await closeSameLoginSessions(cleanLogin(request.mt5_login)).catch(() => 0);
          await new Promise((resolve) => setTimeout(resolve, 12000));
        }
      }
    } else if (String(request.proxy_host) === String(curHost) && String(request.proxy_port) === String(curPort)) {
      proxyOverride = { host: request.proxy_host, port: request.proxy_port };
    } else if (request?.fx_session_id) {
      await closeSameLoginSessions(cleanLogin(request.mt5_login)).catch(() => 0);
      await new Promise((resolve) => setTimeout(resolve, 12000));
    }
  }

  // An open for this login is already running somewhere else — the member's
  // Retry, an approval, or another reader holding the shared open lock. This
  // cycle stands down instead of racing it, and writes nothing, so a raw broker
  // string can never replace the member's connection status while they retry.
  const openInProgress = async (): Promise<boolean> => {
    const locks = base44?.asServiceRole?.entities?.FxOpenLock ?? base44?.entities?.FxOpenLock ?? null;
    if (!locks) return false;
    try {
      const page = await locks.filter({ key: String(cleanLogin(request?.mt5_login)) });
      const row = (page?.items ?? page ?? [])[0];
      const at = Date.parse(row?.locked_at || '') || 0;
      return Boolean(row && at && Date.now() - at < OPEN_LOCK_TTL_MS);
    } catch {
      return false; // an unreadable lock never blocks an open
    }
  };
  if (await openInProgress()) {
    return { ok: false, busy: true, error: BUSY_MESSAGE };
  }

  try {
    const key = await deriveKey(encKey);
    const password = await decryptText(key, request.mt5_password);
    // The shared cleaning rule, applied to the details already stored: a record
    // saved before it existed tidies itself here, only the fields that actually
    // changed are written back, and the cleaned values are what the reopen uses.
    const clean = await healStoredCredentials({ store, record: request, password, key });
    // A stored detail that still reads wrong is reported before the broker is
    // called, so a retry or a keeper pass never hammers a login that is not a
    // number or a server name that is not a name.
    const issue = credentialsIssue({ server: clean.server, login: clean.login, password: clean.password });
    if (issue) {
      return { ok: false, error: issue.error };
    }
    // The stored record's own terminal: an account linked before the field
    // existed reads as MT5 and re-opens exactly as it did before.
    const sessionId = await createFxSession(clean.server, clean.login, clean.password, proxyOverride, poolProxyUrl, base44, {
      platform: platformOf(request),
    });
    const recovered: any = {
      fx_session_id: sessionId,
      probe_fails: 0,
      session_error: null,
      session_synced_at: new Date().toISOString(),
      session_verified_at: new Date().toISOString(),
      blocked_at: null,
      last_retry_at: null,
    };
    // Stamp the proxy the session actually opened with, pinning the account.
    if (!isMtRequest && usedHost && usedPort) {
      recovered.proxy_host = usedHost;
      recovered.proxy_port = Number(usedPort);
    }
    if (!isMtRequest) recovered.status = 'connected';
    await store.update(request.id, recovered);
    return { ok: true, sessionId };
  } catch (error: any) {
    // The open lock answered, not the broker: another open for this login is
    // running (a Retry, an approval, another reader). Stand down for this cycle
    // and write nothing — the record keeps whatever the running open says.
    if (error?.status === 423) {
      return { ok: false, busy: true, error: BUSY_MESSAGE };
    }
    // A throttled re-open leaves the stored session untouched and asks the
    // caller to try again shortly — the credentials were never rejected.
    const throttled = error?.status === 429;
    // The unclearable binding 422 is the one failure hammering cannot fix:
    // mark the account connection-blocked and let the five-minute retry own
    // it until FXRelayer clears the binding on their side.
    const bindingBlocked = error?.bindingBlocked === true;
    const failure: any = {
      session_error: bindingBlocked
        ? BLOCKED_MESSAGE
        : throttled
          ? 'FXRelayer is momentarily throttling new sessions — retrying shortly'
          // The rejection detail from session.ts carries only the HTTP status,
          // the machine error code and messages proven free of the login or
          // password — never the broker's raw body.
          : String(error?.message || 'FXRelayer session could not be reopened'),
    };
    if (bindingBlocked) {
      if (!blockedAt) failure.blocked_at = new Date().toISOString();
      if (!isMtRequest) failure.status = 'blocked';
    } else {
      // Any other failure is not a binding problem — the blocked state must
      // not outlive its cause.
      failure.blocked_at = null;
      failure.last_retry_at = null;
      if (!isMtRequest && blocked) failure.status = 'error';
    }
    await store.update(request.id, failure).catch(() => {});
    return {
      ok: false,
      blocked: bindingBlocked,
      // The relay's own status, so a caller can tell a throttled or gateway
      // answer (stop, do not retry) from a refused login.
      status: Number(error?.status) || 0,
      error: bindingBlocked
        ? BLOCKED_MESSAGE
        : throttled
          ? 'FXRelayer is momentarily throttled — try again shortly'
          : 'Your FXRelayer session has expired and could not be reopened'
    };
  }
}