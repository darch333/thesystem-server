// Merges members who ended up with two records for the same email: an older one that holds their data (moved over from Base44,
// no sign-in) and a newer empty one made when they pressed Create account (it holds the sign-in).
// The OLDER record is kept. The sign-in and everything that pointed at the newer record is moved onto it, then the newer one is removed.
// Dry run by default; nothing changes unless you add --apply.
//   cd /opt/thesystem && sudo thesystem-run tools/merge-duplicate-members.mts            (shows the plan)
//   cd /opt/thesystem && sudo thesystem-run tools/merge-duplicate-members.mts --apply
type Q = (sql: string, params?: any[]) => Promise<{ rows: any[] }>;
// Data the server rebuilds by itself (or one-per-person settings): if the kept record already has its own copy, the dropped record's copy is deleted.
const KEEP_THEIRS_IF_BOTH = new Set(["e_lounge_cache", "e_ib_capital_state", "e_ib_history_state", "e_pnl_cache", "e_fx_history_cache", "e_ib_position", "e_ib_capital_movement", "e_achievement_award", "e_notification_setting"]);
// A person's broker connection: if both records hold the SAME broker login, the one synced most recently is kept and the other deleted.
// Different logins are two real accounts and both stay.
const EMPTY = (v: any) => v == null || v === "" || (Array.isArray(v) && !v.length);

