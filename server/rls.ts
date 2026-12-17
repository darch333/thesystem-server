// Compiles Base44-style row rules into a SQL WHERE fragment.
// Semantics: {} = anyone (even signed out); user_condition = checks about the signed-in user;
// role "__backend_only__" = nobody except service-role calls (backend functions); service role skips all rules.
export type Actor = { service?: boolean; id?: string; role?: string } | null;
export type Rule = Record<string, any> | null | undefined;
export type Compiled = { sql: string; params: any[] };

const FALSE = "FALSE", TRUE = "TRUE";

function fieldExpr(path: string): string {
  if (path === "id") return "id";
  if (path === "created_by_id") return "created_by_id";
  if (path.startsWith("data.")) return `(data->>'${path.slice(5).replace(/'/g, "''")}')`;
  throw new Error(`rls: unknown field ${path}`);
}

function compileNode(node: any, actor: Actor, params: any[]): string {
  if (node == null) return TRUE;
  const keys = Object.keys(node);
  if (keys.length === 0) return TRUE;
  const parts = keys.map((k) => {
    const v = node[k];
    if (k === "$or") return "(" + (v as any[]).map((x) => compileNode(x, actor, params)).join(" OR ") + ")";
    if (k === "$and") return "(" + (v as any[]).map((x) => compileNode(x, actor, params)).join(" AND ") + ")";
    if (k === "user_condition") {
      // evaluated against the signed-in user, so it collapses to TRUE or FALSE
      if (!actor) return FALSE;
      return Object.entries(v as Record<string, any>).every(([f, want]) => {
        if (want === "__backend_only__") return false;
        const have = (actor as any)[f];
        return have === want;
      }) ? TRUE : FALSE;
    }
    // field condition
    const col = fieldExpr(k);
    if (v && typeof v === "object") {
      if ("$ne" in v) { params.push(String(v.$ne)); return `(${col} IS DISTINCT FROM $${params.length})`; }
      // Private rows: the field is empty (everyone may see the row) or names the signed-in user.
      if ("$empty_or_user" in v) { if (!actor?.id) return `(COALESCE(${col},'') = '')`; params.push(actor.id); return `(COALESCE(${col},'') = '' OR ${col} = $${params.length})`; }
      // Partner rows: the list field is empty (everyone may see the row) or lists the signed-in user.
      if ("$empty_or_listed_user" in v) {
        const jf = `data->'${k.slice(5).replace(/'/g, "''")}'`;
        if (!actor?.id) return `(COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(${jf})='array' THEN ${jf} ELSE '[]'::jsonb END),0) = 0)`;
        params.push(actor.id);
        return `(COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(${jf})='array' THEN ${jf} ELSE '[]'::jsonb END),0) = 0 OR ${jf} ? $${params.length})`;
      }
      throw new Error(`rls: unsupported operator in ${JSON.stringify(v)}`);
    }
    if (v === "{{user.id}}") {
      if (!actor?.id) return FALSE;
      params.push(actor.id); return `${col} = $${params.length}`;
    }
    params.push(String(v)); return `${col} = $${params.length}`;
  });
  return parts.length === 1 ? parts[0] : "(" + parts.join(" AND ") + ")";
}

/** op rule -> SQL WHERE. Service role (backend functions) bypasses every rule, as in Base44. */
export function compileRule(rule: Rule, actor: Actor, startParams: any[] = []): Compiled {
  if (actor?.service) return { sql: TRUE, params: startParams };
  const params = [...startParams];
  const sql = compileNode(rule ?? {}, actor, params);
  return { sql, params };
}

/** The same rules, checked in memory against one record (used to decide who may receive a live update). */
export function matchRule(rule: Rule, actor: Actor, row: Record<string, any>): boolean {
  if (actor?.service) return true;
  const node = (n: any): boolean => {
    if (n == null) return true;
    const keys = Object.keys(n); if (!keys.length) return true;
    return keys.every((k) => {
      const v = n[k];
      if (k === "$or") return (v as any[]).some(node);
      if (k === "$and") return (v as any[]).every(node);
      if (k === "user_condition") return !!actor && Object.entries(v as Record<string, any>).every(([f, want]) => want !== "__backend_only__" && (actor as any)[f] === want);
      const have = k === "id" || k === "created_by_id" ? row[k] : row[k.replace(/^data\./, "")];
      if (v && typeof v === "object") { if ("$ne" in v) return String(have ?? "") !== String(v.$ne); if ("$empty_or_user" in v) return !have || (!!actor?.id && String(have) === actor.id); if ("$empty_or_listed_user" in v) return !Array.isArray(have) || have.length === 0 || (!!actor?.id && have.map(String).includes(actor.id)); throw new Error("rls: unsupported operator"); }
      if (v === "{{user.id}}") return !!actor?.id && String(have) === actor.id;
      return String(have) === String(v);
    });
  };
  return node(rule ?? {});
}
