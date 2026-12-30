import { createFxSession, findLiveSessionForLogin } from './session.ts';
import { cleanServer, cleanLogin } from './clean.ts';

// Connecting a NEW client's MT5 account: the sign-up approval, a linked
// one-swipe account, the dedicated autocopier account, or the member's own
// Retry button.
//
// It runs the SAME rule the main session code runs on a gateway 502 — the open
// result is UNKNOWN, never a failure: GET /sessions is listed and a live session
// for the login is adopted as-is, never closed. On top of that rule the open is
// retried a few times with a short delay, and only then reported as failed, so a
// broker gateway flap never becomes the first thing a brand-new member sees.
//
// Nothing here closes, rebinds or resets anything: a live session is adopted,
// and an existing member's session is never touched by a connect.

const TRIES = 3;
const WAIT_MS = [3000, 6000];
// The inner adopt gap after an unknown open result: short, because this loop
// runs its own retry moments later. The main session code keeps its 20s default.
const INNER_ADOPT_GAP_MS = 1500;

export const CONNECT_STEP = {
  details: 'reading the server name',
  session: 'opening the broker session',
};

// The only words a member ever sees when a connect finally fails.
export const CONNECT_FAIL_MESSAGE = 'We could not connect your MT5 account just now.';

// The cleaning rule itself lives in clean.ts, so the session core applies the
// same one to every caller; it stays exported here for the connect path's own
// use. A pasted or autofilled server name can carry a tab or a run of spaces,
// and FXRelayer takes the field verbatim. The stored record is never rewritten.
export { cleanServer, cleanLogin };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A second open for the SAME login does not collide — it waits.
//
// A 423 is this app's own open lock (createFxSession holds it for the whole
// close → settle → open cycle), meaning another open for that login is already
// running: an approval racing a member's Retry, or two taps on Connect. That is
// not a refusal by the broker and not a reason to fail, so the connect waits
// for the first open to finish and adopts the session it produced. Bounded, so
// a wedged open can never hold a member on the screen.
const LOCK_WAIT_STEP_MS = 1500;
const LOCK_WAIT_TOTAL_MS = 12000;

async function waitForLiveSession(login: string, totalMs = LOCK_WAIT_TOTAL_MS): Promise<string | null> {
  const deadline = Date.now() + totalMs;
  for (;;) {
    const found = await findLiveSessionForLogin(login).catch(() => null);
    if (found) return found;
    if (Date.now() >= deadline) return null;
    await sleep(LOCK_WAIT_STEP_MS);
  }
}

export type ConnectResult = {
  sessionId: string;
  adopted: boolean;
  attempts: number;
  // The proxy the session actually opened on, when it was not the workspace
  // default — the caller pins it on the account so every later re-open uses it.
  proxy?: { host: string; port: number } | null;
};

export async function openSessionForConnect(opts: {
  server: string;
  login: string;
  password: string;
  proxyOverride?: { host: string; port: string | number } | null;
  poolProxyUrl?: string | null;
  base44?: any;
  tries?: number;
  // The terminal the account lives on. Left out (or 'mt5') an open is exactly
  // the open it has always been; only an MT4 open names its platform.
  platform?: string;
}): Promise<ConnectResult> {
  const server = cleanServer(opts.server);
  const login = cleanLogin(opts.login);
  const tries = Math.max(1, Math.min(5, Number(opts.tries) || TRIES));

  if (!server || !login || !opts.password) {
    const err: any = new Error(CONNECT_FAIL_MESSAGE);
    err.step = CONNECT_STEP.details;
    err.status = 0;
    err.attempts = 1;
    throw err;
  }

  let last: any = null;
  let attempts = 0;
  for (let attempt = 0; attempt < tries; attempt++) {
    attempts++;
    if (attempt > 0) await sleep(WAIT_MS[attempt - 1] ?? 6000);

    // Adopt first: a live session for this login is used as it is.
    const live = await findLiveSessionForLogin(login).catch(() => null);
    if (live) return { sessionId: live, adopted: true, attempts, proxy: null };

    try {
      const sessionId = await createFxSession(
        server,
        login,
        opts.password,
        opts.proxyOverride ?? null,
        opts.poolProxyUrl ?? null,
        opts.base44 ?? null,
        { adoptGapMs: INNER_ADOPT_GAP_MS, platform: opts.platform }
      );
      return { sessionId, adopted: false, attempts, proxy: null };
    } catch (error: any) {
      last = error;
      const status = Number(error?.status) || 0;
      // A session created behind the gateway error is still adopted.
      const after = await findLiveSessionForLogin(login).catch(() => null);
      if (after) return { sessionId: after, adopted: true, attempts, proxy: null };
      // Another open for this login is already running: wait for it and use the
      // session it produces instead of colliding with it.
      if (status === 423) {
        const waited = await waitForLiveSession(login);
        if (waited) return { sessionId: waited, adopted: true, attempts, proxy: null };
        // Still running after the wait — report it rather than collide again.
        break;
      }
      // The broker meant it (wrong details, or a binding it will not clear):
      // no further attempt can help.
      const unknown = status === 0 || [429, 500, 502, 503, 504].includes(status);
      if (!unknown) break;
    }
  }

  const err: any = new Error(CONNECT_FAIL_MESSAGE);
  err.step = CONNECT_STEP.session;
  err.status = Number(last?.status) || 0;
  err.attempts = attempts || tries;
  err.bindingBlocked = last?.bindingBlocked === true;
  err.failureStage = last?.failureStage ?? null;
  err.brokerRejection = last?.brokerRejection ?? null;
  err.cause = last;
  throw err;
}

// What Admin Control logs on the record: the step, the tries and the broker's
// own status — never a password, a proxy or a broker body.
export function connectFailureDetail(error: any): string {
  const step = error?.step || CONNECT_STEP.session;
  const status = Number(error?.status) || 0;
  const tries = Number(error?.attempts) || TRIES;
  // The relay's own fixed machine words for where it failed and why the broker said no
  // (never the account), so a broker-rejected login reads differently from a flapping relay.
  const word = (w: any) => (typeof w === 'string' && /^[a-z0-9_]{1,40}$/i.test(w) ? w : null);
  const stage = word(error?.failureStage);
  const rejection = word(error?.brokerRejection);
  return `Broker session failed at ${step} after ${tries} ${tries === 1 ? 'try' : 'tries'}${
    status ? ` (HTTP ${status})` : ' (no answer)'
  }${stage ? ` stage=${stage}` : ''}${rejection ? ` rejection=${rejection}` : ''}`;
}