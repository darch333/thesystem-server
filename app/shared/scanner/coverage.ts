// WHICH INSTRUMENTS THE SCANNER COVERS, AND HOW MUCH OF THEM PER RUN.
//
// The scanner used to cover a fixed three-name list (XAUUSD, NAS100, BTCUSD) and
// analyse all three on every pass. That failed twice over:
//
//   • coverage never grew — a new broker listing, or any index, pair or metal
//     outside those three names, was never scanned at all;
//   • three instruments at once already exceeded the function CPU budget
//     (HTTP 429 cpu-exceeded), so the whole pass could be lost.
//
// This is the fix, in one place, used by both the analysis pass and the setup
// scanner:
//
//   • the list is the desk's own core board PLUS every instrument the
//     availability verdicts offer (ChartAvailability.chart_ok), so a new broker
//     listing is picked up by itself and nothing is dropped by a fixed list;
//   • it is ordered busiest class first — index, metal, forex, crypto, energy,
//     then stocks — so the instruments that matter are serviced soonest;
//   • a run takes only a BATCH of it, and the cursor is kept in RuntimeCache, so
//     per-run work never scales with the size of the list and the whole list is
//     still walked in turn.
//
// No threshold, filter or trading rule lives here: only which instruments a run
// looks at, and how many.

import { DEFAULT_SYMBOLS } from "../market/symbols.ts";
import { SCANNER_SYMBOLS } from "./config.ts";

const CURSOR_KEY = "scanner_rotation";
// How many instruments one run analyses. The three-instrument pass was already
// over the CPU limit, so a batch is deliberately smaller than the old fixed list.
export const BATCH_SIZE = 2;
// The class order the rotation services first.
const CLASS_ORDER = ["index", "metal", "forex", "crypto", "energy", "equity", "etf", "other"];
const READ_LIMIT = 500;

type Offerd = { key: string; klass: string };

const up = (s: any) => String(s || "").trim().toUpperCase();

// The instruments this app offers, from the availability verdicts. One page is
// the whole current set; a bigger set pages on the next run.
async function offered(base44: any): Promise<Offerd[]> {
  const res: any = await base44.asServiceRole.entities.ChartAvailability
    .filter({ chart_ok: true }, { limit: READ_LIMIT, fields: ["key", "klass"] })
    .catch(() => null);
  const rows: any[] = res?.items ?? res ?? [];
  return rows
    .map((r) => ({ key: up(r?.key), klass: up(r?.klass) || "other" }))
    .filter((r) => r.key);
}

// The full coverage list, ordered. The desk's core board always comes first —
// the busiest instruments must never wait behind a long tail — then everything
// the availability verdicts offer, busiest class first.
export async function coverageList(base44: any): Promise<{ symbols: string[]; core: string[]; offered: number }> {
  const core = Array.from(new Set([...DEFAULT_SYMBOLS, ...SCANNER_SYMBOLS.map((s) => s.symbol)].map(up))).filter(Boolean);
  const seen = new Set(core);
  const rows = await offered(base44);
  const rank = (k: string) => {
    const i = CLASS_ORDER.indexOf(String(k || "").toLowerCase());
    return i === -1 ? CLASS_ORDER.length : i;
  };
  const extra = rows
    .filter((r) => !seen.has(r.key))
    .sort((a, b) => rank(a.klass) - rank(b.klass) || a.key.localeCompare(b.key))
    .map((r) => {
      seen.add(r.key);
      return r.key;
    });
  return { symbols: [...core, ...extra], core, offered: rows.length };
}

async function readCursor(base44: any): Promise<number> {
  try {
    const res: any = await base44.asServiceRole.entities.RuntimeCache.filter(
      { key: CURSOR_KEY },
      { limit: 1, fields: ["payload"] },
    );
    const row = (res?.items ?? res ?? [])[0];
    if (!row?.payload) return 0;
    return Math.max(0, Number(JSON.parse(String(row.payload))?.offset) || 0);
  } catch {
    return 0;
  }
}

async function writeCursor(base44: any, offset: number, cycle: number) {
  await base44.asServiceRole.entities.RuntimeCache.upsert(
    [{ key: CURSOR_KEY, payload: JSON.stringify({ offset, cycle, at: new Date().toISOString() }), saved_at: new Date().toISOString() }],
    { key: "key" },
  ).catch(() => null);
}

// The instruments THIS run analyses, and where the rotation now stands.
export async function nextCoverageBatch(
  base44: any,
  limit = BATCH_SIZE,
): Promise<{ symbols: string[]; total: number; offset: number; cycle: number }> {
  const size = Math.max(1, Math.min(Number(limit) || BATCH_SIZE, 12));
  const { symbols } = await coverageList(base44);
  if (!symbols.length) return { symbols: [], total: 0, offset: 0, cycle: 0 };
  const offset = (await readCursor(base44)) % symbols.length;
  const batch: string[] = [];
  for (let i = 0; i < size; i += 1) batch.push(symbols[(offset + i) % symbols.length]);
  const next = (offset + size) % symbols.length;
  const cycle = Math.ceil(symbols.length / size);
  await writeCursor(base44, next, cycle);
  return { symbols: batch, total: symbols.length, offset, cycle };
}