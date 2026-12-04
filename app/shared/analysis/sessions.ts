// Session engine.
//
// Sessions are defined in New York local time and resolved through the runtime's
// timezone database, so daylight saving is handled by the platform rather than
// by a hard-coded offset that would be wrong for half the year.

import type { Candle } from "../market/types.ts";

export type SessionName = "asia" | "london" | "overlap" | "newyork" | "closed";

const SESSION_LABEL: Record<SessionName, string> = {
  asia: "Asian session",
  london: "London session",
  overlap: "London / New York overlap",
  newyork: "New York session",
  closed: "Market closed",
};

const formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  weekday: "short",
  hour12: false,
});

export const sessionLabel = (s: SessionName): string => SESSION_LABEL[s];

// New York wall-clock parts for an instant.
export function nyParts(ts: number): { hour: number; minute: number; weekday: string } {
  const parts = formatter.formatToParts(new Date(ts));
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  const hour = parseInt(get("hour"), 10) % 24;
  return { hour, minute: parseInt(get("minute"), 10), weekday: get("weekday") };
}

export function sessionOf(ts: number): SessionName {
  const { hour, weekday } = nyParts(ts);
  // The FX week runs from Sunday evening to Friday evening, New York time.
  if (weekday === "Sat") return "closed";
  if (weekday === "Sun" && hour < 17) return "closed";
  if (weekday === "Fri" && hour >= 17) return "closed";

  if (hour >= 20 || hour < 3) return "asia";
  if (hour >= 3 && hour < 8) return "london";
  if (hour >= 8 && hour < 12) return "overlap";
  if (hour >= 12 && hour < 17) return "newyork";
  return "asia"; // 17:00-20:00 is the quiet handover into Asia
}

export interface SessionRange {
  session: SessionName;
  label: string;
  day: string;
  high: number;
  low: number;
  range: number;
  bars: number;
}

// The high, low and range of each session over the recent past — the raw
// material for "how does this instrument behave in London" questions.
export function sessionRanges(candles: Candle[], days = 5): SessionRange[] {
  const buckets = new Map<string, Candle[]>();
  const order: string[] = [];

  candles.forEach((c) => {
    const s = sessionOf(c.t);
    if (s === "closed") return;
    const key = `${new Date(c.t).toISOString().slice(0, 10)}|${s}`;
    if (!buckets.has(key)) {
      buckets.set(key, []);
      order.push(key);
    }
    buckets.get(key)!.push(c);
  });

  const out: SessionRange[] = order.map((key) => {
    const [day, session] = key.split("|") as [string, SessionName];
    const group = buckets.get(key)!;
    const high = Math.max(...group.map((c) => c.h));
    const low = Math.min(...group.map((c) => c.l));
    return {
      session,
      label: SESSION_LABEL[session],
      day,
      high,
      low,
      range: high - low,
      bars: group.length,
    };
  });

  const keep = new Set(order.slice(-days * 4));
  return out.filter((r) => keep.has(`${r.day}|${r.session}`));
}

// The most recent session extremes, as levels the liquidity engine can watch.
export function sessionLevels(candles: Candle[]): { source: string; kind: "high" | "low"; price: number; time: number; index: number }[] {
  const ranges = sessionRanges(candles, 3);
  const out: { source: string; kind: "high" | "low"; price: number; time: number; index: number }[] = [];
  const last = ranges.slice(-6);

  last.forEach((r) => {
    const inSession = candles.filter((c) => sessionOf(c.t) === r.session && new Date(c.t).toISOString().slice(0, 10) === r.day);
    if (!inSession.length) return;
    const hi = inSession.reduce((a, c) => (c.h > a.h ? c : a), inSession[0]);
    const lo = inSession.reduce((a, c) => (c.l < a.l ? c : a), inSession[0]);
    const hiIdx = candles.indexOf(hi);
    const loIdx = candles.indexOf(lo);
    out.push({ source: `${r.label} high`, kind: "high", price: hi.h, time: hi.t, index: hiIdx });
    out.push({ source: `${r.label} low`, kind: "low", price: lo.l, time: lo.t, index: loIdx });
  });

  return out;
}

// Average range per session — this instrument's own personality, not a rule
// of thumb borrowed from another market.
export function sessionProfile(ranges: SessionRange[]): { session: SessionName; label: string; avgRange: number; samples: number }[] {
  const map = new Map<SessionName, number[]>();
  ranges.forEach((r) => {
    if (!map.has(r.session)) map.set(r.session, []);
    map.get(r.session)!.push(r.range);
  });
  return Array.from(map.entries()).map(([session, list]) => ({
    session,
    label: SESSION_LABEL[session],
    avgRange: list.reduce((a, b) => a + b, 0) / list.length,
    samples: list.length,
  }));
}