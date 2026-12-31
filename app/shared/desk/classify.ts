// ── Interactive desk: what a trader's channel message means ─────────────────
//
// Reads ONE message and says which of the desk's one-tap actions it is asking
// for. It only reads words; it never acts. A message can ask for several things
// at once ("HIT TP1 + 53 PIPS. Take partials. If hold set BE").
//
// kinds:
//   tp_hit     a target was reached            (info, no button)
//   sl_hit     the stop was hit                (info, no button)
//   partials   take partial profits            (button: Take partials)
//   move_be    move the stop to break even     (button: Break even)
//   move_sl    move the stop to a price        (button: Move stop to <price>)
//   close_all  close the trade now             (button: Close trade)
//   wait       a note about waiting for entry  (info)
//   chatter    anything else — shown, no button
//
// Wording in the real channels is loose and shouty, so every rule is a plain,
// forgiving pattern. A message that matches nothing is "chatter" and is still
// shown in the feed; it just has no button.

export type DeskKind = 'close_if' | 'add_entry' | 'be_hit' | 'tp_hit' | 'sl_hit' | 'partials' | 'move_be' | 'move_sl' | 'close_all' | 'wait' | 'chatter';

export type DeskRead = {
  kinds: DeskKind[];
  tps: number[];            // which targets were hit: [1], [2,3]
  price: number | null;     // for move_sl
  pips: number | null;      // quoted pips, if any
  conditional: boolean;     // "if hold set BE": a suggestion, not an order
};

const num = (s: string) => Number(String(s).replace(',', '.'));

export function classifyDeskMessage(raw: any): DeskRead {
  const text = String(raw ?? '');
  const low = text.toLowerCase().replace(/[’']/g, "'");
  const kinds = new Set<DeskKind>();
  const tps: number[] = [];
  let price: number | null = null;
  let pips: number | null = null;

  // targets: "TP1 hit", "HIT TP1", "TP 1 SMASHED", "TP 2&3 SECURED"
  const tpWord = /(smash|hit|secured|reached|done|booked|collected)/;
  const m1 = low.match(/tp\s*(\d)(?:\s*(?:&|and|,)\s*(?:tp\s*)?(\d))?(?:\s*(?:&|and|,)\s*(?:tp\s*)?(\d))?\s*(?:was\s*|is\s*)?(smash\w*|hit|secured|reached|done|booked|collected)/);
  const m2 = low.match(/(?:hit|smashed|reached)\s*tp\s*(\d)/);
  if (m1) { for (const g of [m1[1], m1[2], m1[3]]) if (g) tps.push(Number(g)); kinds.add('tp_hit'); }
  else if (m2) { tps.push(Number(m2[1])); kinds.add('tp_hit'); }
  if (/full\s*tp\s*(smash|hit)/.test(low)) kinds.add('tp_hit');
  // an incoming / upcoming target is not a hit
  if (/incoming|almost|close to|about to/.test(low) && !/smashed again|hit again/.test(low) && kinds.has('tp_hit') && /incoming/.test(low)) kinds.delete('tp_hit');

  if (/\bbe\s*hit\b|\bhit\s*be\b|stopped\s*(?:at|out at)\s*(?:be\b|break\s*-?\s*even)/.test(low)) kinds.add('be_hit');
  if (/\bsl\s*hit\b|\bhit\s*sl\b|stopped\s*out|stop\s*loss\s*hit/.test(low)) kinds.add('sl_hit');

  // stop moves
  const mp = low.match(/(?:move|set|put|trail)\s*(?:the\s*)?(?:sl|stop(?:\s*loss)?)\s*(?:to|at)\s*(\d{3,6}(?:[.,]\d+)?)/);
  if (mp) { price = num(mp[1]); kinds.add('move_sl'); }
  const be = /(?:move|set|put|take)\s*(?:the\s*)?(?:sl|stop(?:\s*loss)?)?\s*(?:to\s*)?(?:be\b|break\s*-?\s*even|entry)|set\s*be\b|\bbe\b\s*now|risk[\s-]*free|\bsl\s*(?:is\s*)?(?:at|to|on)\s*(?:be\b|break\s*-?\s*even)/.test(low);
  if (be && !mp) kinds.add('move_be');

  if (/partial|close some (?:entries|trades|positions)|take some (?:profit|off)|secure.{0,20}profit/.test(low)) kinds.add('partials');
  // "if price goes past 3570 close": a standing instruction with a level, not an order to close right now
  const ci = low.match(/(?:if|when)\s+(?:the\s+)?price\s+(?:goes|moves|breaks|closes|passes|is|gets)?\s*(?:past|above|below|through|over|under)\s*(\d{3,6}(?:[.,]\d+)?)[^.\n]{0,20}\bclose\b/) || low.match(/\bclose\b[^.\n]{0,12}(?:if|when)\s+(?:the\s+)?price\s+(?:goes|moves|breaks|closes|passes|is|gets)?\s*(?:past|above|below|through|over|under)\s*(\d{3,6}(?:[.,]\d+)?)/);
  if (ci) { price = num(ci[1]); kinds.add('close_if'); }
  else if (/close (?:all|everything|the trade|it all|now|out)|trade closed|exit (?:now|the trade)|^\s*close\W*$|^\s*close\s+(?:it|them|trade|trades|position|positions)\W*$/.test(low)) kinds.add('close_all');
  if (/(?:take|add|enter|open|look for)\s+(?:some\s+)?(?:more|another|extra|additional)\s+(?:entr(?:y|ies)|trades?|positions?)|more entries|add(?:ing)?\s+(?:more\s+)?entries/.test(low)) kinds.add('add_entry');
  if (/wait for (?:price|entry|the entry|recovery)|wait for price to reach/.test(low)) kinds.add('wait');

  const pm = low.match(/([+-]?\d+(?:[.,]\d+)?)\s*pips/);
  if (pm) pips = num(pm[1]);

  const conditional = /\bif\s+(?:you\s+)?(?:are\s+|re\s+)?(?:hold|holding|still)/.test(low);

  // risk-free language in the past or about oneself is a note, not an order
  // ("I'll move to risk free from now on" still gets the button: harmless, one tap)
  if (kinds.size === 0) kinds.add('chatter');
  return { kinds: [...kinds], tps, price, pips, conditional };
}
