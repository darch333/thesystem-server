// The data layer: same calls the Base44 SDK offers (filter/list/get/create/update/delete/upsert/bulk*/count),
// run on Postgres, with the entity's access rules applied on every call.
import { compileRule, type Actor } from "./rls.ts";
import { randomBytes } from "node:crypto";

export type Db = { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> };
export type EntityMeta = Record<string, { table: string; required: string[]; fields: Record<string, any> }>;

const newId = () => randomBytes(12).toString("hex");
const isNum = (v: any) => typeof v === "number" && Number.isFinite(v);
const col = (f: string) => {
  if (f === "id" || f === "created_by_id" || f === "created_by") return f;
  if (f === "created_date" || f === "updated_date") return `to_char(${f} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  return `(data->>'${f.replace(/'/g, "''")}')`;
};
const safeField = (f: string) => { if (!/^[A-Za-z0-9_.]+$/.test(f)) throw new Error(`bad field ${f}`); return f; };

function cmp(f: string, op: string, v: any, p: any[]): string {
  const sqlOp = { $gt: ">", $gte: ">=", $lt: "<", $lte: "<=" }[op]!;
  if (isNum(v)) { p.push(v); return `(CASE WHEN jsonb_typeof(data->'${f}')='number' THEN (data->>'${f}')::numeric ${sqlOp} $${p.length} END)`; }
  p.push(String(v)); return `(${col(f)} COLLATE "C" ${sqlOp} $${p.length})`;
}

export function compileQuery(q: any, p: any[]): string {
  if (!q || typeof q !== "object") return "TRUE";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined) continue;
    if (k === "$or") { parts.push("(" + (v as any[]).map((x) => compileQuery(x, p)).join(" OR ") + ")"); continue; }
    if (k === "$and") { parts.push("(" + (v as any[]).map((x) => compileQuery(x, p)).join(" AND ") + ")"); continue; }
    const f = safeField(k);
    const isMeta = ["id", "created_by_id", "created_by", "created_date", "updated_date"].includes(f);
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      for (const [op, a] of Object.entries(v as Record<string, any>)) {
        if (op === "$in" || op === "$nin") {
          const arr = (a as any[]).map(String);
          if (!arr.length) { parts.push(op === "$in" ? "FALSE" : "TRUE"); continue; }
          p.push(arr); parts.push(`(${col(f)} ${op === "$nin" ? "<> ALL" : "= ANY"}($${p.length}::text[]))`);
        } else if (op === "$ne") {
          if (a === null) parts.push(`(${isMeta ? col(f) : `data->'${f}'`} IS NOT NULL${isMeta ? "" : ` AND data->'${f}' <> 'null'::jsonb`})`);
          else { p.push(String(a)); parts.push(`(${col(f)} IS DISTINCT FROM $${p.length})`); }
        } else if (op === "$exists") {
          parts.push(a ? `(data ? '${f}')` : `(NOT (data ? '${f}'))`);
        } else if (op === "$regex") {
          p.push(String(a)); parts.push(`(${col(f)} ~ $${p.length})`);
        } else if (["$gt", "$gte", "$lt", "$lte"].includes(op)) parts.push(cmp(f, op, a, p));
        else throw new Error(`unsupported operator ${op}`);
      }
    } else if (v === null) {
      parts.push(isMeta ? `(${col(f)} IS NULL)` : `(data->'${f}' IS NULL OR data->'${f}' = 'null'::jsonb)`);
    } else if (typeof v === "boolean") {
      p.push(String(v)); parts.push(`(${col(f)} = $${p.length})`);
    } else if (Array.isArray(v)) {
      p.push(JSON.stringify(v)); parts.push(`(data->'${f}' = $${p.length}::jsonb)`);
    } else { p.push(String(v)); parts.push(`(${col(f)} = $${p.length})`); }
  }
  return parts.length ? parts.join(" AND ") : "TRUE";
}

const META = ["id", "created_date", "updated_date", "created_by", "created_by_id", "is_sample"];
const toRow = (r: any) => {
  const o: any = { ...(r.data || {}), id: r.id, created_date: new Date(r.created_date).toISOString(), updated_date: new Date(r.updated_date).toISOString(), created_by: r.created_by, created_by_id: r.created_by_id, is_sample: r.is_sample };
  return o;
};
const project = (row: any, fields?: string[]) => {
  if (!fields?.length) return row;
  const o: any = { id: row.id };
  for (const f of fields) if (f in row) o[f] = row[f];
  return o;
};
const stripMeta = (d: any) => { const o = { ...d }; for (const k of META) delete o[k]; return o; };

const locks = new Map<string, Promise<any>>();
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.catch(() => null).then(fn);
  locks.set(key, next);
  try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
}

export class Entity {
  constructor(private db: Db, private name: string, private meta: EntityMeta, private rls: Record<string, any>, private actor: Actor, private hooks?: { onChange?: (e: string, type: string, row: any, old?: any) => void }) {}
  private get t() { const m = this.meta[this.name]; if (!m) throw new Error(`unknown entity ${this.name}`); return m.table; }
  private rule(op: string, p: any[]) { return compileRule(this.rls?.[op], this.actor, p); }

