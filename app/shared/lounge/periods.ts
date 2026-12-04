// The lounge's periods, in desk time (Europe/Dublin) — the same zone the signal
// desk runs on.
//
// Weekly runs Monday 00:00 to the following Monday 00:00; monthly runs the
// calendar month. Every boundary is a local midnight, so the clock change in
// March and October never shifts a period by an hour.

const TZ = "Europe/Dublin";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pad = (n: number) => String(n).padStart(2, "0");

function zoneParts(ms: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const p: Record<string, string> = {};
  for (const part of parts) p[part.type] = part.value;
  return {
    y: Number(p.year),
    m: Number(p.month),
    d: Number(p.day),
    hh: Number(p.hour) % 24,
    mm: Number(p.minute),
    ss: Number(p.second),
  };
}

// How far ahead of UTC the desk is at that instant (ms).
function zoneOffsetMs(ms: number): number {
  const p = zoneParts(ms);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - ms;
}

// The desk calendar day an instant falls on.
export function deskDate(ms: number) {
  const { y, m, d } = zoneParts(ms);
  return { y, m, d };
}

// The instant of a desk-local midnight (00:00 Dublin time).
export function deskMidnight(y: number, m: number, d: number): number {
  const wall = Date.UTC(y, m - 1, d);
  let guess = wall;
  // Two passes settle the offset, including across a clock change.
  for (let i = 0; i < 3; i++) guess = wall - zoneOffsetMs(guess);
  return guess;
}

// The desk-local midnight of a calendar day, `days` away from another one.
function shiftDay(y: number, m: number, d: number, days: number) {
  const t = new Date(Date.UTC(y, m - 1, d + days, 12));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

export function dayKey(y: number, m: number, d: number): string {
  return `${y}-${pad(m)}-${pad(d)}`;
}

// A stored trade_date (YYYY-MM-DD) as the instant its desk day began.
export function dateToMs(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date || ""));
  if (!m) return null;
  return deskMidnight(Number(m[1]), Number(m[2]), Number(m[3]));
}

export type BoardKind = "weekly" | "monthly";

export type Period = {
  board: BoardKind;
  key: string;
  label: string;
  starts_at: string;
  ends_at: string;
  starts_ms: number;
  ends_ms: number;
};

function weeklyPeriod(ms: number): Period {
  const { y, m, d } = deskDate(ms);
  // 0 = Sunday, so back up to the Monday that started this week.
  const back = (new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay() + 6) % 7;
  const start = shiftDay(y, m, d, -back);
  const end = shiftDay(start.y, start.m, start.d, 7);
  const sunday = shiftDay(start.y, start.m, start.d, 6);
  const starts = deskMidnight(start.y, start.m, start.d);
  const ends = deskMidnight(end.y, end.m, end.d);
  const label =
    start.m === sunday.m && start.y === sunday.y
      ? `${start.d} – ${sunday.d} ${MONTHS_SHORT[start.m - 1]} ${start.y}`
      : `${start.d} ${MONTHS_SHORT[start.m - 1]} – ${sunday.d} ${MONTHS_SHORT[sunday.m - 1]} ${sunday.y}`;
  return {
    board: "weekly",
    key: `weekly:${dayKey(start.y, start.m, start.d)}`,
    label,
    starts_at: new Date(starts).toISOString(),
    ends_at: new Date(ends).toISOString(),
    starts_ms: starts,
    ends_ms: ends,
  };
}

function monthlyPeriod(ms: number): Period {
  const { y, m } = deskDate(ms);
  const starts = deskMidnight(y, m, 1);
  const ends = deskMidnight(y, m + 1, 1);
  return {
    board: "monthly",
    key: `monthly:${y}-${pad(m)}`,
    label: `${MONTHS[m - 1]} ${y}`,
    starts_at: new Date(starts).toISOString(),
    ends_at: new Date(ends).toISOString(),
    starts_ms: starts,
    ends_ms: ends,
  };
}

export function periodAt(board: BoardKind, ms: number): Period {
  return board === "weekly" ? weeklyPeriod(ms) : monthlyPeriod(ms);
}

// The period that finished immediately before the one running now.
export function previousPeriod(board: BoardKind, ms: number): Period {
  return periodAt(board, periodAt(board, ms).starts_ms - 1);
}

// Recent finished periods, newest first — used to crown a winner that a period
// closing while the app was quiet left unrecorded. Never includes the live one.
export function recentClosedPeriods(board: BoardKind, ms: number, count: number): Period[] {
  const out: Period[] = [];
  let cursor = previousPeriod(board, ms);
  for (let i = 0; i < count; i++) {
    out.push(cursor);
    cursor = periodAt(board, cursor.starts_ms - 1);
  }
  return out;
}

// ISO for a stored trade date, at the moment that desk day began.
export function dateIso(date: string): string | null {
  const ms = dateToMs(date);
  return ms === null ? null : new Date(ms).toISOString();
}