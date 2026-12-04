// The owner's account id, in one place.
//
// The owner is the only account that sees every client and every group. It is
// not a role — the owner is an ordinary admin account with this id — so every
// scope check compares against this constant and nothing else.

export const OWNER_USER_ID = "6a74f2003f7b0b8c2e11b5c6";

export function isOwnerId(userId: string | null | undefined): boolean {
  return !!userId && String(userId) === OWNER_USER_ID;
}