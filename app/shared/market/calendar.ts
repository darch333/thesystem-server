// Economic calendar.
//
// A free, keyless weekly calendar with an impact level on every entry. It is
// fetched once per cycle and stored, so the scanner can answer one question:
// is there high-impact news close enough to make this setup unsafe to call.
//
// Nothing here decides whether a signal is valid — it only reports risk.

export interface CalendarEvent {
  event_key: string;
  title: string;
  country: string;
  currency: string;
  impact: "high" | "medium" | "low" | "holiday";
  at: number; // epoch ms
  forecast: string | null;
  previous: string | null;
}

const FEED = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";

const impactOf = (raw: string): CalendarEvent["impact"] => {
  const v = String(raw || "").toLowerCase();
  if (v.startsWith("high")) return "high";
  if (v.startsWith("medium")) return "medium";
  if (v.startsWith("holiday")) return "holiday";
  return "low";
};

const clean = (v: any): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

// The calendar the scanner reads. A source that is down returns an empty list
// rather than throwing, so a feed outage never blocks the scan — it is reported
// as "news risk unavailable" instead.
export async function fetchCalendar(): Promise<CalendarEvent[]> {
  const res = await fetch(FEED, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return [];
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];

  return rows
    .map((r: any) => {
      const at = Date.parse(r?.date);
      if (!Number.isFinite(at)) return null;
      const title = clean(r?.title) || "Economic release";
      const country = clean(r?.country) || "US";
      return {
        event_key: `${country}:${title}:${at}`,
        title,
        country,
        currency: country === "US" ? "USD" : country,
        impact: impactOf(r?.impact),
        at,
        forecast: clean(r?.forecast),
        previous: clean(r?.previous),
      } as CalendarEvent;
    })
    .filter((e): e is CalendarEvent => e != null)
    .sort((a, b) => a.at - b.at);
}

// The currency an instrument answers to. All three instruments on the board are
// dollar-denominated, so a US release is the one that moves them.
export function currencyFor(symbol: string): string {
  if (symbol === "BTCUSD" || symbol === "XAUUSD" || symbol === "NAS100") return "USD";
  return symbol.slice(3) || "USD";
}

export interface NewsRisk {
  risk: boolean;
  available: boolean;
  window_minutes: number;
  events: { title: string; currency: string; at: number; minutes_away: number }[];
}

// High-impact releases inside the window, either side of now.
export function newsRisk(
  events: CalendarEvent[],
  symbol: string,
  now: number,
  windowMinutes: number,
): NewsRisk {
  const currency = currencyFor(symbol);
  const windowMs = windowMinutes * 60_000;

  const near = events
    .filter((e) => e.impact === "high" && e.currency === currency)
    .map((e) => ({ e, delta: e.at - now }))
    .filter(({ delta }) => Math.abs(delta) <= windowMs)
    .map(({ e, delta }) => ({
      title: e.title,
      currency: e.currency,
      at: e.at,
      minutes_away: Math.round(delta / 60_000),
    }));

  return {
    risk: near.length > 0,
    available: events.length > 0,
    window_minutes: windowMinutes,
    events: near,
  };
}