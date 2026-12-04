// The one guarded writer every candle-store write goes through.
//
// The storage layer silently rejects a record whose `bars` payload runs past
// the field's hard size ceiling — the bars simply never land, and a caller
// that treats the upsert as done leaves the series thinner than it believes.
// Every write path routes its chunk records through this helper, which:
//   1. splits any oversized record into anchored 200-bar sub-chunks before
//      submission, so the payload always fits, and
//   2. decomposes a refused batch into single-record writes so one bad
//      payload cannot cost the whole batch its bars — and logs every
//      genuinely rejected write loudly, with no silent retry.
import { keyOf } from "./feed.ts";
import { MAX_FIELD_CHARS, packBars, unpackBars } from "./store.ts";

const SUB_CHUNK_BARS = 200;
const BATCH = 25;

export interface SeriesWriteResult {
  written: string[]; // keys confirmed on the store
  failed: string[]; // keys the store rejected — logged loudly above
}

// A record whose packed bars exceed the store's field ceiling is split into
// anchored sub-chunks (each keyed by its own first bar's open time, the same
// convention every reader walks). An unparseable payload is passed through so
// the write itself answers for it.
export function splitOversizedRecord(record: any): any[] {
  const barsLen = typeof record?.bars === "string" ? record.bars.length : 0;
  if (!barsLen || barsLen <= MAX_FIELD_CHARS) return [record];
  let bars;
  try {
    bars = unpackBars(record.bars);
  } catch {
    return [record];
  }
  if (!bars.length) return [record];
  const out: any[] = [];
  for (let i = 0; i < bars.length; i += SUB_CHUNK_BARS) {
    const slice = bars.slice(i, i + SUB_CHUNK_BARS);
    out.push({
      ...record,
      key: keyOf(record.symbol, record.timeframe, slice[0].t),
      bars: packBars(slice),
      bar_count: slice.length,
      first_time: new Date(slice[0].t).toISOString(),
      last_time: new Date(slice[slice.length - 1].t).toISOString(),
      last_bar_ms: slice[slice.length - 1].t,
    });
  }
  console.warn(`[store-write] split oversized record ${record.key} (${record.bar_count} bars, ${barsLen} chars) into ${out.length} sub-chunks`);
  return out;
}

export async function writeSeriesChunks(client: any, records: any[]): Promise<SeriesWriteResult> {
  const svc = client?.asServiceRole || client;
  const result: SeriesWriteResult = { written: [], failed: [] };
  const all: any[] = [];
  for (const r of records || []) all.push(...splitOversizedRecord(r));
  if (!all.length) return result;

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    try {
      await svc.entities.MarketCandle.upsert(batch, { key: "key" });
      result.written.push(...batch.map((r: any) => r.key));
    } catch {
      // The batch was refused as a whole — re-submit one record at a time so
      // a single bad payload cannot cost the whole batch its bars.
      for (const rec of batch) {
        try {
          await svc.entities.MarketCandle.upsert([rec], { key: "key" });
          result.written.push(rec.key);
        } catch (e: any) {
          console.error(`[store-write] REJECTED ${rec.key} (${rec.symbol}:${rec.timeframe}, ${rec.bar_count} bars, ${String(rec.bars || "").length} chars): ${String(e?.message || e).slice(0, 300)}`);
          result.failed.push(rec.key);
        }
      }
    }
  }
  return result;
}