const dropT0 = (o: Record<string, number>) => Object.keys(o).filter((t) => KEEP_THEIRS_IF_BOTH.has(t));
export async function run(q: Q, apply: boolean, log: (s: string) => void = console.log) {
  const users = (await q(`select id, created_date, data from e_user`)).rows;
  const creds = (await q(`select user_id, email from auth_credentials`)).rows;
  const hasCred = new Set(creds.map((c: any) => c.user_id));
  const by = new Map<string, any[]>();
  for (const u of users) { const k = String(u.data?.email || "").trim().toLowerCase(); if (k) by.set(k, [...(by.get(k) || []), u]); }
  const tables = (await q(`select table_name from information_schema.tables where table_schema='public' and table_name like 'e\\_%' escape '\\'`)).rows.map((r: any) => r.table_name).filter((t: string) => t !== "e_user");
  let planned = 0, skipped = 0, done = 0;
  for (const [email, list] of by) {
    if (list.length < 2) continue;
    list.sort((a, b) => +new Date(a.created_date) - +new Date(b.created_date));
    const keep = list[0], gone = list.slice(1);
    const withCred = list.filter((u) => hasCred.has(u.id));
    if (gone.length !== 1 || withCred.length > 1 || (withCred.length === 1 && withCred[0].id === keep.id && false)) { log(`SKIP ${email}: needs a human (${list.length} records, ${withCred.length} with sign-in)`); skipped++; continue; }
    const dupe = gone[0]; planned++;
    const refs: Record<string, number> = {};
    for (const t of tables) { const r = await q(`select count(*)::int as n from ${t} where data::text like $1`, [`%${dupe.id}%`]); if (r.rows[0].n) refs[t] = r.rows[0].n; }
    // Rows the kept record ALREADY has in the same tables: moving the dropped record's rows on top could leave two rows for one person.
    const overlap: Record<string, number> = {};
    for (const t of Object.keys(refs)) { const r = await q(`select count(*)::int as n from ${t} where data::text like $1 and data::text not like $2`, [`%${keep.id}%`, `%${dupe.id}%`]); if (r.rows[0].n) overlap[t] = r.rows[0].n; }
    const rowsBoth: Record<string, number> = {};
    for (const t of dropT0(overlap)) { const r = await q(`select count(*)::int as n from ${t} where data::text like $1 and data::text like $2`, [`%${keep.id}%`, `%${dupe.id}%`]); rowsBoth[t] = r.rows[0].n; }
    const copy = Object.keys(dupe.data || {}).filter((k) => !["email", "role", "id"].includes(k) && EMPTY(keep.data?.[k]) && !EMPTY(dupe.data[k]));
    const dropT = Object.keys(overlap).filter((t) => KEEP_THEIRS_IF_BOTH.has(t));
    // Same broker login saved once on each record: pick the freshest, delete the other.
    const fxDelete: string[] = [], fxNote: string[] = [];
    if (overlap["e_fx_account"]) {
      const fx = (await q(`select id, data from e_fx_account where data::text like $1 or data::text like $2`, [`%${keep.id}%`, `%${dupe.id}%`])).rows;
      const mine = fx.filter((r: any) => String(r.data?.owner_user_id || r.data?.user_id || "") === keep.id || (JSON.stringify(r.data).includes(keep.id) && !JSON.stringify(r.data).includes(dupe.id)));
      const theirs = fx.filter((r: any) => JSON.stringify(r.data).includes(dupe.id) && !JSON.stringify(r.data).includes(keep.id));
      for (const th of theirs) {
        const same = mine.find((m: any) => String(m.data?.mt5_login || "") && String(m.data.mt5_login) === String(th.data?.mt5_login) && String(m.data?.mt5_server || "") === String(th.data?.mt5_server || ""));
        if (!same) continue;
        const loser = Number(th.data?.synced_at || 0) > Number(same.data?.synced_at || 0) ? same : th;
        fxDelete.push(loser.id); fxNote.push(`login ${th.data.mt5_login}: keeping the ${loser === th ? "kept" : "dropped"} record's row (synced more recently), deleting the other`);
      }
    }
    const humanT: string[] = [];
    const moveT = Object.keys(refs).filter((t) => !dropT.includes(t));
    log(`${apply ? "MERGE" : "PLAN "} ${email}\n   keep  ${keep.id} (created ${String(keep.created_date).slice(0, 10)})\n   drop  ${dupe.id} (created ${String(dupe.created_date).slice(0, 10)})  sign-in moves to the kept one: ${hasCred.has(dupe.id) ? "yes" : "no (it was already on the kept one)"}\n   fields copied over: ${copy.join(", ") || "none"}\n   moved onto the kept record: ${moveT.map((t) => `${t}=${refs[t]}`).join(", ") || "nothing"}\n   deleted from the dropped record (kept one already has its own): ${dropT.map((t) => `${t}=${refs[t] - (rowsBoth[t] || 0)}`).join(", ") || "nothing"}\n   same broker account saved on both: ${fxNote.join("; ") || "none"}`);
    if (humanT.length) { log(`   ${apply ? "NOT MERGED" : "WOULD NOT MERGE"}: both records have their own ${humanT.join(", ")}, needs a look first`); skipped++; planned--; continue; }
    if (!apply) continue;
    await q("begin");
    try {
      await q(`update auth_credentials set user_id=$1, updated_date=now() where user_id=$2`, [keep.id, dupe.id]);
      for (const id of fxDelete) await q(`delete from e_fx_account where id=$1`, [id]);
      for (const t of dropT) await q(`delete from ${t} where data::text like $1 and data::text not like $2`, [`%${dupe.id}%`, `%${keep.id}%`]);
      for (const t of Object.keys(refs)) await q(`update ${t} set data = replace(data::text, $2, $1)::jsonb where data::text like $3`, [keep.id, dupe.id, `%${dupe.id}%`]);
      if (copy.length) { const patch: any = {}; for (const k of copy) patch[k] = dupe.data[k]; await q(`update e_user set data = data || $2::jsonb, updated_date=now() where id=$1`, [keep.id, JSON.stringify(patch)]); }
      await q(`delete from e_user where id=$1`, [dupe.id]);
      await q("commit"); done++;
    } catch (e: any) { await q("rollback"); log(`   FAILED, rolled back: ${e?.message || e}`); }
  }
  log(`\n${apply ? `Merged ${done}` : `Would merge ${planned}`}, skipped ${skipped}.${apply ? "" : "  Add --apply to do it."}`);
  return { planned, skipped, done };
}

if (/merge-duplicate-members\.mts$/.test(process.argv[1] || "")) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const c = await pool.connect();
  await run((s, p) => c.query(s, p) as any, process.argv.includes("--apply"));
  c.release(); await pool.end();
}
