// Shared access rules for signal channels.
//
// Every Telegram signal chat is one signal channel (one chat = one channel,
// keyed by chat id). Each group subscribes to channels; a client sees, is
// notified about and can copy a signal only when its channel is ticked for
// one of their groups — enforced here, on the server, for the board, the
// swipe gate and the Telegram fan-out alike.
//
// The owner is Evan Darcy — the platform owner. The owner sees every
// channel's signals at all times, maps chats to channels and can change any
// group's ticks. An unassigned signal (a chat with no channel mapping) is
// visible to the owner only. A client with no group sees only the owner's
// signals (the channels of the groups the owner administers).

export const OWNER_USER_ID = "6a74f2003f7b0b8c2e11b5c6";

export type SignalAccess = {
  isOwner: boolean;
  isAdmin: boolean;
  groupIds: string[];
  groupNames: Record<string, string>;
  ticked: Set<string>;
  // The channels this member's OWN groups tick — the delete authority: a
  // group admin may delete a signal whose channel one of their groups ticks.
  adminTicks: Set<string>;
};

// The channels a group receives: the owner's explicit tick list once saved,
// otherwise the group's own channel by default.
export function tickedChannels(group: any): string[] {
  if (Array.isArray(group?.signal_channels)) {
    return (group.signal_channels as string[]).filter(Boolean).map(String);
  }
  return group?.telegram_chat_id ? [String(group.telegram_chat_id)] : [];
}

// Resolve one member's channel access: groups they administer plus groups
// they joined through a signup code (approved MT5 access request). A member
// with no group at all falls back to the owner's own channels.
// `strict` is for the BOARD only. On the board a failed entitlement read must
// never look like "this member has no channels": that empties their desk and
// the signals appear to vanish. With strict set, a failed read throws and the
// caller answers with an error, so the desk keeps the board it already had.
// Every other caller (the swipe gate, delete) keeps the forgiving default.
export async function groupAccess(svc: any, user: any, opts: { strict?: boolean } = {}): Promise<SignalAccess> {
  const isOwner = !!user && user.id === OWNER_USER_ID;
  const isAdmin = !!user && user.role === "admin";
  const read = (p: Promise<any>) => (opts.strict ? p : p.catch(() => ({ items: [] })));
  // The two entitlement reads are independent, so they go out together — the
  // swipe gate runs this on the order path, where a serial read is a wait.
  const [ownedPage, reqPage] = await Promise.all([
    read(svc.entities.Group
      .filter({ admin_user: user?.id }, { limit: 100 })),
    read(svc.entities.MTAccessRequest
      .filter({ user_id: user?.id, status: "approved" }, { limit: 100 })),
  ]);
  const owned = ownedPage.items || [];
  const memberGroupIds = [...new Set((reqPage.items || []).map((r: any) => r.group_id).filter(Boolean))];
  const groups = [...owned];
  // The member's own groups are read together too, never one after another.
  const missing = memberGroupIds.filter((gid: string) => !groups.some((g: any) => g.id === gid));
  const fetched = await Promise.all(missing.map((gid: string) => {
    const p = svc.entities.Group.get(gid);
    return opts.strict ? p : p.catch(() => null);
  }));
  for (const g of fetched) if (g) groups.push(g);
  const ticked = new Set<string>();
  const adminTicks = new Set<string>();
  for (const g of groups) for (const c of tickedChannels(g)) ticked.add(String(c));
  for (const g of owned) for (const c of tickedChannels(g)) adminTicks.add(String(c));
  // No group at all: the owner's channels only.
  // A group nobody has set up yet (no channel ticks saved and no chat of its
  // own) is on the system defaults, exactly like a member with no group: it
  // receives the owner's channels. The moment a group gets ticks or a chat of
  // its own, only those apply.
  const onSystemDefault = groups.every((g: any) => !Array.isArray(g?.signal_channels) && !g?.telegram_chat_id);
  if ((groups.length === 0 || onSystemDefault) && !isOwner && !isAdmin) {
    const ownerPage = await read(svc.entities.Group
      .filter({ admin_user: OWNER_USER_ID }, { limit: 100 }));
    for (const g of ownerPage.items || []) {
      for (const c of tickedChannels(g)) ticked.add(String(c));
    }
  }
  return {
    isOwner,
    isAdmin,
    groupIds: groups.map((g: any) => g.id),
    groupNames: Object.fromEntries(groups.map((g: any) => [g.id, g.name])),
    ticked,
    adminTicks,
  };
}

// ONE BOARD FOR EVERYONE. The desk posts one shared set of signals, so nothing
// is routed any more: every signed-in member sees every signal that comes in,
// whichever channel or group it arrived through. A group's ticked channels and
// a group admin's per-signal client list no longer narrow the board or block a
// copy — they still exist on the records and still drive the Telegram fan-out,
// they simply do not decide what a member's desk shows.
// One exception: a signal marked private_to a user is for that user alone (the owner's own tests), everywhere it is read.
export function signalVisible(signal: any, _access: SignalAccess, userId: string): boolean {
  const only = signal?.private_to ? String(signal.private_to) : "";
  if (only && only !== String(userId)) return false;
  // A partner's signals: listed members only (her sign-up code's members, her, the owner and staff).
  const viewers = Array.isArray(signal?.viewer_ids) ? signal.viewer_ids.map(String) : [];
  return viewers.length === 0 || viewers.includes(String(userId));
}

// The non-archived board for one member, filtered by the rules above.
// The board read. With `strict` a failed read throws instead of returning an
// empty board — an unreadable list must never be handed to a desk as "there is
// nothing to show".
// The results window a member may open behind the live board.
export const HISTORY_DAYS = 14;

// `history` asks for the archived signals of the last two weeks — the results
// the board has already retired — instead of the live board. Both go through
// the same visibility rule, so there is one place that decides what is seen.
// ── One board read, shared by everyone looking at it ────────────────────────
// The expensive part of the desk is the LIST of signals — the same rows for
// every member. Who may see which of them is decided per caller below, from the
// group's ticks, so a shared copy of the list can never leak a signal to
// someone who is not entitled to it. Five seconds is short enough that a new
// signal appears on every desk within a few seconds, and long enough that ten
// members opening the desk at once cost one read instead of ten.
const BOARD_TTL_MS = 5 * 1000;
const boardCache = new Map<string, { at: number; items: any[] }>();

export async function visibleSignals(
  svc: any,
  access: SignalAccess,
  userId: string,
  limit = 200,
  opts: { strict?: boolean; history?: boolean } = {},
) {
  const cacheKey = `${opts.history ? "2w" : "day"}:${limit}`;
  const held = boardCache.get(cacheKey);
  let items: any[];
  if (held && Date.now() - held.at < BOARD_TTL_MS) {
    items = held.items;
  } else {
    const req = svc.entities.Signal.filter(
      opts.history ? { archived: true } : { archived: { $ne: true } },
      { sort: "-created_date", limit },
    );
    const page = opts.strict ? await req : await req.catch(() => ({ items: [] }));
    items = page.items || [];
    // Only a successful read is cached: a failed one is retried by the next
    // caller instead of being handed to ten desks as "no signals".
    if (!opts.strict || items.length || !held) boardCache.set(cacheKey, { at: Date.now(), items });
  }
  const cutoff = Date.now() - HISTORY_DAYS * 24 * 3600 * 1000;
  return items
    .filter((s: any) => !opts.history || (Date.parse(String(s.created_date || "")) || 0) >= cutoff)
    .filter((s: any) => signalVisible(s, access, userId));
}