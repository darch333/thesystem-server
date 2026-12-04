// Loads one Base44 CSV export into its table here. Safe to run twice: rows already present are skipped.
// Usage:  tsx tools/import-csv.mts <EntityName> <file.csv> [--replace]
// Reads DATABASE_URL from the environment. Never touches Base44.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse";

type Q = { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> };
const META_COLS = new Set(["id", "created_date", "updated_date", "created_by", "created_by_id", "is_sample"]);

// Flags Base44 adds to every member record that the entity file doesn't declare: keep them true/false, not the text "false".
const PLATFORM_BOOLS = new Set(["is_service", "is_verified", "force_password_reset", "disabled"]);

function coerce(type: string | undefined, raw: string): { skip: boolean; value?: any } {
  if (raw === "") return { skip: true };                                  // Base44 writes missing values as empty cells
  if (type === "number" || type === "integer") { const n = Number(raw); return Number.isFinite(n) ? { skip: false, value: n } : { skip: false, value: raw }; }
  if (type === "boolean") return { skip: false, value: raw === "true" || raw === "TRUE" || raw === "1" };
  if (type === "array" || type === "object") { try { return { skip: false, value: JSON.parse(raw) }; } catch { return { skip: false, value: raw }; } }
  return { skip: false, value: raw };                                     // strings stay exactly as exported, including JSON kept in text fields
}

export async function importCsv(db: Q, meta: Record<string, any>, entity: string, file: string, opts: { replace?: boolean; batch?: number; onProgress?: (n: number) => void } = {}) {
  const m = meta[entity]; if (!m) throw new Error(`unknown entity ${entity}`);
  if (opts.replace) await db.query(`TRUNCATE ${m.table}`);
  const parser = fs.createReadStream(file).pipe(parse({ columns: true, relax_quotes: true, bom: true, skip_empty_lines: true, relax_column_count: true }));
  let batch: any[] = [], read = 0, inserted = 0; const size = opts.batch || 400;
  const flush = async () => {
    if (!batch.length) return;
    const r = await db.query(
      `INSERT INTO ${m.table}(id, created_date, updated_date, created_by, created_by_id, is_sample, data)
       SELECT x.id, COALESCE(x.created_date, now()), COALESCE(x.updated_date, x.created_date, now()), x.created_by, x.created_by_id, COALESCE(x.is_sample, false), COALESCE(x.data, '{}'::jsonb)
       FROM jsonb_to_recordset($1::jsonb) AS x(id text, created_date timestamptz, updated_date timestamptz, created_by text, created_by_id text, is_sample boolean, data jsonb)
       ON CONFLICT (id) DO NOTHING RETURNING 1`, [JSON.stringify(batch)]);
    inserted += r.rows.length; batch = [];
  };
  for await (const row of parser as AsyncIterable<Record<string, string>>) {
    read++;
    if (!row.id) throw new Error(`row ${read}: no id column. Is this an export of ${entity}?`);
    const data: Record<string, any> = {};
    for (const [k, raw] of Object.entries(row)) { if (META_COLS.has(k)) continue; const c = coerce(m.fields?.[k]?.type ?? (PLATFORM_BOOLS.has(k) ? "boolean" : undefined), raw); if (!c.skip) data[k] = c.value; }
    const ts = (v?: string) => (v ? (/(Z|[+-]\d\d:?\d\d)$/.test(v) ? v : `${v}Z`) : null); // exports omit the zone; they are UTC
    batch.push({ id: row.id, created_date: ts(row.created_date), updated_date: ts(row.updated_date), created_by: row.created_by || null, created_by_id: row.created_by_id || null, is_sample: row.is_sample === "true", data });
    if (batch.length >= size) { await flush(); opts.onProgress?.(read); }
  }
  await flush();
  const total = (await db.query(`SELECT count(*)::int n FROM ${m.table}`)).rows[0].n;
  return { read, inserted, skippedExisting: read - inserted, tableTotal: total };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [entity, file, ...flags] = process.argv.slice(2);
  if (!entity || !file) { console.error("usage: tsx tools/import-csv.mts <EntityName> <file.csv> [--replace]"); process.exit(2); }
  const pg = (await import("pg")).default; const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const meta = JSON.parse(fs.readFileSync(new URL("../db/entities.json", import.meta.url), "utf8"));
  const r = await importCsv({ query: (s, p) => pool.query(s, p) as any }, meta, entity, file, { replace: flags.includes("--replace"), onProgress: (n) => process.stdout.write(`\r${entity}: ${n} rows read`) });
  console.log(`\n${entity}: read ${r.read}, added ${r.inserted}, already there ${r.skippedExisting}, table now holds ${r.tableTotal}`);
  await pool.end();
}
