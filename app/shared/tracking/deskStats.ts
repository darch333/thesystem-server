// The desk's stat day — ONE boundary, one implementation, every desk screen.
//
// A desk stat day runs from 00:00 to 23:59 in Europe/Dublin: a signal counts
// towards the Dublin calendar day it was posted on. The signals desk runs 24
// hours a day, so there is no longer a 06:00 hand-over and no rule that holds
// the previous day's numbers until the first signal after 06:00 — at 00:00 the
// desk is on the new day, at zero until its first result.
//
// The Dublin day is computed through the real time zone, never a fixed offset,
// so the two days a year the clocks move are right:
//   • clocks forward  (last Sunday of March, 01:00 UTC): that day is 23h long
//   • clocks back     (last Sunday of October, 01:00 UTC): that day is 25h long
//
// Only the DESK STATS day lives here. The board's rotation stamp (deskDay.ts,
// which decides when an older board is archived) is a separate mechanism and is
// untouched; so are the member journal's own day, the broker's day and the Auto
// Execution daily-loss day.

import { signalResultPips, peakTpOf } from "./pips.ts";

const STATS_TZ = "Europe/Dublin";

// The wall-clock parts of an instant in Dublin.
function zonedParts(atMs: number) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: STATS_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(atMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute"), second: get("second") };
}

// How far ahead of UTC Dublin's wall clock is at that instant (ms).
function offsetMs(atMs: number) {
  const p = zonedParts(atMs);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - Math.floor(atMs / 1000) * 1000;
}

