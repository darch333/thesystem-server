// ── Who may join, and who may not ────────────────────────────────────────────
//
// A giveaway is for members who trade. So:
//   • the owner and the app's admins are NOT eligible — they run the giveaway,
//     they do not win it, and the screen says so plainly when they try;
//   • a member needs a connected MT5 account with stored, readable history,
//     because the leaderboard is built from closed positions. Without it they
//     are told to connect before they can join, and nothing is created for them.
//
// Everything here is a read of what is already stored. No broker is contacted.
import { isAdminPerson } from '../access/staff.ts';
import { isOwnerId } from '../access/owner.ts';
import { read } from '../db/read.ts';

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);

export const NOT_ELIGIBLE_STAFF =
  'The giveaway is for members. The owner and the app admins run it, so they cannot enter it.';
export const NEEDS_ACCOUNT =
  'Connect your MT5 account to join — the leaderboard is built from your closed trades.';

export async function staffBlock(svc: any, user: any): Promise<string | null> {
  if (isOwnerId(user?.id)) return NOT_ELIGIBLE_STAFF;
  const admin = await isAdminPerson(svc, user);
  return admin ? NOT_ELIGIBLE_STAFF : null;
}

// A member can join once something of theirs is stored: their own history row
// with closed positions in it. That is the same row the leaderboard reads, so
// "can be ranked" and "can be read" are never two different questions.
export async function historyBlock(svc: any, userId: string): Promise<string | null> {
  const state = await accountState(svc, userId);
  return state.readable ? null : NEEDS_ACCOUNT;
}

// ── Whether a member has an account at all, and whether it reads ─────────────
//
// Joining does NOT require this: everyone may opt in, and counting simply starts
// once their account reads. So this answers two separate questions, both from
// what is already stored — never from a broker:
//   has_account — an approved MT5 request, or any stored history row of theirs;
//   readable    — the history row the leaderboard itself reads.
//
// Two cheap reads per member, and only when a screen asks.
export async function accountState(
  svc: any,
  userId: string,
): Promise<{ has_account: boolean; readable: boolean }> {
  const [statePage, requestPage] = await Promise.all([
    read(() => svc.entities.IbHistoryState.filter({ user_id: userId }, { limit: 1 }), {
      label: 'Your stored history',
    }),
    read(
      () => svc.entities.MTAccessRequest.filter({ user_id: userId, status: 'approved' }, { limit: 1 }),
      { label: 'Your MT5 account' },
    ).catch(() => null),
  ]);
  const state = rowsOf(statePage)[0];
  const request = rowsOf(requestPage)[0];
  const positions = Number(state?.positions || 0);
  const readable = !!state && (positions > 0 || state.complete === true || str(state.status) === 'partial');
  const has_account = !!state || (!!request && !!str(request.mt5_login));
  return { has_account: has_account || readable, readable };
}