  async filter(query: any = {}, opts: any = {}): Promise<any> {
    if (typeof opts === "string") opts = { sort: opts };
    const p: any[] = [];
    const where = compileQuery(query, p);
    const r = compileRule(this.rls?.read, this.actor, p);
    const sort = typeof opts.sort === "string" ? opts.sort : "-created_date";
    const desc = sort.startsWith("-"); const sf = safeField(desc ? sort.slice(1) : sort);
    const num = this.meta[this.name]?.fields?.[sf]?.type === "number" || this.meta[this.name]?.fields?.[sf]?.type === "integer";
    const order = ["created_date", "updated_date", "id"].includes(sf) ? sf : num ? `(data->>'${sf}')::numeric` : `${col(sf)} COLLATE "C"`;
    // Base44's built-in User list is not capped at 50 for backend (service-role) callers: the IB portal, Admin Control and others read the whole member list with no limit.
    const limit = Math.min(Math.max(Number(opts.limit) || (this.name === "User" ? 5000 : 50), 1), 5000);
    const start = opts.cursor ? Number(opts.cursor) : Number(opts.skip ?? opts.offset ?? 0) || 0;
    const sql = `SELECT * FROM ${this.t} WHERE ${where} AND ${r.sql} ORDER BY ${order} ${desc ? "DESC" : "ASC"} NULLS LAST, id LIMIT ${limit + 1} OFFSET ${start}`;
    const { rows } = await this.db.query(sql, r.params);
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map((x) => project(toRow(x), opts.fields));
    // Base44 hands back a page object when the caller is paging with a cursor, a plain array otherwise.
    if ("cursor" in opts) return { items, next_cursor: more ? String(start + limit) : undefined, has_more: more };
    return items;
  }
  async list(a: any = {}, b?: any) { // list(sort, limit) or list({..})
    if (typeof a === "string") return this.filter({}, { sort: a, limit: b });
    const { sort, limit, cursor, skip, offset, fields, ...q } = a || {};
    const o: any = { sort, limit, skip, offset, fields }; if ("cursor" in (a || {})) o.cursor = cursor;
    return this.filter(q, o);
  }
  async get(id: string) {
    const p: any[] = [id]; const r = compileRule(this.rls?.read, this.actor, p);
    const { rows } = await this.db.query(`SELECT * FROM ${this.t} WHERE id=$1 AND ${r.sql}`, r.params);
    return rows[0] ? toRow(rows[0]) : null;
  }
  async count(query: any = {}) {
    const p: any[] = []; const where = compileQuery(query, p); const r = compileRule(this.rls?.read, this.actor, p);
    const { rows } = await this.db.query(`SELECT count(*)::int n FROM ${this.t} WHERE ${where} AND ${r.sql}`, r.params);
    return rows[0].n;
  }
  private canWrite(op: "create" | "update" | "delete", row?: any) {
    // create: rule is checked against the incoming row; update/delete are enforced in SQL below
    if (this.actor?.service) return true;
    return true;
  }
  async create(data: any) {
    const id = data?.id || newId(); const body = stripMeta(data || {});
    const by = this.actor?.service ? (data?.created_by_id ?? null) : this.actor?.id ?? null;
    // check create rule against the would-be row inside the database (so created_by_id rules work)
    const p: any[] = [id, by, JSON.stringify(body), (this.actor as any)?.email ?? null];
    const r = compileRule(this.rls?.create, this.actor, p);
    const { rows } = await this.db.query(
      `INSERT INTO ${this.t}(id,created_by_id,created_by,data) SELECT $1,$2,$4,$3::jsonb WHERE EXISTS (SELECT 1 FROM (SELECT $1::text AS id, $2::text AS created_by_id, $3::jsonb AS data) AS data_row WHERE ${r.sql.replace(/\bcreated_by_id\b/g, "data_row.created_by_id").replace(/\(data->>/g, "(data_row.data->>")}) RETURNING *`,
      r.params);
    if (!rows[0]) throw Object.assign(new Error("Permission denied"), { status: 403 });
    const row = toRow(rows[0]); this.hooks?.onChange?.(this.name, "create", row); return row;
  }
  async update(id: string, patch: any) {
    const p: any[] = [id, JSON.stringify(stripMeta(patch || {}))]; const r = compileRule(this.rls?.update, this.actor, p);
    const { rows } = await this.db.query(`WITH old AS (SELECT data FROM ${this.t} WHERE id=$1) UPDATE ${this.t} SET data = data || $2::jsonb, updated_date = now() WHERE id=$1 AND ${r.sql} RETURNING *, (SELECT data FROM old) AS old_data`, r.params);
    if (!rows[0]) throw Object.assign(new Error("Not found or permission denied"), { status: 404 });
    const row = toRow(rows[0]); this.hooks?.onChange?.(this.name, "update", row, rows[0].old_data); return row;
  }
  async delete(id: string) {
    const p: any[] = [id]; const r = compileRule(this.rls?.delete, this.actor, p);
    const { rows } = await this.db.query(`DELETE FROM ${this.t} WHERE id=$1 AND ${r.sql} RETURNING *`, r.params);
    if (rows[0]) this.hooks?.onChange?.(this.name, "delete", toRow(rows[0]));
    return { success: !!rows[0] };
  }
  async upsert(query: any, data: any) {
    const found = await this.filter(query, { limit: 1 });
    if (found[0]) return this.update(found[0].id, data);
    return this.create({ ...query, ...data });
  }

