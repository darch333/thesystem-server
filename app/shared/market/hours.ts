// When the board's markets are actually open.
//
// The trading week for forex, metals and index CFDs runs from 5pm New York on
// Sunday to 5pm New York on Friday. Judging it in New York's own clock means
// daylight saving is handled for us, twice a year, without any arithmetic.
// Crypto never closes.
//
// The server needs this too: a broker's quote stamp keeps advancing through a
// shutdown because the broker's clock is just a clock, and a feed that trusts
// the stamp alone invents flat bars across the weekend close.

const CRYPTO = new Set(["BTCUSD", "ETHUSD"]);
// Broker symbols carry suffixes (BTCUSD.r), so a coin is also matched on its
// stem — a crypto instrument must never be gated by the FX week.
const CRYPTO_STEM = /^(BTC|ETH|SOL|XRP|DOGE|LTC|ADA|BCH|BNB|AVAX|LINK|DOT|TRX|XLM|MATIC|SHIB|PEPE)/i;

export const isCryptoSymbol = (symbol: string): boolean =>
  CRYPTO.has(symbol) || CRYPTO_STEM.test(String(symbol || ""));

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const NY_CLOSE_MIN = 17 * 60;

const wallClock = (date: Date, timeZone: string, opts: any) => {
  const p = new Intl.DateTimeFormat("en-US", { timeZone, hour12: false, ...opts }).formatToParts(date);
  const get = (t: string) => p.find((x: any) => x.type === t)?.value;
  return get;
};

const nyWeekdayAndMinutes = (date: Date) => {
  const get = wallClock(date, "America/New_York", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return {
    weekday: WEEKDAY[String(get("weekday"))] ?? 0,
    minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")),
  };
};

// New York's offset from UTC, in minutes (negative) — 240 in summer, 300 in winter.
const nyOffset = (date: Date): number => {
  const get = wallClock(date, "America/New_York", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const asUTC = Date.UTC(
    Number(get("year")), Number(get("month")) - 1, Number(get("day")),
    Number(get("hour")) % 24, Number(get("minute")), Number(get("second")),
  );
  return (asUTC - date.getTime()) / 60000;
};

// The next instant it is 5pm in New York on the given weekday (0 = Sunday).
function nextFivePmNewYork(from: Date, weekday: number): Date {
  const offset = nyOffset(from);
  const ny = new Date(from.getTime() + offset * 60000);
  const delta = (weekday - ny.getUTCDay() + 7) % 7;
  const target = Date.UTC(ny.getUTCFullYear(), ny.getUTCMonth(), ny.getUTCDate() + delta, 17, 0, 0);
  // Convert back to a real instant, then correct once in case a DST change
  // falls between now and the boundary.
  let instant = target - nyOffset(new Date(target - offset * 60000)) * 60000;
  if (instant <= from.getTime()) instant += 7 * 86400000;
  return new Date(instant);
}

// Whether the FX week is running, and when it next flips.
export function fxMarketStatus(now: Date = new Date()): { open: boolean; change: Date } {
  const { weekday, minutes } = nyWeekdayAndMinutes(now);
  const open =
    weekday === 6 ? false
      : weekday === 5 ? minutes < NY_CLOSE_MIN
        : weekday === 0 ? minutes >= NY_CLOSE_MIN
          : true;

  return { open, change: nextFivePmNewYork(now, open ? 5 : 0) };
}

// Whether this instrument's market is shut at an instant.
//
// The class is the authority when the caller knows it: every coin the broker
// lists (not only the handful named above) trades all week, so a crypto
// instrument must never be labelled Market closed because the FX week ended.
export function isMarketClosedAt(symbol: string, ms: number, klass?: string): boolean {
  if (String(klass || "").toLowerCase() === "crypto") return false;
  if (isCryptoSymbol(symbol)) return false;
  return !fxMarketStatus(new Date(ms)).open;
}