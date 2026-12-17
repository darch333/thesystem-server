import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import {
  ACHIEVEMENTS,
  buildBoard,
  evaluateAchievements,
  loadLounge,
  mergeAwards,
  persistAwards,
  recordWinners,
} from '../../shared/lounge/board.ts';
import { periodAt } from '../../shared/lounge/periods.ts';

// The Traders Lounge engine.
//
// Every member who has closed a real trade is on the board — no approval list
// stands in front of it, so the owner of the account is never missing from
// their own leaderboard. Two boards rank profit as a percent of each member's
// own account size: the week (Monday to Sunday) and the calendar month, both
// in desk time (Europe/Dublin), the same zone the signal desk runs on.
//
// The whole answer is saved as one record (LoungeCache) for a minute, so a
// room full of members opening the lounge costs one recompute, not one each.

const CACHE_KEY = 'board';
const CACHE_TTL_MS = 60 * 1000;
let inflight: Promise<any> | null = null;

const listOf = (page: any) =>
  page?.items ?? (Array.isArray(page) ? page : []) ?? [];

async function readCache(svc: any) {
  try {
    const rows = listOf(await svc.entities.LoungeCache.filter({ key: CACHE_KEY }, { limit: 1 }));
    const row = rows[0];
    if (!row?.payload) return null;
    return JSON.parse(row.payload);
  } catch {
    return null;
  }
}

async function writeCache(svc: any, payload: any) {
  try {
    await svc.entities.LoungeCache.upsert(
      [{ key: CACHE_KEY, payload: JSON.stringify(payload), computed_at: payload.computed_at }],
      { key: 'key' }
    );
    // A refresh REPLACES the saved board. Two refreshes finishing together can
    // each write a row, so any other copy of the same board is removed here and
    // exactly one is left — the newest.
    const rows = listOf(await svc.entities.LoungeCache.filter({ key: CACHE_KEY }, { limit: 20 }));
    const [keep, ...stale] = rows.sort(
      (a: any, b: any) => String(b.computed_at || b.updated_date || '').localeCompare(String(a.computed_at || a.updated_date || ''))
    );
    for (const row of stale) {
      if (row?.id && row.id !== keep?.id) await svc.entities.LoungeCache.delete(row.id).catch(() => null);
    }
  } catch {
    /* the live answer still goes out; the next call recomputes */
  }
}

function groupWinners(rows: any[]) {
  const out: { weekly: any[]; monthly: any[] } = { weekly: [], monthly: [] };
  for (const row of rows) {
    const board = row.board === 'monthly' ? 'monthly' : 'weekly';
    out[board].push({
      period_key: row.period_key,
      period_label: row.period_label,
      ends_at: row.ends_at,
      user_id: row.user_id,
      name: row.name,
      avatar_uri: row.avatar_uri || '',
      profit_pct: row.profit_pct ?? null,
      trades: row.trades ?? 0,
      win_rate: row.win_rate ?? 0,
    });
  }
  for (const board of ['weekly', 'monthly'] as const) {
    out[board].sort((a, b) => String(b.ends_at || '').localeCompare(String(a.ends_at || '')));
    out[board] = out[board].slice(0, 12);
  }
  return out;
}