  // ---- Mongo-style bulk operations used by the app's functions ----
  async updateMany(query: any, upd: any) {
    const p0: any[] = []; const where = compileQuery(query, p0); const r = this.rule("update", p0); const params = r.params;
    let expr = "data";
    const hasOps = Object.keys(upd || {}).some((k) => k.startsWith("$"));
    const setDoc = hasOps ? upd.$set : upd;
    if (setDoc && Object.keys(setDoc).length) { params.push(JSON.stringify(stripMeta(setDoc))); expr = `(${expr} || $${params.length}::jsonb)`; }
    for (const [f, n] of Object.entries(upd?.$inc || {})) { safeField(f); params.push(Number(n)); expr = `jsonb_set(${expr}, '{${f}}', to_jsonb(COALESCE((data->>'${f}')::numeric,0) + $${params.length}::numeric))`; }
    for (const f of Object.keys(upd?.$unset || {})) { safeField(f); expr = `(${expr} - '${f}')`; }
    const { rows } = await this.db.query(`UPDATE ${this.t} SET data = ${expr}, updated_date = now() WHERE ${where} AND ${r.sql} RETURNING *`, params);
    for (const row of rows) this.hooks?.onChange?.(this.name, "update", toRow(row));
    return { success: true, updated: rows.length, has_more: false };
  }
  async deleteMany(query: any) {
    const p: any[] = []; const where = compileQuery(query, p); const r = this.rule("delete", p);
    const { rows } = await this.db.query(`DELETE FROM ${this.t} WHERE ${where} AND ${r.sql} RETURNING *`, r.params);
    for (const row of rows) this.hooks?.onChange?.(this.name, "delete", toRow(row));
    return { success: true, deleted: rows.length };
  }
  async upsertRecords(records: any[], key: string | string[]) {
    const keys = Array.isArray(key) ? key : [key]; let created = 0, updated = 0; const out: any[] = [];
    const last = new Map<string, any>();
    for (const rec of records || []) { for (const k of keys) if (rec?.[k] === undefined) throw Object.assign(new Error(`record is missing key field ${k}`), { status: 400 }); last.set(JSON.stringify(keys.map((k) => rec[k])), rec); }
    for (const [lockKey, rec] of last) {
      const q: any = {}; for (const k of keys) q[k] = rec[k];
      await withLock(`${this.name}:${lockKey}`, async () => {
        const found = await this.filter(q, { limit: 1 });
        if (found[0]) { out.push(await this.update(found[0].id, rec)); updated++; } else { out.push(await this.create(rec)); created++; }
      });
    }
    return { created, updated, records: out };
  }
  async aggregate(spec: any) {
    const p: any[] = []; const where = compileQuery(spec?.query || {}, p); const r = compileRule(this.rls?.read, this.actor, p);
    const list = (v: any) => (v == null ? [] : Array.isArray(v) ? v : [v]).map((x: string) => safeField(x));
    const groups = list(spec?.groupBy); const sel: string[] = []; const by: string[] = [];
    if (spec?.dateBucket) throw Object.assign(new Error("dateBucket is not supported yet"), { status: 400 });
    for (const g of groups) { sel.push(`${col(g)} AS "${g}"`); by.push(col(g)); }
    if (spec?.count !== false) sel.push(`count(*)::int AS count`);
    for (const [fn, fields] of [["sum", spec?.sum], ["avg", spec?.avg], ["min", spec?.min], ["max", spec?.max]] as const)
      for (const f of list(fields)) sel.push(`${fn}((data->>'${f}')::numeric)::float8 AS "${fn}_${f}"`);
    if (spec?.countDistinct) sel.push(`count(DISTINCT ${col(safeField(spec.countDistinct))})::int AS count_distinct`);
    const sql = `SELECT ${sel.join(", ")} FROM ${this.t} WHERE ${where} AND ${r.sql}${by.length ? ` GROUP BY ${by.join(", ")}` : ""} LIMIT 1000`;
    const { rows } = await this.db.query(sql, r.params);
    return { rows, truncated: rows.length >= 1000 };
  }
  async bulkCreate(arr: any[]) { const out = []; for (const d of arr || []) out.push(await this.create(d)); return out; }
  async bulkUpdate(arr: any[]) { const out = []; for (const d of arr || []) { const { id, ...rest } = d; out.push(await this.update(id, rest)); } return out; }
}

export function entities(db: Db, meta: EntityMeta, rls: Record<string, any>, actor: Actor, hooks?: any) {
  return new Proxy({}, { get: (_t, name: string) => new Entity(db, name, meta, rls[name], actor, hooks) }) as any;
}
