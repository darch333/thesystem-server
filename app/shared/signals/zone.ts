// ── The entry zone: ONE rule, every reader ───────────────────────────────────
//
// A signal's entry zone is the RANGE between its two stored numbers, whichever
// order they were written in: entry_min may hold the higher number (a sell
// written 4010 to 4005) and that changes nothing. The zone is
// [min(a, b), max(a, b)], and a price is inside only when
// lower <= price <= higher — inclusive at BOTH bounds, the same for buys and
// sells, the same for every instrument. No symbol is special-cased.
//
// The price compared is the one a market order would actually fill at: the ASK
// for a buy and the BID for a sell — never the mid.
//
// A single-price entry (both numbers equal) is the same rule with a small
// tolerance of 2 pips each side — the tolerance the tracker has always used
// when deciding a price reached an entry.
//
// A missing, zero or non-numeric bound is a broken zone: every reader shows the
// error state and refuses, and nothing ever guesses a bound.

export const SINGLE_PRICE_TOLERANCE_PIPS = 2;

export function pipSize(pair: string): number {
  const p = String(pair || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (p === "XAUUSD" || p === "XAGUSD") return 0.1;
  if (p === "BTCUSD" || p === "ETHUSD") return 1;
  if (/JPY$/.test(p)) return 0.01;
  if (/^[A-Z]{6}$/.test(p)) return 0.0001;
  return 1;
}

function toNum(v: any): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function readZone(entryMin: any, entryMax: any, pair: string) {
  const a = toNum(entryMin);
  const b = toNum(entryMax);
  if (a === null || b === null || a <= 0 || b <= 0) {
    return {
      ok: false,
      error: `This signal's entry zone is missing or invalid (${entryMin ?? "—"} – ${entryMax ?? "—"}) — the swipe is refused until the zone is corrected.`,
      lo: null as number | null,
      hi: null as number | null,
      single: false,
      tolerance: 0,
    };
  }
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const single = lo === hi;
  return {
    ok: true,
    error: null as string | null,
    lo,
    hi,
    single,
    tolerance: single ? pipSize(pair) * SINGLE_PRICE_TOLERANCE_PIPS : 0,
  };
}

export function fillSide(direction: any): "ask" | "bid" {
  return String(direction || "").toLowerCase() === "sell" ? "bid" : "ask";
}

export function priceFor(direction: any, quote: any) {
  const side = fillSide(direction);
  const n = toNum(quote?.[side]);
  return { side, price: n !== null && n > 0 ? n : null };
}

// The complete verdict every reader uses: the ordered bounds, which side's
// price was judged, that price, and whether it sits inside the zone.
// ok=false with lo=null  → the stored zone itself is broken (refuse, show error)
// ok=false with lo set   → the price for the fill side is unavailable (refuse)
export function checkZone(rec: any, quote: any, pair?: string) {
  const instrument = pair ?? rec?.pair;
  const zone = readZone(rec?.entry_min, rec?.entry_max, instrument);
  if (!zone.ok) {
    return { ...zone, side: fillSide(rec?.direction), price: null as number | null, in: null as boolean | null };
  }
  const { side, price } = priceFor(rec?.direction, quote);
  if (price === null) {
    return {
      ...zone,
      ok: false,
      error: `No live ${side} price for ${instrument} right now — the entry cannot be judged, so the swipe is refused.`,
      side,
      price: null as number | null,
      in: null as boolean | null,
    };
  }
  const inZone = price >= zone.lo - zone.tolerance && price <= zone.hi + zone.tolerance;
  return { ...zone, side, price, in: inZone };
}

// ── Can a member enter right now? ONE rule, every reader ─────────────────────
//
// Entry is allowed for anything that is NOT in profit. The zone is where the
// signal wants to be entered, not a fence:
//
//   BUY  — entry open while the ask is at or below the TOP of the zone (inside
//          it or below it). Above the top the trade is in profit: closed.
//   SELL — entry open while the bid is at or above the BOTTOM of the zone
//          (inside it or above it). Below the bottom is profit: closed.
//
// Both edges are inclusive and carry the single-price tolerance, so anything
// the zone rule calls "in the zone" is always open. One safety limit on top:
// a price already at or through the signal's stop loss is closed, because the
// trade would be invalid.
//
// The twin of this function lives in src/lib/entryZone.js and is kept identical
// line for line: the swipe gate, the marker writer and every card read the same
// verdict, so the screen and the server can never disagree.
export const ENTRY_CLOSED = {
  profit: "Entry closed: price has moved into profit beyond the zone",
  stop: "Entry closed: price has reached the stop loss",
};

// state: 'in' | 'below' | 'above' | 'closed_profit' | 'closed_stop'
//        | 'unavailable' | 'broken'
export function entryVerdict(rec: any, quote: any, pair?: string) {
  const instrument = pair ?? rec?.pair;
  const base = checkZone(rec, quote, instrument);
  const isBuy = String(rec?.direction || "").toLowerCase() !== "sell";
  if (!base.ok || base.price == null) {
    return {
      ...base,
      open: false,
      state: base.lo == null ? "broken" : "unavailable",
      edge: null as number | null,
      beyondPips: null as number | null,
    };
  }
  // The top of the zone for a buy, the bottom for a sell — inclusive, with the
  // single-price tolerance included. This is the edge the profit test uses.
  const edge = isBuy ? (base.hi as number) + base.tolerance : (base.lo as number) - base.tolerance;
  // How far OUTSIDE the zone, on the not-in-profit side, the entry would sit:
  // measured from the zone's own edge on that side (the bottom for a buy, the
  // top for a sell). Zero when price is inside the zone.
  const outer = isBuy ? (base.lo as number) - base.tolerance : (base.hi as number) + base.tolerance;
  const outBy = isBuy ? outer - base.price : base.price - outer;
  const beyondPips = outBy > 0 ? Math.round((outBy / pipSize(instrument)) * 10) / 10 : 0;
  // The safety limit first: at or through the stop, the trade is invalid.
  const stop = toNum(rec?.stop_loss);
  if (stop !== null && stop > 0 && (isBuy ? base.price <= stop : base.price >= stop)) {
    return { ...base, open: false, state: "closed_stop" as const, edge, beyondPips, message: ENTRY_CLOSED.stop };
  }
  // Anything not in profit may be entered.
  if (isBuy ? base.price > edge : base.price < edge) {
    return { ...base, open: false, state: "closed_profit" as const, edge, beyondPips, message: ENTRY_CLOSED.profit };
  }
  return {
    ...base,
    open: true,
    state: base.in ? ("in" as const) : isBuy ? ("below" as const) : ("above" as const),
    edge,
    beyondPips,
    message: null,
  };
}