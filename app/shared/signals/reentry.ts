// ── The re-entry window: ONE setting ─────────────────────────────────────────
//
// While price sits outside a signal's entry zone the swipe is locked. When
// price LEAVES the zone its exit is stamped (ZoneGate.zone_left_at); price that
// comes back inside within this window makes the swipe available again, for
// members who have not already entered. Once the window has passed, the entry
// is closed for good — even if price returns, and even if it leaves again
// afterwards. The same number drives the server's gate, the quote cache's
// marker and the countdown on the signal card: change it here, nowhere else.

export const REENTRY_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

export const REENTRY_WINDOW_MIN = Math.round(REENTRY_WINDOW_MS / 60000);

// An entry is open only while a signal is still active — before TP1. The moment
// TP1 is reached the entry is finished for good — in the zone, out of it, or
// inside a re-entry window — and nothing reopens it.
export const ENTRY_OPEN_STATUSES = new Set(['active']);

export const TP_LOCKED_STATUSES = new Set(['tp1_hit', 'tp2_hit', 'tp3_hit', 'tp4_hit', 'tp5_hit']);

// The plain reasons, worded exactly where the card shows them in its
// "Entries closed" slot and where the gate refuses the same swipe.
export const REENTRY_REASONS = {
  newer: 'Entry closed: newer signal',
  window: 'Entry closed: window ended',
  entered: 'Entry closed: already entered',
  settled: 'Entry closed: this signal is settled',
  tp: 'Entry closed: TP1 reached',
};

// TP1 is the one TP limit: every status from TP1 upward carries the same
// reason, because TP1 has necessarily been reached on all of them.
export function entryClosedReason(status: any): string | null {
  const s = String(status || '');
  if (ENTRY_OPEN_STATUSES.has(s)) return null;
  if (TP_LOCKED_STATUSES.has(s)) return REENTRY_REASONS.tp;
  return REENTRY_REASONS.settled;
}