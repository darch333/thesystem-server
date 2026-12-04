import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { rowFor } from '../../shared/giveaway/board.ts';
import { compareRows } from '../../shared/giveaway/rules.ts';
import { storedInputs } from '../../shared/ib/storedResults.ts';
import { readCapitalRows } from '../../shared/ib/capital.ts';
import { deskDate, deskMidnight } from '../../shared/lounge/periods.ts';

// THE HOMEPAGE'S TOP THREE, FOR THIS WEEK — read-only.
//
// It uses the giveaway board's own row builder, unchanged, so the percentage is
// the same rule: profit inside the week ÷ (opening balance + the deposits made
// inside it), with withdrawals not subtracted. The week is Irish time, Monday
// 00:00 to the following Monday 00:00, the same boundaries the rest of the app
// uses.
//
// Only stored figures are read — the stored history, the stored balance and the
// stored cash movements. No broker is contacted, no session is opened and
// nothing is written anywhere. Only rank, display name and percentage leave the
// server.
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);

// This week's Irish window, as absolute instants.
function weekWindow(nowMs: number) {
  const { y, m, d } = deskDate(nowMs);
  const civil = Date.UTC(y, m - 1, d);
  const dow = new Date(civil).getUTCDay(); // 0 Sun … 6 Sat
  const monday = civil - ((dow + 6) % 7) * 86400000;
  const midnightOf = (ms: number) => {
    const c = new Date(ms);
    return deskMidnight(c.getUTCFullYear(), c.getUTCMonth() + 1, c.getUTCDate());
  };
  const startMs = midnightOf(monday);
  const endMs = midnightOf(monday + 7 * 86400000);
  return {
    startMs,
    endMs,
    g: { starts_at: new Date(startMs).toISOString(), ends_at: new Date(endMs).toISOString() },
  };
}

// Every member with a stored history row, in pages of 500.
async function memberIds(svc: any): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 8; page += 1) {
    const res: any = await svc.entities.IbHistoryState.filter(
      {},
      { limit: 500, fields: ['user_id'], ...(cursor ? { cursor } : {}) },
    );
    const rows = rowsOf(res);
    for (const row of rows) if (row?.user_id) out.push(String(row.user_id));
    cursor = res?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }
  return [...new Set(out)];
}

// Display names only — the board shows nothing else about a person. The user
// list is read the way the rest of the app reads it (no paging options).
async function displayNames(svc: any): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  const rows = rowsOf(await svc.entities.User.list().catch(() => []));
  for (const u of rows) map[String(u.id)] = String(u.full_name || '').trim() || 'Member';
  return map;
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e: any) => (e?.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ ok: false, error: 'Please sign in again.' }, { status: 401 });

    const svc = base44.asServiceRole;
    const { startMs, endMs, g } = weekWindow(Date.now());

    const ids = await memberIds(svc);
    if (!ids.length) {
      return Response.json({ ok: true, week_start: new Date(startMs).toISOString(), week_end: new Date(endMs).toISOString(), ranked: 0, rows: [] });
    }

    const [inputs, capital, names] = await Promise.all([
      storedInputs(svc, ids),
      readCapitalRows(svc, ids),
      displayNames(svc),
    ]);

    const cashByUser = new Map<string, any[]>();
    for (const row of capital) {
      const id = String(row?.user_id || '');
      if (!id) continue;
      if (!cashByUser.has(id)) cashByUser.set(id, []);
      cashByUser.get(id)!.push(row);
    }

    const ranked: any[] = [];
    for (const id of ids) {
      const state = inputs.states[id];
      if (!state) continue;
      const entry = {
        user_id: id,
        display_name: names[id] || 'Member',
        opted_in_at: new Date(startMs).toISOString(),
      };
      const row = rowFor(g, entry, state, inputs.pnl[id], cashByUser.get(id) || []);
      if (row?.state === 'ranked' && row.gain_pct != null) ranked.push(row);
    }
    ranked.sort(compareRows);

    return Response.json({
      ok: true,
      week_start: new Date(startMs).toISOString(),
      week_end: new Date(endMs).toISOString(),
      ranked: ranked.length,
      rows: ranked.slice(0, 3).map((row, i) => ({ rank: i + 1, name: row.name, gain_pct: row.gain_pct })),
    });
  } catch (error: any) {
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 160) }, { status: 500 });
  }
}