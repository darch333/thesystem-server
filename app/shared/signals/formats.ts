// Channel post formats.
//
// Most channels post signals in the normal wording the shared parser reads. A
// channel can instead be marked with a strict format. In such a channel ONLY a
// post that matches the format is taken, and everything else is left alone —
// however signal-like it looks.
//
// "bare_gold": the trader never names the instrument (it is always gold) and
// posts the setup as plain lines:
//
//     3758 - 3764          the entry zone (two prices; one price also works)
//     Sell                 the direction, alone on its line
//     SL - 3768            the stop
//     TP1 - 3756           at least TP1, up to TP5
//     TP2 - 3754 ...
//
// Anything without an entry, a direction, a stop AND a first target is not a
// trade, and so is not taken. The levels must also make sense for the side
// (a sell has its stop above and its targets below the entry), so a half-typed
// post never reaches the desk.

const PRICE = "[0-9]{3,6}(?:\\.[0-9]+)?";

export const CHANNEL_FORMATS = ["bare_gold", "limit_orders"] as const;

export function parseBareGold(raw: any) {
  const text = String(raw || "").replace(/\r/g, "");
  const errors: string[] = [];

  const zone = text.match(new RegExp(`^[ \\t]*(${PRICE})[ \\t]*(?:(?:-|–|—|to)[ \\t]*(${PRICE}))?[ \\t]*$`, "im"));
  const dirM = text.match(/^[ \t]*(buy|sell)[ \t]*$/im);
  const slM = text.match(new RegExp(`^[ \\t]*sl[ \\t]*[-:=–—][ \\t]*(${PRICE})[ \\t]*$`, "im"));
  const tp: Record<string, number> = {};
  const tpRe = new RegExp(`^[ \\t]*tp[ \\t]*([1-5])[ \\t]*[-:=–—][ \\t]*(${PRICE})[ \\t]*$`, "gim");
  let m: RegExpExecArray | null;
  while ((m = tpRe.exec(text))) if (tp[`tp${m[1]}`] === undefined) tp[`tp${m[1]}`] = Number(m[2]);

  if (!zone) errors.push("no entry price or zone line");
  if (!dirM) errors.push("no Buy / Sell line");
  if (!slM) errors.push("no SL line");
  if (tp.tp1 === undefined) errors.push("no TP1 line");

  let entryMin = 0, entryMax = 0, direction = "";
  if (!errors.length) {
    const a = Number(zone![1]), b = zone![2] !== undefined ? Number(zone![2]) : a;
    entryMin = Math.min(a, b); entryMax = Math.max(a, b);
    direction = dirM![1].toLowerCase();
    const sl = Number(slM![1]);
    const tps = Object.values(tp);
    if (direction === "sell") {
      if (!(sl > entryMax)) errors.push("stop is not above the entry");
      if (tps.some((t) => !(t < entryMin))) errors.push("a target is not below the entry");
    } else {
      if (!(sl < entryMin)) errors.push("stop is not below the entry");
      if (tps.some((t) => !(t > entryMax))) errors.push("a target is not above the entry");
    }
  }
  if (errors.length) return { ok: false, signal: null, errors, looks_like_signal: false };

  return {
    ok: true,
    errors: [],
    looks_like_signal: true,
    signal: {
      pair: "XAUUSD",
      direction,
      order_type: "Market",
      entry_min: entryMin,
      entry_max: entryMax,
      stop_loss: Number(slM![1]),
      tp1: tp.tp1 ?? null,
      tp2: tp.tp2 ?? null,
      tp3: tp.tp3 ?? null,
      tp4: tp.tp4 ?? null,
      tp5: tp.tp5 ?? null,
      status: "active",
    },
  };
}

// "limit_orders": a post that names the pair, the side and a LIMIT price on one
// line, then the stop and numbered targets:
//
//     XAUUSD SELL LIMITS 3822
//     Stoploss: 3827
//     Takeprofit 1: 3818
//     Takeprofit 2: 3813 ...
//
// Anything without a pair, a side, a limit price, a stop and TP1 is left alone.
// The entry is stored as a small zone starting at the limit price and reaching
// 0.5 in the trader's favour, so the engine can catch the price trading through
// it; the engine never fills worse than the limit price.
const ANY = "[0-9]+(?:\\.[0-9]+)?";
export function parseLimitOrders(raw: any) {
  const text = String(raw || "").replace(/\r/g, "");
  const errors: string[] = [];
  const head = text.match(new RegExp(`\\b([A-Z]{6}|GOLD)\\s+(BUY|SELL)\\s+LIMITS?\\s*[:@-]?\\s*(${ANY})`, "i"));
  const slM = text.match(new RegExp(`stop\\s*loss\\s*[:=\\-–—]?\\s*(${ANY})`, "i"));
  const tp: Record<string, number> = {};
  const tpRe = new RegExp(`take\\s*profit\\s*([1-5])\\s*[:=\\-–—]?\\s*(${ANY})`, "gi");
  let m: RegExpExecArray | null;
  while ((m = tpRe.exec(text))) if (tp[`tp${m[1]}`] === undefined) tp[`tp${m[1]}`] = Number(m[2]);
  if (!head) errors.push("no 'PAIR BUY/SELL LIMIT price' line");
  if (!slM) errors.push("no Stoploss line");
  if (tp.tp1 === undefined) errors.push("no Takeprofit 1 line");
  let price = 0, direction = "", pair = "";
  if (!errors.length) {
    pair = /^gold$/i.test(head![1]) ? "XAUUSD" : head![1].toUpperCase();
    direction = head![2].toLowerCase();
    price = Number(head![3]);
    const sl = Number(slM![1]);
    const tps = Object.values(tp);
    if (direction === "sell") {
      if (!(sl > price)) errors.push("stop is not above the limit price");
      if (tps.some((t) => !(t < price))) errors.push("a target is not below the limit price");
    } else {
      if (!(sl < price)) errors.push("stop is not below the limit price");
      if (tps.some((t) => !(t > price))) errors.push("a target is not above the limit price");
    }
  }
  if (errors.length) return { ok: false, signal: null, errors, looks_like_signal: false };
  const band = 0.5;
  return {
    ok: true,
    errors: [],
    looks_like_signal: true,
    signal: {
      pair,
      direction,
      order_type: "Limit",
      entry_min: direction === "sell" ? price : price - band,
      entry_max: direction === "sell" ? price + band : price,
      stop_loss: Number(slM![1]),
      tp1: tp.tp1 ?? null,
      tp2: tp.tp2 ?? null,
      tp3: tp.tp3 ?? null,
      tp4: tp.tp4 ?? null,
      tp5: tp.tp5 ?? null,
      status: "active",
    },
  };
}

export function parseByFormat(format: string, raw: any) {
  if (format === "bare_gold") return parseBareGold(raw);
  if (format === "limit_orders") return parseLimitOrders(raw);
  return null;
}
