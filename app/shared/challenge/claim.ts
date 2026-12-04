// WHICH MT5 LOGIN MAY BECOME A CHALLENGE ACCOUNT.
//
// Pure: it is handed the rows that already exist and decides, so the function
// and the tests can never disagree about whether a login is spoken for. The
// challenge account must be an account of its own — never the desk's LIVE
// TESTING account, never one of the member's copy-trading accounts, never an
// account already linked to the app for anyone else.
export type ClaimRow = { login?: string; owner_user_id?: string; created_by_id?: string };

export type ClaimVerdict = { code: string; error: string } | null;

const key = (v: any) => String(v ?? "").replace(/\s+/g, "").trim();

const LIVE_TESTING = {
  code: "live_testing",
  error: "That login belongs to the desk's own testing account. Open a separate MT5 account for the challenge.",
};
const OWN_ACCOUNT = {
  code: "own_account",
  error: "That's one of your copy-trading accounts. The challenge needs its own separate MT5 account — open a new one at StarTrader.",
};
const OTHER_ACCOUNT = {
  code: "other_account",
  error: "That login is already linked to an account in the app. The challenge needs an MT5 account that isn't used anywhere else.",
};
const OTHER_CHALLENGE = {
  code: "other_challenge",
  error: "That login is already used by another member's challenge. Open a separate MT5 account.",
};

export function claimVerdict(input: {
  login: string;
  userId: string;
  liveTesting?: ClaimRow[];
  accounts?: ClaimRow[];
  challenges?: ClaimRow[];
}): ClaimVerdict {
  const login = key(input?.login);
  if (!login) return null;
  const userId = String(input?.userId || "");

  // 1. The desk's own testing account, whatever its record is called.
  if ((input.liveTesting || []).some((r) => key(r?.login) === login)) return LIVE_TESTING;

  // 2. Every MT5 account already connected to the app, for any member. The
  //    member's own copy-trading account is named as such, so the reason is
  //    the one they can act on.
  const accounts = input.accounts || [];
  const mine = accounts.some((r) => key(r?.login) === login && (r.owner_user_id === userId || r.created_by_id === userId));
  if (mine) return OWN_ACCOUNT;
  if (accounts.some((r) => key(r?.login) === login)) return OTHER_ACCOUNT;

  // 3. Another member's challenge. The member's own earlier challenge may be
  //    continued — it is their account, not someone else's.
  const taken = (input.challenges || []).some(
    (r) => key(r?.login) === login && r.owner_user_id && r.owner_user_id !== userId,
  );
  if (taken) return OTHER_CHALLENGE;

  return null;
}