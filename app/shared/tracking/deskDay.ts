// The desk's day. A desk day runs from 06:00 to 06:00 in Europe/Dublin: a signal
// posted before 06:00 belongs to the previous desk day. The key is YYYY-MM-DD.

const DESK_TZ = "Europe/Dublin";
const DAY_START_HOUR = 6;

export function deskDayKey(atMs: number = Date.now()): string {
  const shifted = new Date(atMs - DAY_START_HOUR * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: DESK_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(shifted);
}

// The desk day a signal belongs to — its own stamp when it has one, otherwise
// derived from when it was created (older records predate the stamp).
export function effectiveDeskDay(s: any): string {
  return s?.board_day || deskDayKey(new Date(s?.created_date || Date.now()).getTime());
}

// Board rotation. The board holds the current desk day — and any older days
// still on it — until the first signal of a NEW desk day lands. At that moment
// the older days are archived: marked, never deleted, results history preserved.
export async function archiveOlderBoardDays(svc: any, newDayKey: string) {
  const page = await svc.entities.Signal.filter(
    { archived: { $ne: true } },
    { limit: 500, fields: ["id", "board_day", "created_date"] }
  );
  const board = page?.items || [];
  const older = board.filter((s: any) => effectiveDeskDay(s) < newDayKey);
  if (!older.length) return { archived: 0 };
  await svc.entities.Signal.bulkUpdate(
    older.map((s: any) => ({ id: s.id, archived: true, archived_day: effectiveDeskDay(s) }))
  );
  return { archived: older.length };
}