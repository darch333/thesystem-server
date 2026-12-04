// ── One connection state per client, read from what is already stored ────────
//
// Nothing here opens a session, probes a broker or reads a password. It reads
// the records the app already keeps — the MT5 access request, its stored
// session fields and the error the last attempt left — and classifies them into
// four states every screen shares, so My Clients, Requests, the tree and Admin
// Control can never disagree:
//
//   connected      a stored session exists, was verified, and no attempt failed
//   not_connected  details exist but a clear refusal was recorded (with a reason)
//   not_provided   no MT5 details at all
//   unknown        a 502, timeout or unresolved answer — never called wrong
//
// The password is never part of this read: it is not selected, copied or
// returned anywhere in here.

export const CONN = {
  connected: 'connected',
  not_connected: 'not_connected',
  not_provided: 'not_provided',
  unknown: 'unknown',
} as const;

export const CONN_LABEL: Record<string, string> = {
  connected: 'Connected',
  not_connected: 'Not connected',
  not_provided: 'Not provided',
  unknown: 'Unknown, will retry',
};

const str = (v: any) => String(v ?? '').trim();

// An answer that says nothing about the details themselves: a relay hiccup, a
// gateway error, a timeout. These are never reported as a wrong password.
const TRANSIENT = /(50[0-4]|429|timeout|timed out|econn|socket|network|unavailable|gateway|aborted|fetch failed|no response|empty reply)/i;

// A refusal that names the details, in words an IB can act on.
const REASONS: { re: RegExp; reason: string }[] = [
  { re: /(invalid account|account not found|no such account|unknown account|account does not exist)/i, reason: 'Account not found' },
  { re: /(password|authorization|auth failed|invalid credentials|wrong login or password|unauthori[sz]ed)/i, reason: 'Wrong password' },
  { re: /(login|user not found|invalid user)/i, reason: 'Wrong login' },
  { re: /(server|host|endpoint)/i, reason: 'Wrong server' },
  { re: /(expired|session closed|session invalid|not logged in)/i, reason: 'Session expired' },
  { re: /(disabled|blocked|read.only|investor)/i, reason: 'Account cannot be used for copying' },
];

export function reasonFromError(message: any): { transient: boolean; reason: string } {
  const text = str(message);
  if (!text) return { transient: true, reason: '' };
  if (TRANSIENT.test(text)) return { transient: true, reason: '' };
  for (const r of REASONS) if (r.re.test(text)) return { transient: false, reason: r.reason };
  // A named refusal we do not recognise still is a refusal, so it is reported
  // as not connected — with the words the broker used, trimmed.
  return { transient: false, reason: text.slice(0, 120) };
}

// A stored session is the app's own record that the details worked: it was
// opened with them and it has not failed since. Its freshness only sharpens the
// answer — an approved client whose account is trading is never called unknown.
function sessionOnFile(req: any): boolean {
  if (!str(req?.fx_session_id)) return false;
  if (str(req?.session_error)) return false;
  if (Number(req?.probe_fails) > 0) return false;
  return true;
}

/**
 * The one verdict. `req` is the newest MT5 access request for the client (or
 * null), `member` the user record. No broker call, no password.
 */
export function classifyConnection(req: any, member: any = null, nowMs = Date.now()) {
  // 1. No details anywhere → Not provided. The request row is the record of the
  //    details that were submitted; a stored login on it proves they exist.
  const login = str(req?.mt5_login) || str(member?.mt5_login);
  const server = str(req?.mt5_server) || str(member?.mt5_server);
  if (!login && !server) {
    return { state: CONN.not_provided, label: CONN_LABEL.not_provided, reason: 'No MT5 details submitted yet.' };
  }

  // 2. A stored session, with nothing failing since → Connected.
  if (sessionOnFile(req)) {
    return { state: CONN.connected, label: CONN_LABEL.connected, reason: '' };
  }

  // 3. A recorded failure: classified by what the broker actually said.
  const failure = str(req?.session_error) || str(req?.connection_reason);
  if (failure) {
    const verdict = reasonFromError(failure);
    if (verdict.transient) {
      return {
        state: CONN.unknown,
        label: CONN_LABEL.unknown,
        reason: 'The check could not finish — it will be tried again.',
      };
    }
    return {
      state: CONN.not_connected,
      label: CONN_LABEL.not_connected,
      reason: verdict.reason || 'The connection did not succeed.',
    };
  }

  // 4. Details submitted, nothing decided yet → unknown, will retry.
  return {
    state: CONN.unknown,
    label: CONN_LABEL.unknown,
    reason: 'Not checked yet — it will be tried again.',
  };
}

/**
 * The stored state a request row carries, without recomputing it: what the last
 * classification wrote. Used where the row itself is the only record.
 */
export function storedConnection(req: any) {
  const state = str(req?.connection_state);
  if (state && CONN_LABEL[state]) {
    return { state, label: CONN_LABEL[state], reason: str(req?.connection_reason) };
  }
  return classifyConnection(req);
}