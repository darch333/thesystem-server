// ── MT5 and MT4: one account model, two terminals ────────────────────────────
//
// Everything the app stores, reads and shows about a trading account is
// terminal-neutral: a server, a login, a session, positions, deals, balance.
// The one thing that differs is which terminal the account lives on, so that is
// the single field carried beside them — `platform`.
//
// MT5 IS THE DEFAULT, ALWAYS. A record written before this field existed has no
// platform at all and reads as MT5 — which is every account the app already
// holds. This module can never change an existing account: a platform is only
// ever written on a NEW application or a NEW link, from a value the member chose
// on the form.

export type Platform = 'mt5' | 'mt4';

export const PLATFORMS: Platform[] = ['mt5', 'mt4'];
export const DEFAULT_PLATFORM: Platform = 'mt5';

export const PLATFORM_LABEL: Record<Platform, string> = { mt5: 'MT5', mt4: 'MT4' };
export const PLATFORM_NAME: Record<Platform, string> = {
  mt5: 'MetaTrader 5',
  mt4: 'MetaTrader 4',
};

// Anything that is not plainly MT4 is MT5 — a blank, a typo, a record from
// before this field existed. The default is never MT4.
export function normalizePlatform(raw: unknown): Platform {
  const v = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (v === 'mt4' || v === 'metatrader4') return 'mt4';
  return 'mt5';
}

// The platform a stored record belongs to. Absent means MT5.
export const platformOf = (record: any): Platform => normalizePlatform(record?.platform);
export const isMt4 = (record: any): boolean => platformOf(record) === 'mt4';

// ── The broker's own server names, kept apart per terminal ───────────────────
//
// A member must never point an MT5 login at an MT4 server or the reverse, so the
// lists are separate and each form only ever offers its own. The MT5 names below
// are the Servers StarTrader hands out for MT5. The MT4 list starts empty on
// purpose: no MT4 server name has been confirmed by the broker yet, and a made-up
// name would be worse than none. Until it fills from the broker's own list, an
// MT4 member types the server exactly as their email shows it — which is what
// every member already does today — and the cross-terminal checks below still
// refuse a server that plainly belongs to the other terminal.
export const SERVERS: Record<Platform, string[]> = {
  mt5: [
    'STARTRADERFinancial-Live',
    'STARTRADERFinancial-Live2',
    'STARTRADERFinancial-Live3',
    'STARTRADERFinancial-Live4',
    'STARTRADERFinancial-Demo',
  ],
  mt4: [],
};

export const serversFor = (platform: unknown): string[] => [...SERVERS[normalizePlatform(platform)]];

const simplify = (server: unknown) =>
  String(server ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

// The other terminal's tag written into a server name ("MT5STARTRADER…",
// "StarTrader-MT4"), which is the one shape that unmistakably belongs to the
// other terminal.
function carriesOtherTag(server: unknown, platform: Platform): boolean {
  const s = simplify(server);
  return platform === 'mt4' ? s.includes('mt5') : s.includes('mt4');
}

/**
 * The cross-terminal refusal, or null when the server may be used for this
 * platform. A server on the other platform's list, or one that names the other
 * terminal, is refused; an unknown name is accepted as typed.
 */
export function platformServerIssue(
  rawServer: unknown,
  rawPlatform: unknown
): { field: string; error: string } | null {
  const platform = normalizePlatform(rawPlatform);
  const other: Platform = platform === 'mt4' ? 'mt5' : 'mt4';
  const server = simplify(rawServer);
  if (!server) return null; // emptiness is the server-length check's business
  if (SERVERS[other].some((name) => simplify(name) === server) || carriesOtherTag(rawServer, platform)) {
    return {
      field: 'mt5_server',
      error: `That is an ${PLATFORM_LABEL[other]} server. Enter the ${PLATFORM_LABEL[platform]} server from your StarTrader email.`,
    };
  }
  return null;
}

// ── What MT4 accounts can and cannot do yet ──────────────────────────────────
//
// Reads (balance, equity, positions, trade history, withdrawals, results,
// charts) run on both terminals. Copying does not: the order path is built and
// proven against an MT5 account's ticket, filling and hedging behaviour, and
// guessing at MT4 order handling on a real money account is exactly what this
// app must never do. So an MT4 account is READ-ONLY and says so plainly.
export const MT4_COPY_HELD_MESSAGE =
  'MT4 copy trading coming soon. This account is read-only in The System for now — your balance, positions, trade history and results all work as normal.';

/** Copying is available only on MT5 until MT4 order handling has been proven. */
export const canCopy = (platformOrRecord: unknown): boolean =>
  (typeof platformOrRecord === 'string' ? normalizePlatform(platformOrRecord) : platformOf(platformOrRecord)) ===
  'mt5';