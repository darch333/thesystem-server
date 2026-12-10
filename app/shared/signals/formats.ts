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

export const CHANNEL_FORMATS = ["bare_gold"] as const;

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

export function parseByFormat(format: string, raw: any) {
  if (format === "bare_gold") return parseBareGold(raw);
  return null;
}
