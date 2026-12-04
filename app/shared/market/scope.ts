// THE CHART SCOPE — the CANDIDATES a member may open a chart on.
//
// This list is only what we WANT to offer. What is actually offered is decided
// at the broker: an instrument is shown only once the broker lists it AND
// returns candles for at least one timeframe (see availability.ts, which writes
// the stored per-symbol flag the pickers read). A candidate that fails either
// test is hidden everywhere without being deleted.
//
// An instrument's identity here is the desk's own name (XAUUSD, US30, GER40),
// or the broker's name where the broker lists more than one version of the same
// instrument (UK100 and UK100 FT are two instruments, each with its own candles
// and its own live price).
//
// src/lib/chartScope.js is the client's copy of this table. The two must list
// the same canonical symbols and the same broker names.

export const SCOPE_TFS = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"];

export interface ScopeEntry {
  symbol: string;
  klass: string;
  digits: number;
  stems: string[];
  // Exact broker names for an instrument the broker lists under its own
  // spelling. Matched before any stem, so a variant is never folded into the
  // base instrument.
  broker?: string[];
}

const fx = (symbol: string): ScopeEntry => ({
  symbol,
  klass: "forex",
  digits: symbol.endsWith("JPY") ? 3 : 5,
  stems: [symbol],
});

const metal = (symbol: string, digits: number, ...stems: string[]): ScopeEntry => ({
  symbol,
  klass: "metal",
  digits,
  stems: [symbol, ...stems],
});

const index = (symbol: string, ...stems: string[]): ScopeEntry => ({
  symbol,
  klass: "index",
  digits: 1,
  stems: [symbol, ...stems],
});

const energy = (symbol: string, ...stems: string[]): ScopeEntry => ({
  symbol,
  klass: "energy",
  digits: 2,
  stems: [symbol, ...stems],
});

const crypto = (symbol: string, digits: number): ScopeEntry => ({
  symbol,
  klass: "crypto",
  digits,
  stems: [symbol],
});

export const SCOPE: ScopeEntry[] = [
  // ── The 28 major, minor and cross forex pairs ─────────────────────────────
  fx("EURUSD"), fx("GBPUSD"), fx("USDJPY"), fx("USDCHF"), fx("USDCAD"),
  fx("AUDUSD"), fx("NZDUSD"),
  fx("EURGBP"), fx("EURJPY"), fx("EURCHF"), fx("EURCAD"), fx("EURAUD"), fx("EURNZD"),
  fx("GBPJPY"), fx("GBPCHF"), fx("GBPCAD"), fx("GBPAUD"), fx("GBPNZD"),
  fx("CHFJPY"), fx("CADJPY"), fx("CADCHF"),
  fx("AUDJPY"), fx("AUDCHF"), fx("AUDCAD"), fx("AUDNZD"),
  fx("NZDJPY"), fx("NZDCHF"), fx("NZDCAD"),

  // ── Metals ────────────────────────────────────────────────────────────────
  metal("XAUUSD", 2, "GOLD"),
  metal("XAGUSD", 3, "SILVER"),
  metal("XPTUSD", 2, "PLATINUM"),
  metal("XPDUSD", 2, "PALLADIUM"),

  // ── Indices: the cash index, and each futures version the broker lists as
  //    its own instrument. Each one is tested on its own and offered only if
  //    the broker really has candles for it. ────────────────────────────────
  index("US30", "DJ30", "DJI30", "DOW"),
  index("NAS100", "US100", "NDX", "USTEC"),
  index("SPX500", "SP500", "US500"),
  index("GER40", "DAX40", "DE40", "GER30", "DAX"),
  { symbol: "UK100", klass: "index", digits: 1, stems: ["FTSE100", "FTSE", "UKX"], broker: ["UK100.r"] },
  { symbol: "UK100 FT", klass: "index", digits: 1, stems: [], broker: ["UK100ft.r"] },
  { symbol: "JP225", klass: "index", digits: 1, stems: ["JPN225", "N225", "JPN255"], broker: ["JPN225ft.r"] },
  { symbol: "NIKKEI 225", klass: "index", digits: 1, stems: ["NIKKEI225", "NIKKEI"], broker: ["Nikkei225.r"] },

  // ── Energy. The broker's own WTI spelling is CL-OIL; if it has no bars the
  //    candidate is hidden like any other. ──────────────────────────────────
  energy("USOIL", "WTI", "XTIUSD", "CRUDE", "USCRUDE", "CL-OIL"),
  energy("UKOIL", "BRENT", "XBRUSD", "UKBRENT", "BRENTOIL"),
  energy("COPPER", "COPPER-C"),

  // ── Crypto ────────────────────────────────────────────────────────────────
  crypto("BTCUSD", 1),
  crypto("ETHUSD", 2),
];

const BY_SYMBOL = new Map<string, ScopeEntry>();
const BY_STEM = new Map<string, string>();
const BY_BROKER = new Map<string, string>();
SCOPE.forEach((e) => {
  BY_SYMBOL.set(e.symbol, e);
  e.stems.forEach((s) => {
    if (!BY_STEM.has(s)) BY_STEM.set(s, e.symbol);
  });
  (e.broker || []).forEach((b) => BY_BROKER.set(String(b).toUpperCase(), e.symbol));
});

// The broker's own spelling reduced to the stem the broker lists the instrument
// under: suffix (.r, .sc, #…) and the futures "ft" marker stripped.
export function baseStem(name: string): string {
  let stem = String(name || "").toUpperCase().trim().split("#")[0].split(".")[0];
  let prev = "";
  while (stem !== prev) {
    prev = stem;
    stem = stem.replace(/(\.[A-Z0-9]{1,6})$/, "").replace(/FT$/, "");
  }
  return stem;
}

// A broker name — or an internal name — resolved to its instrument, or null when
// it is outside the chart scope. An exact broker name wins over any stem, so a
// futures version is never folded into the cash instrument.
export function canonicalSymbol(name: string): string | null {
  const n = String(name || "").toUpperCase().trim();
  if (!n) return null;
  if (BY_SYMBOL.has(n)) return n;
  const exact = BY_BROKER.get(n);
  if (exact) return exact;
  const stem = baseStem(n);
  if (BY_SYMBOL.has(stem)) return stem;
  return BY_STEM.get(stem) || null;
}

export const inScope = (symbol: string): boolean => canonicalSymbol(symbol) != null;

export const scopeSymbols = (): string[] => SCOPE.map((e) => e.symbol);

export const scopeEntry = (symbol: string): ScopeEntry | null => {
  const canonical = canonicalSymbol(symbol);
  return canonical ? BY_SYMBOL.get(canonical) || null : null;
};