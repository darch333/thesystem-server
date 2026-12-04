// ── Auto execution: the engine's own calendar day ───────────────────────────
//
// ONE day key for the whole engine, in Europe/Dublin whatever the device, the
// browser or the server clock is set to — winter or summer. Both the day's
// opening balance (the figure the -5% limit is measured against) and the halt
// row use it, so the balance resets at exactly the moment the halt lifts:
// midnight Irish time. Two different day keys would leave the engine measuring
// a new day against yesterday's balance for an hour in summer.
//
// Pure: no reads, no writes, no clock but the one passed in.

export const DUBLIN_TZ = 'Europe/Dublin';

export function dublinDayKey(nowMs: number = Date.now()): string {
  try {
    // en-CA formats as YYYY-MM-DD, which is the key everything compares.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: DUBLIN_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(nowMs));
  } catch {
    // A runtime without the time zone data falls back to UTC rather than throwing.
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}