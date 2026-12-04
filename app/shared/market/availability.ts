// WHAT THE BROKER REALLY OFFERS.
//
// An instrument is offered to members only when BOTH are true:
//   (a) the broker's own symbol list carries it, and
//   (b) the broker returns candles for it on at least one timeframe.
//
// This module used to test a fixed candidate list in code. The candidate list
// was only ever what we WANTED to offer, and it quietly capped the app at ~50
// instruments out of the 1,269 the account actually lists. The offered set is
// now the broker's own list itself: every row is tested, nothing in code
// decides who may be charted.
//
// It reads broker bars through a session that is ALREADY live (the caller
// passes the id in — nothing here opens, closes, resets or rebinds a session),
// and it never places an order or touches a signal.
import { canonicalSymbol, scopeEntry } from "./scope.ts";
import { backfillSeries } from "../fxrelayer/bars.ts";
import { trueSecToBrokerSec } from "../fxrelayer/clock.ts";

export const ALL_TFS = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"];
// Discovery asks the fewest questions that prove candles exist: the frame that
// answers most often first, then a slow frame, then a daily one. A symbol that
// answers none of them has no candles, and costs three calls to find out.
const DISCOVERY_TFS = ["M5", "H1", "D1"];

export const TF_SECONDS: Record<string, number> = {
  M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400,
};

// A stored bar only counts as evidence for the timeframe while it is CURRENT —
// twenty bars of that frame, and never less than an hour. A series the refresh
// keeps live is always inside this, so no probe is wasted on it.
const EVIDENCE_BARS = 20;

const RECENT_DAYS: Record<string, number> = {
  M1: 3, M5: 5, M15: 10, M30: 20, H1: 30, H4: 60, D1: 120,
};

// Three ways to ask, in order. A timeframe that answers none of them has no
// candles: the window is widened, then narrowed to a few hours, then moved to
// the other end of the paging — so an empty answer is never one bad window.
const PROBES = [
  { days: 5, back_days: 0, pages: 2 },
  { days: 0, hours: 6, back_days: 0, pages: 1 },
  { days: 2, back_days: 25, pages: 1 },
];

// The class order the lists are grouped in, cheapest-to-test first: every coin
// is validated before the thousand stocks are, so crypto is offered earliest.
export const CLASS_ORDER = ["crypto", "forex", "metal", "index", "energy", "equity", "other"];

const CURRENCY_CODES = new Set([
  "EUR", "GBP", "USD", "JPY", "AUD", "NZD", "CAD", "CHF", "SEK", "NOK", "DKK",
  "PLN", "HUF", "CZK", "TRY", "ZAR", "MXN", "SGD", "HKD", "CNH", "ILS", "THB",
  "INR", "BRL", "RUB", "IDR", "KRW", "PHP", "MYR", "TWD", "RON", "BGN", "ISK",
]);

export interface BrokerTarget {
  internal: string;
  broker: string;
  klass: string;
  digits: number;
  // The broker's own description of the instrument, when the stored list has one.
  label?: string;
}

export interface Verdict {
  key: string;
  broker: string;
  klass: string;
  label: string;
  digits: number;
  ok: boolean;
  timeframes: string[];
  reason: string;
  calls: number;
}

