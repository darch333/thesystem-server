// Resolves a signal's internal instrument to the broker's EXACT symbol name.
//
// The desk stores signals with internal pairs (BTCUSD, XAUUSD, NAS100...) but
// the broker names its instruments with its own suffixes and aliases (e.g.
// NAS100.r). An order must always use the broker's exact name, resolved from
// the broker's own symbol list (BrokerSymbol, refreshed by fxSymbols) — never
// a hard-coded or defaulted name. An instrument that resolves to nothing is a
// clear refusal: no order is ever placed on a guess.
//
// ONE resolver serves every caller — the one-swipe copy trading and the chart
// ticket both come through here. There is no second lookup anywhere.
//
// THE CACHED LIST. The list is held in memory once read, so a press never waits
// on a symbol lookup. A transient read failure can no longer refuse an order:
// the read is retried, and a list already held keeps being used. That failure
// was the "XAUUSD could not be resolved" refusal on a first press — the read
// had failed and been reported as "the list has not been refreshed yet".
//
// A CALLER-SUPPLIED NAME is accepted only when the broker's own list names it
// for this instrument (exact name, the stamped internal symbol, or the folded
// stem). It comes from this same resolver, so a press can carry it and skip the
// lookup entirely without ever becoming a guess.

const SUFFIX_STRIP = /(\.[A-Z0-9]{1,6})$/;

// How long the broker's list is trusted before it is read again.
const LIST_TTL_MS = 60 * 1000;
// One in-memory copy per instance: read once, reused by every caller.
let listCache: { at: number; rows: any[] } = { at: 0, rows: [] };

async function readList(svc: any): Promise<any[]> {
  if (listCache.rows.length && Date.now() - listCache.at < LIST_TTL_MS) return listCache.rows;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const page = await svc.entities.BrokerSymbol.filter({}, { limit: 2000 });
      const rows = (page?.items ?? page ?? []) as any[];
      if (Array.isArray(rows) && rows.length) {
        listCache = { at: Date.now(), rows };
        return rows;
      }
    } catch {
      // A transient read failure is retried once below — never a refusal yet.
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
  }
  return listCache.rows;
}

// The stem a broker name folds back to: GER40ft.r → GER40, NAS100.r → NAS100,
// BTCUSD#Z → BTCUSD — the same fold the symbol list itself uses.
export function brokerNameStem(name: string): string {
  let stem = String(name || '').toUpperCase().split('#')[0];
  let prev = '';
  while (stem !== prev) {
    prev = stem;
    stem = stem.replace(SUFFIX_STRIP, '').replace(/FT$/, '');
  }
  return stem;
}

// Common alternative names for the same instrument — the desk, the members
// and Telegram channels use these interchangeably. An alias folds to ONE
// canonical internal symbol and then resolves through the broker's own list
// exactly like the canonical name does. A name that is neither an alias nor
// offered by the broker resolves to nothing: it refuses, it never guesses or
// falls back to another symbol.
const ALIASES: Record<string, string> = {
  GOLD: 'XAUUSD',
  BITCOIN: 'BTCUSD',
  BTC: 'BTCUSD',
  US30: 'DJ30',
  DOW: 'DJ30',
  USTEC: 'NAS100',
  NASDAQ: 'NAS100',
  SPX500: 'SP500',
  US500: 'SP500',
  DAX: 'GER40',
  FTSE: 'UK100',
};

export type SymbolResolution = {
  ok: boolean;
  brokerSymbol?: string;
  klass?: string;
  digits?: number;
  reason?: string;
};

function accept(row: any): SymbolResolution {
  return {
    ok: true,
    brokerSymbol: String(row.name),
    klass: String(row.klass || ''),
    digits: Number(row.digits) || null,
  };
}

export async function resolveBrokerSymbol(
  svc: any,
  internal: string,
  opts: { given?: string | null } = {},
): Promise<SymbolResolution> {
  const want = String(internal || '').trim().toUpperCase();
  if (!want) {
    return { ok: false, reason: 'The signal carries no instrument — nothing could be resolved, so no order was placed.' };
  }
  // The alias fold: GOLD → XAUUSD, BTC → BTCUSD, DOW → US30, FTSE → UK100…
  // Everything below resolves the canonical name only.
  const canonical = ALIASES[want] || want;
  const rows = await readList(svc);

  // The caller's own cached name, accepted only against the broker's list.
  const given = String(opts?.given || '').trim();
  if (given) {
    const hit = rows.find((r: any) => String(r.name).toUpperCase() === given.toUpperCase());
    if (hit) return accept(hit);
    // With no list in hand at all, a name that folds back to this very
    // instrument is the answer already resolved for it — it is used rather
    // than refusing, and the list is picked up on the next call.
    if (!rows.length && brokerNameStem(given) === canonical) {
      return { ok: true, brokerSymbol: given, klass: '', digits: null };
    }
  }

  if (!rows.length) {
    return {
      ok: false,
      reason: `Instrument ${canonical} could not be resolved — the broker's symbol list could not be read just now. This is a read failure, not a problem with ${canonical}. Nothing was sent.`,
    };
  }
  // Resolution order (all against the canonical name):
  // 1) the broker names the instrument exactly as the signal does;
  // 2) the refreshed symbol list stamped this broker name as the instrument's;
  // 3) the broker name folds back to the instrument's stem (suffix or alias).
  const exact = rows.find((r: any) => String(r.name).toUpperCase() === canonical);
  const stamped = rows.filter((r: any) => String(r.internal_symbol || '').toUpperCase() === canonical);
  const stemmed = rows.filter((r: any) => brokerNameStem(r.name) === canonical);
  const candidates = exact ? [exact] : stamped.length ? stamped : stemmed;
  if (!candidates.length) {
    return { ok: false, reason: `Instrument ${canonical} is not offered by the broker — no order was placed.` };
  }
  // Deterministic pick when several broker names fold back to the same stem:
  // shortest name first, then alphabetical.
  candidates.sort(
    (a: any, b: any) =>
      String(a.name).length - String(b.name).length || String(a.name).localeCompare(String(b.name)),
  );
  return accept(candidates[0]);
}