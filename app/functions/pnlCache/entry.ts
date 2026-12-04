import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveFxSession } from '../../shared/fxrelayer/memberSession.ts';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';

// The live P&L cache — the journal's counterpart of the shared quote cache.
//
// Every journal client reads balance and floating P&L from here: one
// server-side snapshot per member, held in the PnlCache entity and refreshed
// from FXRelayer at most once per second. Overlapping readers share one
// upstream read, so nobody's journal ever hits the broker directly.

const FRESH_MS = 1000;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function shape(row) {
  return {
    balance: num(row?.balance),
    equity: num(row?.equity),
    margin: num(row?.margin),
    floating_pnl: num(row?.floating_pnl),
    positions_count: num(row?.positions_count),
    positions: Array.isArray(row?.positions) ? row.positions : [],
    currency: row?.currency || null,
    synced_at: num(row?.synced_at)
  };
}

// The broker reads answer inside this cap. A bridge that is slow or stuck is
// never waited on past it: the read answers with what it has and the next one
// goes through, so a stuck request can no longer hold the member's numbers.
const READ_CAP_MS = 8000;

// A race that can never leave an unhandled rejection behind: the losing promise
// keeps its own failure handler attached, so an abandoned read can never crash
// the worker after the answer has already gone out.
function capRace<T>(p: Promise<T>, ms: number, fallback: any): Promise<T | any> {
  const settled = p.catch((e: any) => {
    console.log(`[pnlCache] read failed: ${String(e?.message || e).slice(0, 160)}`);
    return fallback;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([settled, cap]).finally(() => clearTimeout(timer));
}

// A stage that can never take the whole read down: its failure is logged with
// the real message and the answer carries on without it. This is what a write
// or a session re-open gets — a refused cache write must never cost the member
// the numbers that were just read.
async function stage<T>(label: string, fn: () => Promise<T>, fallback: any): Promise<T | any> {
  try {
    return await fn();
  } catch (e: any) {
    console.log(`[pnlCache] ${label} failed: ${String(e?.message || e).slice(0, 200)}`);
    return fallback;
  }
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    // Optional account_id reads a specific linked account's P&L; without one,
    // the member's active account (or legacy MT access request) is used.
    const body = await req.json().catch(() => ({}));
    const resolved = await resolveFxSession(base44, body || {});
    if (resolved.error) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const sessionId = resolved.sessionId;

    const apiKey = process.env.FXRELAYER_API_KEY;
    if (!apiKey) {
      return Response.json({ error: 'FXRELAYER_API_KEY is not configured' }, { status: 500 });
    }

    // One snapshot per member AND per linked account — switching accounts
    // never mixes two brokers' numbers into one cache row.
    const key = `pnl:${user.id}:${resolved.accountId ?? 'main'}`;
    const readRow = async () => {
      try {
        const page = await base44.asServiceRole.entities.PnlCache.filter({ key }, { limit: 1 });
        return (page?.items ?? page ?? [])[0] || null;
      } catch {
        return null;
      }
    };

    // Inside the refresh window the stored snapshot IS the live answer —
    // shared by every reader polling this second, one upstream read between them.
    const cached = await readRow();
    if (cached && Date.now() - Number(cached.synced_at || 0) < FRESH_MS) {
      return Response.json(shape(cached));
    }

    let account = null;
    let positions = null;
    let deadSession = false;
    // Both broker reads share one cap: a slow bridge answers with whatever it
    // has inside it instead of holding the read open.
    const readBoth = async (sid: string, retries: number) => {
      account = null;
      positions = null;
      const settled = await capRace(
        Promise.allSettled([
          // priority: the member's own account read is interactive — it is
          // picked ahead of the board's background traffic on the shared broker
          // queue, so a return to the app does not wait behind a feed cycle.
          fxSessionFetch(sid, 'account', { retries, priority: true }),
          fxSessionFetch(sid, 'positions', { retries, priority: true })
        ]),
        READ_CAP_MS,
        null,
      );
      if (!Array.isArray(settled)) {
        console.log(`[pnlCache] broker read outlived its ${Math.round(READ_CAP_MS / 1000)}s cap — answering without it`);
        return;
      }
      for (let i = 0; i < settled.length; i += 1) {
        const step = settled[i];
        if (step.status !== 'fulfilled') {
          if (step.reason?.status === 404) deadSession = true;
          continue;
        }
        const payload = step.value;
        if (i === 0) account = payload?.data ?? payload ?? null;
        else positions = payload?.data?.positions ?? null;
      }
    };

    await readBoth(sessionId, 1);

    if (!account && !positions && deadSession && resolved.request) {
      // A dead session answers 404: the stored session id expired while it
      // still counted as verified, so re-ensure it (ignoring the fresh mark)
      // and give the reads one more shot before falling back.
      const reEnsured = await stage(
        'session re-open',
        () => ensureFxSession(base44, resolved.request, resolved.entity, { forceProbe: true }),
        { ok: false },
      );
      if (reEnsured?.ok) await readBoth(reEnsured.sessionId, 0);
    }

    if (!account && !positions) {
      // Nothing read: the last snapshot answers, labelled by its own age, or
      // the read says plainly that the broker is unavailable. A P&L read never
      // answers 500 — that is what froze the member's numbers with nothing on
      // screen to say why.
      if (cached) return Response.json({ ...shape(cached), stale: true });
      return Response.json({ error: 'The broker P&L is unavailable right now' });
    }

    // Floating P&L: the open positions' live profit plus swap, as the broker
    // holds it. Nulls stay null — an unknown value is never turned into zero.
    let floating = null;
    if (Array.isArray(positions)) {
      const parts = positions.map((p) => {
        const profit = num(p?.profit);
        const swap = num(p?.swap);
        return (profit ?? 0) + (swap ?? 0);
      });
      floating = parts.reduce((a, v) => a + v, 0);
    }

    // Per-position floating P&L travels with the same one-second snapshot, so
    // the chart can draw each open trade's live profit right on its own line.
    // Each position travels with its own levels too, so the chart's entry,
    // stop and target lines are drawn from the same one-second snapshot —
    // no second, un-cached broker read for the positions list.
    const openPositions = Array.isArray(positions)
      ? positions.slice(0, 50).map((p) => ({
          ticket: p?.ticket ?? p?.position ?? p?.id ?? null,
          symbol: p?.symbol || null,
          direction: p?.type === 0 ? 'buy' : p?.type === 1 ? 'sell' : null,
          type: p?.type ?? null,
          volume: num(p?.volume),
          open_price: num(p?.open_price ?? p?.price_open),
          current_price: num(p?.current_price ?? p?.price_current),
          sl: num(p?.sl),
          tp: num(p?.tp),
          profit: (num(p?.profit) ?? 0) + (num(p?.swap) ?? 0)
        }))
      : [];

    const row = {
      key,
      owner_user_id: user.id,
      balance: num(account?.balance),
      equity: num(account?.equity),
      margin: num(account?.margin),
      floating_pnl: floating,
      positions_count: Array.isArray(positions) ? positions.length : null,
      positions: openPositions,
      currency: account?.currency || null,
      synced_at: Date.now()
    };
    await stage(
      'cache write',
      () => base44.asServiceRole.entities.PnlCache.upsert([row], { key: 'key' }),
      null,
    );

    // Stamp the linked account's own stats so Personal Settings and the
    // account switcher show each account's live balance and floating P&L.
    if (resolved.accountId) {
      await stage(
        'account stamp',
        () => base44.asServiceRole.entities.FxAccount.update(resolved.accountId, {
          balance: row.balance,
          equity: row.equity,
          floating_pnl: row.floating_pnl,
          currency: row.currency,
          synced_at: row.synced_at
        }),
        null,
      );
    }

    return Response.json(shape(row));
  } catch (error: any) {
    // The real message belongs in the logs, and the member gets a plain answer:
    // a failed read is never a 500 with nothing on screen to explain it.
    console.log(`[pnlCache] failed: ${String(error?.message || error).slice(0, 300)}`);
    return Response.json({ error: 'The broker P&L is unavailable right now' });
  }
}