// The instrument's identity and group. A currency pair is judged by what it is
// made of — the broker labels a long tail of single stocks as "forex" (HPEUSD,
// QQQUSD), and those must not land in the Forex group or in the FX week.
export function classifyTarget(t: BrokerTarget): { key: string; klass: string; label: string } {
  const broker = String(t.broker || "").trim();
  const canonical = canonicalSymbol(broker);
  const desk = canonical ? scopeEntry(canonical) : null;
  const key = canonical || broker.toUpperCase();

  const raw = String(t.klass || "").toLowerCase();
  let klass = "other";
  const pair = /^([A-Z]{3})([A-Z]{3})$/.exec(String(key).toUpperCase());
  if (raw === "crypto" || raw === "cryptocurrency") klass = "crypto";
  else if (raw === "metal" || raw === "metals") klass = "metal";
  else if (raw === "index" || raw === "indices") klass = "index";
  else if (raw === "energy") klass = "energy";
  else if (raw === "equity" || raw === "stock" || raw === "etf") klass = "equity";
  else if (pair && CURRENCY_CODES.has(pair[1]) && CURRENCY_CODES.has(pair[2])) klass = "forex";
  else if (raw === "forex") klass = "equity";

  // The desk's own name wins where the desk knows the instrument (UK100 FT is
  // its own instrument, never folded into UK100). Otherwise the broker's
  // description is the clean name, and the broker's symbol is the fallback.
  const label = desk ? canonical : String(t.label || "").trim() || key;
  return { key, klass: desk?.klass || klass, label };
}

async function probe(sessionId: string, broker: string, tf: string, nowSec: number): Promise<number> {
  const step = TF_SECONDS[tf] || 300;
  const span = Math.max(6, Math.round((RECENT_DAYS[tf] || 5) * 24 * 3600 / step));
  for (const p of PROBES) {
    const toSec = Math.floor(nowSec - (p.back_days || 0) * 86400);
    const fromSec = p.days
      ? toSec - p.days * 86400
      : Math.min(toSec - (p.hours || 6) * 3600, toSec - step * span);
    try {
      const res: any = await backfillSeries(sessionId, broker, {
        timeframe: tf,
        from: trueSecToBrokerSec(Math.max(0, fromSec)),
        to: trueSecToBrokerSec(toSec),
        true_from: Math.max(0, fromSec),
        true_to: toSec,
        max_pages: p.pages,
      });
      if (res?.bars?.length) return res.bars.length;
    } catch (e: any) {
      const msg = String(e?.message || e);
      // A session that is closing or gone ends the check — never retried into.
      if (/session|unauthor|forbidden|expired|401|403|closing|disconnect/i.test(msg)) throw e;
    }
  }
  return 0;
}

// One instrument, tested. `mode` is 'discover' (prove candles exist at all,
// one to three calls) or 'timeframes' (fill in every frame, reusing fresh
// stored bars as evidence so a warm series costs nothing).
export async function testTarget(
  sessionId: string,
  target: BrokerTarget,
  mode: "discover" | "timeframes",
  storedLast: (tf: string) => number,
  nowMs = Date.now(),
): Promise<Verdict> {
  const nowSec = Math.floor(nowMs / 1000);
  const { key, klass, label } = classifyTarget(target);
  const broker = String(target.broker || "");
  if (!broker) {
    return { key, broker, klass, label, digits: target.digits, ok: false, timeframes: [], calls: 0, reason: "no broker name" };
  }
  const timeframes: string[] = [];
  let calls = 0;
  const asked = mode === "discover" ? DISCOVERY_TFS : ALL_TFS;
  for (const tf of asked) {
    const stepMs = (TF_SECONDS[tf] || 300) * 1000;
    const last = storedLast(tf);
    const fresh = last > 0 && nowMs - last <= Math.max(stepMs * EVIDENCE_BARS, 3600000);
    if (fresh) { timeframes.push(tf); continue; }
    calls += 1;
    const bars = await probe(sessionId, broker, tf, nowSec);
    if (bars > 0) timeframes.push(tf);
    // Discovery stops at the first frame that answers: candles exist, and the
    // rest are filled in later for offered instruments only.
    if (mode === "discover" && timeframes.length) break;
  }
  const ok = timeframes.length > 0;
  return {
    key,
    broker,
    klass,
    label,
    digits: target.digits,
    ok,
    timeframes: timeframes.sort((a, b) => ALL_TFS.indexOf(a) - ALL_TFS.indexOf(b)),
    calls,
    reason: ok
      ? `listed, candles on ${timeframes.join(" ")}`
      : "listed, but the broker returned no candles on any timeframe",
  };
}