// The instant a Dublin wall-clock time happens (used only for day starts, which
// are never inside the DST change — Dublin moves at 01:00 local).
function wallToUtc(year: number, month: number, day: number) {
  const wall = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const next = wall - offsetMs(guess);
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

// The desk stat day an instant belongs to: YYYY-MM-DD, Dublin.
export function statsDayKey(atMs: number = Date.now()): string {
  const p = zonedParts(atMs);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

// The exact window of a desk stat day, in absolute instants. A day is 23, 24 or
// 25 hours long; nothing here assumes 24.
export function statsDayRange(atMs: number = Date.now()) {
  const p = zonedParts(atMs);
  const startMs = wallToUtc(p.year, p.month, p.day);
  const nextWall = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  const endMs = wallToUtc(nextWall.getUTCFullYear(), nextWall.getUTCMonth() + 1, nextWall.getUTCDate());
  return { key: `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`, startMs, endMs };
}

// The same day, shifted back by whole Dublin days — for reading a past day.
export function statsDayStart(key: string) {
  const [y, m, d] = String(key).split("-").map(Number);
  return wallToUtc(y, m, d);
}

// ── The tally ───────────────────────────────────────────────────────────────
// Moved unchanged from dailyWinRate: the win, loss, break-even and running rules
// and the pip figure are exactly as they were. Only which signals are handed to
// it has changed — the day's signals, instead of the whole un-archived board.

const OPEN = ["active", "tp1_hit", "tp2_hit", "tp3_hit", "tp4_hit", "tp5_hit"];

const ALIASES: Record<string, string> = {
  GOLD: "XAUUSD",
  XAU: "XAUUSD",
  BITCOIN: "BTCUSD",
  BTC: "BTCUSD",
};

function normPair(pair: any): string {
  const raw = String(pair || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return ALIASES[raw] || raw || "UNKNOWN";
}

export type Bucket = {
  pair: string;
  total: number;
  wins: number;
  losses: number;
  breakeven: number;
  open: number;
  decided: number;
  winRate: number | null;
  pips: number;
  tp: Record<number, number>;
};

function newBucket(pair: string): Bucket {
  return { pair, total: 0, wins: 0, losses: 0, breakeven: 0, open: 0, decided: 0, winRate: null, pips: 0, tp: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } };
}

function stoppedOut(s: any): boolean {
  if (peakTpOf(s) >= 1) return false;
  if (s?.entry_hit !== true) return false;
  const stop = Number(s?.stop_loss);
  const last = Number(s?.last_price);
  if (!Number.isFinite(stop) || stop <= 0 || !Number.isFinite(last) || last <= 0) return false;
  return s?.direction === "sell" ? last >= stop : last <= stop;
}

function bucketOf(s: any) {
  const peak = peakTpOf(s);
  const out = stoppedOut(s);
  const isWin = peak >= 1;
  const isBe = !isWin && s.status === "closed_breakeven";
  const isLoss = !isWin && !isBe && (s.status === "closed_loss" || out);
  const isOpen = !isWin && !isBe && !isLoss && OPEN.includes(s.status);
  return { peak, isWin, isLoss, isBe, isOpen };
}

export function tallyDeskSignals(signals: any[]) {
  const totals = { total: 0, wins: 0, losses: 0, breakeven: 0, open: 0, decided: 0, winRate: null as number | null, pips: 0 as number };
  const tp: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const bySymbol = new Map<string, Bucket>();

  for (const s of signals || []) {
    const bucket = bySymbol.get(normPair(s.pair)) || (() => {
      const b = newBucket(normPair(s.pair));
      bySymbol.set(b.pair, b);
      return b;
    })();

    const { peak: best, isWin, isLoss, isBe, isOpen } = bucketOf(s);

    bucket.total++;
    const pips = signalResultPips(s);
    bucket.pips += pips;
    totals.pips += pips;
    if (isWin) { bucket.wins++; bucket.decided++; }
    if (isLoss) { bucket.losses++; bucket.decided++; }
    if (isBe) bucket.breakeven++;
    if (isOpen) bucket.open++;
    for (let n = 1; n <= 5; n++) if (best >= n) bucket.tp[n]++;

    totals.total++;
    if (isWin) { totals.wins++; totals.decided++; }
    if (isLoss) { totals.losses++; totals.decided++; }
    if (isBe) totals.breakeven++;
    if (isOpen) totals.open++;
    for (let n = 1; n <= 5; n++) if (best >= n) tp[n]++;
  }

  totals.winRate = totals.decided ? Math.round((totals.wins / totals.decided) * 100) : null;
  totals.pips = Math.round(totals.pips * 10) / 10;

  const symbols = Array.from(bySymbol.values())
    .map((b) => ({
      ...b,
      pips: Math.round((b.pips ?? 0) * 10) / 10,
      winRate: b.decided ? Math.round((b.wins / b.decided) * 100) : null,
    }))
    .sort((a, b) => b.total - a.total || a.pair.localeCompare(b.pair));

  return { totals, tp, symbols };
}

const FIELDS = ["pair", "status", "direction", "entry_min", "entry_max", "stop_loss", "tp1", "tp2", "tp3", "tp4", "tp5", "best_tp", "peak_tp", "peak_pips", "result_pips", "entry_hit", "last_price", "created_date"];

// Every signal POSTED inside a window, paged through in full. One read, used by
// both the period tally and the day-by-day week, so the two can never disagree.
async function readWindow(svc: any, startMs: number, endMs: number) {
  const endIso = new Date(endMs).toISOString();
  const query: any = {
    created_date: startMs > 0 ? { $gte: new Date(startMs).toISOString(), $lt: endIso } : { $lt: endIso },
  };
  const rows: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 24; page += 1) {
    const res = await svc.entities.Signal.filter(query, {
      limit: 500,
      fields: FIELDS,
      ...(cursor ? { cursor } : {}),
    });
    rows.push(...(res?.items || []));
    cursor = res?.next_cursor;
    if (!cursor || !res?.has_more) break;
  }
  return rows;
}

// ── The windows a desk can be read over ─────────────────────────────────────
// Today is the day; the others step back a week, a fortnight or a month on the
// SAME Irish calendar, so a past week starts at its Monday 00:00 Dublin and a
// past month at its 1st — never a rolling 168 hours that would split a day in
// two. Every window ends at a day boundary, so no time is counted twice.

export type StatsPeriod =
  | "today" | "2w" | "this_week" | "last_week" | "this_month" | "last_month"
  | "3m" | "this_year" | "last_year" | "all";

export const STATS_PERIODS: { id: StatsPeriod; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "2w", label: "Past 2 weeks" },
  { id: "this_week", label: "This week" },
  { id: "last_week", label: "Last week" },
  { id: "this_month", label: "This month" },
  { id: "last_month", label: "Last month" },
  { id: "3m", label: "Past 3 months" },
  { id: "this_year", label: "This year" },
  { id: "last_year", label: "Last year" },
  { id: "all", label: "All time" },
];

