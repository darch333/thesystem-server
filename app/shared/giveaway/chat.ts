// Is this member in the giveaway's chat?
//
// There is ONE chat in the app — the Traders Lounge live room — so opting in to
// a giveaway adds a member to that same room; it never creates a second room,
// a second message store or a second set of rules. Membership is just the
// member's own accepted entry: while it says opted_in, they are in it. An
// entry made before the chat stamp existed is a member too, joined at their
// opt-in time.
//
// Nothing here writes, posts or announces anything: it answers one question
// from a row the opt-in already wrote.
export async function giveawayChatMember(svc: any, userId: string) {
  if (!svc || !userId) return null;
  const page = await svc.entities.GiveawayEntry
    .filter({ user_id: userId, status: 'opted_in' }, { limit: 1 })
    .catch(() => ({ items: [] }));
  const row = (Array.isArray(page) ? page : page?.items || [])[0];
  if (!row) return null;
  return { id: row.id, giveaway_id: row.giveaway_id, joined_at: row.chat_joined_at || row.opted_in_at || null };
}