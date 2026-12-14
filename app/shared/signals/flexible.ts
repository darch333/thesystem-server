// The catch-all reader: a post in ANY layout is taken as a signal as long as it carries an entry, a stop loss and at
// least one take profit whose levels make sense for the side. Used only after the exact readers have all said no.
//
// It never guesses a trade out of thin air:
//   • a stop loss and a take profit must be LABELLED (sl / stop loss / stoploss, tp / target / take profit);
//   • the entry is whatever price is left standing near the stop (a zone when there are two, otherwise one price);
//   • the side is read from buy/sell/long/short, or worked out from the levels when it is not written;
//   • the instrument is read from the post; with none named, only a topic marked as gold supplies XAUUSD;
//   • a stop on the wrong side of the entry, or a target on the wrong side, rejects the post.
const PRICE = "[0-9]+(?:\\.[0-9]+)?";

const ALIASES: [RegExp, string][] = [
  [/\b(?:gold|xauusd|xau)\b/i, "XAUUSD"],
  [/\b(?:silver|xagusd|xag)\b/i, "XAGUSD"],
  [/\b(?:btcusd|btc|bitcoin)\b/i, "BTCUSD"],
  [/\b(?:ethusd|eth|ethereum)\b/i, "ETHUSD"],
  [/\b(?:nas100|nasdaq|us100|ustec|ndx)\b/i, "NAS100"],
  [/\b(?:us30|dow|dj30|dji)\b/i, "US30"],
  [/\b(?:ger40|dax|de40)\b/i, "GER40"],
  [/\b(?:sp500|us500|spx)\b/i, "US500"],
  [/\b(?:oil|wti|crude|brent|usoil)\b/i, "OIL"],
];
const CUR = "eur|gbp|aud|nzd|usd|cad|chf|jpy";

function pairOf(text: string): string | null {
  for (const [re, sym] of ALIASES) if (re.test(text)) return sym;
  const fx = text.match(new RegExp(`\\b((?:${CUR})[\\s/]?(?:${CUR}))\\b`, "i"));
  return fx ? fx[1].replace(/[\s/]/g, "").toUpperCase() : null;
}

function foldNumbers(t: string) {
  let out = t;
  for (;;) { const n = out.replace(/(?<![A-Za-z0-9.])(\d{1,3})[ ,](\d{3})(?![0-9]|\.[0-9])/g, "$1$2"); if (n === out) return out; out = n; }
}

export function parseFlexible(raw: any, opts: { defaultPair?: string | null } = {}) {
  const fail = (errors: string[]) => ({ ok: false, signal: null as any, errors, looks_like_signal: false });
  // Strip emoji, markdown and decoration that sit between a label and its number.
  let text = foldNumbers(String(raw || "").replace(/\r/g, "").replace(/[*_`~|]/g, " ").replace(/[\u{1F000}-\u{1FFFF}☀-➿️]/gu, " "));
  const errors: string[] = [];

  // Stop loss: a labelled price, a few separator characters allowed ("SL @ 3768", "Stop loss: 3768", "SL 3768").
  const slM = text.match(new RegExp(`(?:stop[\\s-]*loss|stoploss|\\bsl\\b|\\bstop\\b)[^0-9\\n]{0,12}(${PRICE})`, "i"));
  const sl = slM ? Number(slM[1]) : NaN;
  if (!slM) errors.push("no stop loss (SL) found");

  // Take profits: numbered (tp1 / target 2 / take profit 3) or a single unnumbered label followed by one or more prices.
  const tps: number[] = [];
  const numbered = new RegExp(`(?:take[\\s-]*profits?|\\bt\\.?p\\.?|targets?)\\s*#?\\s*([1-9])(?![0-9.])[^0-9\\n]{0,12}(${PRICE})`, "gi");
  const seen: Record<number, number> = {};
  let m: RegExpExecArray | null;
  while ((m = numbered.exec(text))) { const i = Number(m[1]); if (i <= 5 && seen[i] === undefined) seen[i] = Number(m[2]); }
  for (let i = 1; i <= 5; i++) if (seen[i] !== undefined) tps.push(seen[i]);
  let tpSpans: string[] = [];
  if (!tps.length) {
    const list = text.match(new RegExp(`(?:take[\\s-]*profits?|\\btps?\\b|targets?)[^0-9\\n]{0,12}(${PRICE}(?:\\s*(?:[,/&-]|and)\\s*${PRICE})*)`, "i"));
    if (list) { tpSpans = [list[1]]; for (const x of list[1].match(new RegExp(PRICE, "g")) || []) if (tps.length < 5) tps.push(Number(x)); }
  }
  if (!tps.length) errors.push("no take profit (TP) found");
  if (errors.length) return fail(errors);

  // Everything labelled is removed; the prices left standing, close to the stop, are the entry.
  let rest = text
    .replace(new RegExp(`(?:stop[\\s-]*loss|stoploss|\\bsl\\b|\\bstop\\b)[^0-9\\n]{0,12}${PRICE}`, "gi"), " ")
    .replace(numbered, " ");
  for (const s of tpSpans) rest = rest.replace(s, " ");
  rest = rest.replace(/(?:take[\s-]*profits?|\btps?\b|targets?)/gi, " ")
    .replace(/\b(?:lots?|risk|leverage|pips?|rr|r:r)\b[^\n]{0,12}/gi, " ")
    .replace(/\d+(?:\.\d+)?\s*%/g, " ");
  const near = (rest.match(new RegExp(PRICE, "g")) || []).map(Number).filter((n) => n > 0 && Math.abs(n - sl) / sl < 0.06);
  if (!near.length) return fail(["no entry price found near the stop loss"]);

  // First one or two of those prices: a zone when two sit side by side, otherwise a single price.
  const a = near[0], b = near.length > 1 && Math.abs(near[1] - a) / a < 0.01 ? near[1] : a;
  const entryMin = Math.min(a, b), entryMax = Math.max(a, b);

  // Side: written, or worked out from where the stop and targets sit.
  const dirM = text.match(/\b(buy|long|sell|short)\b/i);
  let direction = dirM ? (/^(buy|long)$/i.test(dirM[1]) ? "buy" : "sell") : "";
  if (!direction) {
    if (sl < entryMin && tps.every((t) => t > entryMax)) direction = "buy";
    else if (sl > entryMax && tps.every((t) => t < entryMin)) direction = "sell";
    else return fail(["could not tell buy from sell"]);
  }
  if (direction === "buy") {
    if (!(sl < entryMin)) return fail(["stop is not below the entry"]);
    if (tps.some((t) => !(t > entryMax))) return fail(["a target is not above the entry"]);
  } else {
    if (!(sl > entryMax)) return fail(["stop is not above the entry"]);
    if (tps.some((t) => !(t < entryMin))) return fail(["a target is not below the entry"]);
  }

  const pair = pairOf(text) || opts.defaultPair || null;
  if (!pair) return fail(["no instrument named (and this channel has no default)"]);

  let orderType = "Market";
  if (/\blimits?\b/i.test(text)) orderType = "Limit";
  else if (/\b(buy|sell)[\s-]*stops?\b/i.test(text)) orderType = "Stop";

  return {
    ok: true, errors: [] as string[], looks_like_signal: true,
    signal: {
      pair, direction, order_type: orderType, entry_min: entryMin, entry_max: entryMax, stop_loss: sl,
      tp1: tps[0] ?? null, tp2: tps[1] ?? null, tp3: tps[2] ?? null, tp4: tps[3] ?? null, tp5: tps[4] ?? null,
      status: "active",
    },
  };
}
