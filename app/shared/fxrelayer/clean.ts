// THE one cleaning rule for the three fields a member pastes from the
// StarTrader email. Every connect path cleans through these functions before a
// value is stored or put in a request body: the sign-up request, a linked
// one-swipe account, the dedicated autocopier account, an approval, the
// member's Retry, the five-minute keeper, and every read that re-opens a dead
// session. Nothing else cleans, so nothing can drift.

// Zero-width and invisible marks a paste or an autocorrect can smuggle in:
// zero-width space and joiners, bidi marks, word joiners, BOM.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

// A server name copied out of an email or a document often arrives wrapped, or
// with the sentence's trailing full stop stuck to it.
const WRAP_OPEN = /^["'`«»“”‘’()[\]{}<>|]+/;
const WRAP_CLOSE = /["'`«»“”‘’()[\]{}<>|.,;:]+$/;

// Server name: every whitespace character goes — a real server name contains
// no space, tab, break or non-breaking space — along with any wrapping quotes,
// brackets and trailing punctuation. Letters, digits, dashes and the exact
// capitalisation are kept as typed.
export function cleanServer(raw: unknown): string {
  return String(raw ?? '')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, '')
    .replace(WRAP_OPEN, '')
    .replace(WRAP_CLOSE, '');
}

// MT5 login: digits only. A paste can carry spaces, dashes, a leading # or an
// invisible mark; everything that is not a digit is dropped with them. A login
// that still reads wrong after this is caught by loginIssue() BEFORE any
// connection is attempted, so a wrong number is never sent.
export function cleanLogin(raw: unknown): string {
  return String(raw ?? '').replace(INVISIBLE, '').replace(/[^0-9]/g, '');
}

// Password: only the leading and trailing whitespace and line breaks a paste
// drags in are removed, plus invisible marks anywhere. No character inside it
// is ever changed — spaces, symbols and capitals included.
export function cleanPassword(raw: unknown): string {
  return String(raw ?? '').replace(INVISIBLE, '').trim();
}

// ── What still looks wrong after cleaning ───────────────────────────────────
// Each returns a plain sentence naming the field, or '' when the value is
// usable. Checked before anything is stored or any connection is attempted.

export function loginIssue(raw: unknown): string {
  if (/[A-Za-z]/.test(String(raw ?? ''))) {
    return 'Your MT5 login should be numbers only — copy the account number from the StarTrader email.';
  }
  if (!cleanLogin(raw)) {
    return 'Enter your MT5 login — it is the account number in the StarTrader email.';
  }
  return '';
}

// What a half-copied server line looks like: the environment word on its own
// ("Live", "Demo 2", "Server1") with the broker's name left behind. Only that
// exact shape is refused — any real server name keeps its own letters.
const GENERIC_ONLY = /^(live|demo|real|main|server|mt5|trial|test)([-_ ]?\d+)?$/i;

export function serverIssue(raw: unknown): string {
  const value = cleanServer(raw);
  if (!value) {
    return 'Enter your MT5 server exactly as the StarTrader email shows it.';
  }
  if (!/[A-Za-z]/.test(value) || value.length < 4 || GENERIC_ONLY.test(value)) {
    return 'Your MT5 server looks incomplete — copy the whole server name from the StarTrader email.';
  }
  return '';
}

export function passwordIssue(raw: unknown): string {
  return cleanPassword(raw) ? '' : 'Enter your MT5 password from the StarTrader email.';
}

// The first field that needs attention, in the order the form shows them.
export function credentialsIssue(creds: { server?: unknown; login?: unknown; password?: unknown }): {
  field: string;
  error: string;
} | null {
  const checks: [string, string][] = [
    ['server', serverIssue(creds?.server)],
    ['login', loginIssue(creds?.login)],
    ['password', passwordIssue(creds?.password)],
  ];
  const bad = checks.find(([, message]) => Boolean(message));
  return bad ? { field: bad[0], error: bad[1] } : null;
}

// What the member is told when a connect failed, naming the most likely cause
// the app can actually tell — never a guess, and never the password itself.
export function connectRefusal(creds: { server?: unknown; login?: unknown; error?: any } = {}): string {
  if (loginIssue(creds.login)) {
    return 'We could not connect: the MT5 login is not a whole number. Check the login in the StarTrader email and retry.';
  }
  if (serverIssue(creds.server)) {
    return 'We could not connect: the server name does not look like a StarTrader server. Copy it again from the StarTrader email and retry.';
  }
  // The broker accepted the login and the connection service failed afterwards
  // (the sync step): the password is NOT the problem, so it must not be blamed.
  const stage = String(creds?.error?.failureStage || '');
  if (stage === 'broker_sync' || stage === 'broker_handshake') {
    return 'Your login details look right, but the connection service could not finish setting up the account. This is on our side, not your password. It has been logged and we are on it. Please try again in a few minutes.';
  }
  const status = Number(creds?.error?.status) || 0;
  if (status === 401 || status === 403) {
    return 'We could not connect: the broker refused that password. Check the password in the StarTrader email and retry.';
  }
  return 'We could not connect: the login and server name look right, so the broker is most likely refusing the password. Check the password in the StarTrader email and retry.';
}