async function compute(svc: any, nowMs: number) {
  const t0 = Date.now();
  const ctx = await loadLounge(svc);
  console.log('loungeStats.loaded', Date.now() - t0, 'ms', ctx.trades.length, 'trades');

  // Badges and winners are written from what the trades prove, once each.
  const computedAwards = new Map<string, Record<string, string>>();
  for (const [userId, trades] of ctx.byMember) {
    computedAwards.set(userId, evaluateAchievements(trades));
  }
  await persistAwards(svc, ctx.awards, computedAwards);
  const merged = mergeAwards(ctx.awards, computedAwards);

  const freshWinners = await recordWinners(svc, ctx, nowMs);

  // Past winners are shown with the figure the one gain rule gives them now, and
  // one period can only ever carry one row per account: a stored percentage from
  // the old maths is never shown again, and a repeated crown for the same period
  // and account is dropped rather than listed twice.
  const seenWinner = new Set<string>();
  const winnerRows: any[] = [];
  for (const w of [...ctx.winners, ...freshWinners]) {
    const key = `${w.period_key}|${w.user_id}`;
    if (seenWinner.has(key)) continue;
    seenWinner.add(key);
    const starts = Date.parse(w.starts_at || '');
    const ends = Date.parse(w.ends_at || '');
    let profit_pct = null;
    let net_profit = null;
    if (Number.isFinite(starts) && Number.isFinite(ends)) {
      const row = buildBoard(ctx, { starts_ms: starts, ends_ms: ends } as any).find((r: any) => r.user_id === w.user_id);
      profit_pct = row?.profit_pct ?? null;
      net_profit = row?.net_profit ?? null;
    }
    winnerRows.push({ ...w, profit_pct, net_profit });
  }

  const week = periodAt('weekly', nowMs);
  const month = periodAt('monthly', nowMs);

  const payload = {
    computed_at: new Date(nowMs).toISOString(),
    weekly: { ...week, rows: buildBoard(ctx, week) },
    monthly: { ...month, rows: buildBoard(ctx, month) },
    winners: groupWinners(winnerRows),
    awards: Object.fromEntries(merged),
    // Names, faces and roles for the room, so chat never needs its own member read.
    people: Object.fromEntries(
      [...ctx.members].map(([id, m]: [string, any]) => [id, { name: m.name, avatar_uri: m.avatar_uri, is_admin: m.is_admin }])
    ),
  };
  await writeCache(svc, payload);
  console.log('loungeStats.computed', Date.now() - t0, 'ms');
  return payload;
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const me = await base44.auth.me().catch(() => null);
    if (!me) return Response.json({ error: 'Sign in to see the lounge' }, { status: 401 });
    const svc = base44.asServiceRole;

    // A member pressing Refresh asks for the room as it stands right now, so
    // that one call is allowed to skip the saved board. The board's own
    // schedule is untouched: nothing else ever asks for an early recompute.
    const body = await req.json().catch(() => ({}));
    const forced = body?.refresh === true;

    const nowMs = Date.now();
    let payload = await readCache(svc);
    const age = payload?.computed_at ? nowMs - Date.parse(payload.computed_at) : Infinity;
    const stale = !payload || !Number.isFinite(age) || age > CACHE_TTL_MS;
    if (forced || stale) {
      // ONE recompute at a time, shared by everyone who asks while it runs: a
      // room full of members never starts a room full of heavy reads.
      const run = () => {
        if (!inflight) inflight = compute(svc, Date.now()).finally(() => { inflight = null; });
        return inflight;
      };
      // A member with a saved board (and not pressing Refresh) is answered at once
      // from it while the new one builds; Refresh and an empty store wait for it.
      if (!forced && payload?.weekly && payload?.monthly) {
        run().catch(() => null);
      } else {
        try {
          // Refresh waits up to 20 s for the new board; a slower rebuild keeps
          // running and the saved board is answered meanwhile, so the button never hangs.
          const fresh = await Promise.race([run(), new Promise<null>((r) => setTimeout(() => r(null), payload?.weekly && payload?.monthly ? 20000 : 170000))]);
          if (fresh) payload = fresh;
        } catch (e: any) {
          // A failed recompute never blanks the board: the saved copy still goes out.
          if (!payload?.weekly || !payload?.monthly) {
            return Response.json({ error: e?.message || 'Lounge stats failed' }, { status: 500 });
          }
        }
      }
    }

    const mine = payload.awards?.[me.id] || {};
    const achievements = ACHIEVEMENTS.map((def) => ({
      ...def,
      earned: Boolean(mine[def.key]),
      earned_at: mine[def.key] || null,
    }));

    // One row per person per account, whatever was saved: a board written before
    // the key existed can still hold two copies of one account, and it is never
    // shown twice.
    const decorate = (board: any) => {
      const seen = new Set<string>();
      const rows = (board?.rows || []).filter((row: any) => {
        const key = row.row_key || row.user_id;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return { ...board, rows: rows.map((row: any) => ({ ...row, is_me: row.user_id === me.id })) };
    };
    const weekly = decorate(payload.weekly);
    const monthly = decorate(payload.monthly);

    const viewer = {
      user_id: me.id,
      name: me.username || me.full_name || (me.email ? String(me.email).split('@')[0] : 'You'),
      avatar_uri: me.avatar_uri || '',
      is_admin: me.role === 'admin',
    };

    return Response.json({
      generated_at: payload.computed_at,
      weekly,
      monthly,
      winners: payload.winners || { weekly: [], monthly: [] },
      achievements,
      viewer,
      people: payload.people || {},
      my_rank: { weekly: weekly.rows.find((r: any) => r.is_me)?.rank ?? null, monthly: monthly.rows.find((r: any) => r.is_me)?.rank ?? null },
      totals: { traders_week: weekly.rows.length, traders_month: monthly.rows.length },
    });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'Lounge stats failed' }, { status: 500 });
  }
}