// A named window, as absolute instants. An unknown name falls back to today.
export function statsPeriodRange(period: string = "today", atMs: number = Date.now()) {
  const p = zonedParts(atMs);
  const found = STATS_PERIODS.find((x) => x.id === period);
  const id: StatsPeriod = found ? found.id : "today";
  const label = (found || STATS_PERIODS[0]).label;

  // Monday = 0, so a week always starts on its Monday.
  const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  const sinceMonday = (dow + 6) % 7;

  let startMs = wallToUtc(p.year, p.month, p.day);
  let endMs = wallToUtc(p.year, p.month, p.day + 1);

  if (id === "2w") {
    startMs = wallToUtc(p.year, p.month, p.day - 13);
  } else if (id === "this_week") {
    startMs = wallToUtc(p.year, p.month, p.day - sinceMonday);
  } else if (id === "last_week") {
    startMs = wallToUtc(p.year, p.month, p.day - sinceMonday - 7);
    endMs = wallToUtc(p.year, p.month, p.day - sinceMonday);
  } else if (id === "this_month") {
    startMs = wallToUtc(p.year, p.month, 1);
  } else if (id === "last_month") {
    startMs = wallToUtc(p.year, p.month - 1, 1);
    endMs = wallToUtc(p.year, p.month, 1);
  } else if (id === "3m") {
    // This month and the two before it, each from its own 1st.
    startMs = wallToUtc(p.year, p.month - 2, 1);
  } else if (id === "this_year") {
    startMs = wallToUtc(p.year, 1, 1);
  } else if (id === "last_year") {
    startMs = wallToUtc(p.year - 1, 1, 1);
    endMs = wallToUtc(p.year, 1, 1);
  } else if (id === "all") {
    // No lower bound at all — the start is wherever the record starts.
    startMs = 0;
  }

  return { period: id, label, startMs, endMs };
}

// The window, read: every signal POSTED inside it, whatever anyone has since
// done with it, tallied by the desk's own rules. Archived or not makes no
// difference — a window's signals are its signals. A busy fortnight or month
// is paged through, so no result is left out of the count.
export async function readDeskStats(svc: any, period: string = "today", atMs: number = Date.now()) {
  const range = statsPeriodRange(period, atMs);
  const endIso = new Date(range.endMs).toISOString();

  const rows = await readWindow(svc, range.startMs, range.endMs);

  // All time starts where the record starts: the oldest signal actually stored,
  // never a made-up epoch, so the window the panel shows is the window it read.
  let startIso: string | null = range.startMs > 0 ? new Date(range.startMs).toISOString() : null;
  if (!startIso && rows.length) {
    const oldest = rows.reduce((min, r) => {
      const t = Date.parse(r?.created_date);
      return Number.isFinite(t) && t < min ? t : min;
    }, Infinity);
    if (Number.isFinite(oldest)) startIso = new Date(oldest).toISOString();
  }

  const tally = tallyDeskSignals(rows);
  return {
    period: range.period,
    period_label: range.label,
    range_start: startIso,
    range_end: endIso,
    desk_day: statsDayKey(atMs),
    day_zone: STATS_TZ,
    ...tally.totals,
    tp: tally.tp,
    symbols: tally.symbols,
  };
}

// The desk's day, read — the same function, on today's window.
export async function readDeskDay(svc: any, atMs: number = Date.now()) {
  return readDeskStats(svc, "today", atMs);
}

// ── The week, day by day: Monday to Friday, Dublin time ─────────────────────
// The same signals, the same day boundary and the same result rule as every
// other desk reading — only split into the five trading days and totalled.
//
// A signal belongs to the Dublin day it was POSTED on, which is exactly how the
// desk's day has always been counted here (see the note at the top of this
// module). The window stops at Saturday 00:00, so the five bars and the two
// week totals cover precisely the days shown and nothing else.
export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri"];

export async function readDeskStatsByDay(svc: any, atMs: number = Date.now()) {
  const p = zonedParts(atMs);
  const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(); // 0 Sun … 6 Sat
  const sinceMonday = (dow + 6) % 7;
  const dayStart = (offset: number) => wallToUtc(p.year, p.month, p.day - sinceMonday + offset);

  const startMs = dayStart(0);
  const endMs = dayStart(5); // Saturday 00:00 — five trading days, no weekend.
  const rows = await readWindow(svc, startMs, endMs);
  const tally = tallyDeskSignals(rows);

  const days = WEEKDAY_LABELS.map((label, i) => {
    const s = dayStart(i);
    const e = dayStart(i + 1);
    const bucket = rows.filter((r) => {
      const t = Date.parse(r?.created_date);
      return Number.isFinite(t) && t >= s && t < e;
    });
    const totals = tallyDeskSignals(bucket).totals;
    return {
      label,
      key: statsDayKey(s),
      pips: totals.pips,
      total: totals.total,
      wins: totals.wins,
      losses: totals.losses,
      decided: totals.decided,
      winRate: totals.winRate,
    };
  });

  return {
    period: "this_week",
    period_label: "This week",
    range_start: new Date(startMs).toISOString(),
    range_end: new Date(endMs).toISOString(),
    desk_day: statsDayKey(atMs),
    day_zone: STATS_TZ,
    ...tally.totals,
    tp: tally.tp,
    symbols: tally.symbols,
    days,
  };
}