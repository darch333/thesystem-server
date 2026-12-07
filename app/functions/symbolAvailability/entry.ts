// THE AVAILABILITY CHECK — what the broker really offers.
//
// Every instrument on the broker's own symbol list (1,269 at the last count) is
// tested twice: (a) is it listed, (b) does the broker return candles for it on
// at least one timeframe. The verdict — with the class, the resolved broker
// name, the clean display name and the timeframes that answered — is written to
// ChartAvailability, one row per instrument. That table is the only thing the
// pickers consult: no list in code decides what a member can click.
//
// A full pass is far larger than one run, so it is BATCHED and it RESUMES: the
// phase and the offset live in RuntimeCache, each run spends a fixed number of
// broker calls (default 100, well inside the 350-per-60-seconds read budget),
// and the next run continues where this one stopped. Discovery (prove candles
// exist, 1-3 calls a symbol) runs before the timeframe fill (offered symbols
// only), and both are ordered crypto → forex → metals → indices → energy →
// stocks and ETFs, so the cheapest and most-used instruments are offered first.
//
// It reads broker bars through a session that is ALREADY live (liveSessionOnly
// only lists sessions; it never opens, closes or rebinds one). If no session is
// live, or the history read reports the session closing, it stops and says so.
// No order, no signal, no trade is touched. Admin-only; also run by the Symbol
// Availability workflow.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { liveSessionOnly } from '../../shared/fxrelayer/liveSession.ts';
import { ALL_TFS, CLASS_ORDER, testTarget, classifyTarget, type BrokerTarget, type Verdict } from '../../shared/market/availability.ts';
import { canonicalSymbol } from '../../shared/market/scope.ts';
import { claimJobUnits, stoodDown } from '../../shared/db/background.ts';

const BUDGET_MS = 100 * 1000;
// Broker history calls a run may spend. The relay's budget is 350 per 60
// seconds shared with live quotes; 100 leaves the price path its share.
const MAX_CALLS = 100;
// A symbol seen this recently is current enough that a refresh pass may skip it.
const REFRESH_AFTER_MS = 22 * 3600 * 1000;
const STATE_KEY = 'availability_pass';
// The workflow's cadence, used only to turn a remaining count into minutes.
const RUN_EVERY_MIN = 20;

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items ?? []);

async function readState(base44: any) {
  try {
    const page = await base44.asServiceRole.entities.RuntimeCache.filter(
      { key: STATE_KEY },
      { limit: 1, fields: ['payload'] },
    );
    const row = rowsOf(page)[0];
    if (!row?.payload) return { phase: 'discover', offset: 0, cycle_started_at: null, fail_offset: -1 };
    const p = JSON.parse(String(row.payload));
    return {
      phase: p?.phase === 'timeframes' || p?.phase === 'done' ? p.phase : 'discover',
      offset: Number(p?.offset) || 0,
      cycle_started_at: p?.cycle_started_at || null,
      fail_offset: Number.isFinite(Number(p?.fail_offset)) ? Number(p.fail_offset) : -1,
    };
  } catch {
    return { phase: 'discover', offset: 0, cycle_started_at: null, fail_offset: -1 };
  }
}

async function writeState(base44: any, state: any) {
  await base44.asServiceRole.entities.RuntimeCache.upsert(
    [{ key: STATE_KEY, payload: JSON.stringify(state), saved_at: new Date().toISOString() }],
    { key: 'key' },
  ).catch(() => null);
}

// The broker's own list, in the order the pass walks it: cheapest class first,
// then by name so an offset means the same thing on every run.
async function orderedTargets(base44: any): Promise<{ targets: BrokerTarget[]; listed: number; error: string | null }> {
  try {
    const rows: any[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res: any = await base44.asServiceRole.entities.BrokerSymbol.filter(
        {},
        { limit: 500, cursor, fields: ['name', 'klass', 'digits', 'internal_symbol', 'description'] },
      );
      rows.push(...rowsOf(res));
      cursor = res?.next_cursor;
      if (!cursor) break;
    }
    const targets: BrokerTarget[] = rows
      .filter((r) => String(r?.name || '').trim())
      .map((r) => ({
        internal: String(r.internal_symbol || r.name).trim(),
        broker: String(r.name).trim(),
        klass: String(r.klass || 'other'),
        digits: Number.isFinite(Number(r.digits)) ? Number(r.digits) : 2,
        label: String(r.description || '').trim(),
      }));
    const rank = (t: BrokerTarget) => {
      const i = CLASS_ORDER.indexOf(String(t.klass || '').toLowerCase());
      return i === -1 ? CLASS_ORDER.length : i;
    };
    targets.sort((a, b) => rank(a) - rank(b) || a.broker.localeCompare(b.broker));
    return { targets, listed: targets.length, error: null };
  } catch (e: any) {
    return { targets: [], listed: 0, error: String(e?.message || e).slice(0, 200) };
  }
}

// The newest stored bar of each timeframe for one instrument. One small read
// PER FRAME, asked together: the old single read of the newest 500 rows was
// always filled by the fast frames, so a slow frame (H1, H4, D1) fell out of
// the page, was re-probed, and — on one failed probe — was dropped from the
// stored list for the whole day. That is how gold and the indices came to offer
// only the five-minute frame.
function storedLastFor(base44: any) {
  const cache = new Map<string, Record<string, number>>();
  return async (symbol: string) => {
    if (!cache.has(symbol)) {
      const newest = await Promise.all(
        ALL_TFS.map((tf) =>
          base44.asServiceRole.entities.MarketCandle.filter(
            { symbol, timeframe: tf },
            { limit: 1, sort: '-last_bar_ms', fields: ['last_bar_ms'] },
          )
            .then((page: any) => [tf, Number(rowsOf(page)[0]?.last_bar_ms) || 0] as [string, number])
            .catch(() => [tf, 0] as [string, number]),
        ),
      );
      cache.set(symbol, Object.fromEntries(newest));
    }
    const map = cache.get(symbol) as Record<string, number>;
    return (tf: string) => map[tf] || 0;
  };
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    let maxCalls = Math.min(Math.max(Number(body?.max_calls) || MAX_CALLS, 10), 250);
    // One of the lowest-priority jobs there is: it claims a small share of the
    // minute and stands down entirely when that share is already used, so the
    // engine and the chart never wait on an availability pass.
    const claim = await claimJobUnits(base44.asServiceRole, Math.max(2, Math.ceil(maxCalls / 4)));
    if (!claim.ok) return Response.json(stoodDown('symbolAvailability', claim));
    maxCalls = Math.min(maxCalls, Math.max(4, claim.granted * 4));
    const only = Array.isArray(body?.symbols) && body.symbols.length
      ? body.symbols.map((s: string) => String(s).toUpperCase())
      : null;
    const started = Date.now();

    // A session must already be live. Nothing here can open one.
    const live = await liveSessionOnly();
    if (!live.ok || !live.sessionId) {
      return Response.json({
        ok: false,
        stopped: 'session',
        error: live.error || 'No live session to read history through',
        report: [],
      });
    }

    const { targets, listed, error: listError } = await orderedTargets(base44);
    if (!targets.length) {
      return Response.json({ ok: false, stopped: 'symbol_list', error: listError || 'The broker symbol list is empty', report: [] });
    }

    // ── Phase 0: the class column on rows written before it existed ─────────
    // The early hand-run batches stored verdicts with an empty klass, so every
    // class join — the price ages, the picker groups, the hidden-by-class
    // counts — read "unclassified". Derive it here from the broker's own class
    // and the currency-code rule, capped per run so it can never crowd out the
    // pass itself. Idempotent: a row with a class is never touched again.
    let klassBackfilled = 0;
    try {
      const pending: any[] = [];
      let kc: string | undefined;
      for (let page = 0; page < 2; page += 1) {
        const res: any = await base44.asServiceRole.entities.ChartAvailability.filter(
          {},
          { limit: 200, cursor: kc, fields: ['id', 'key', 'klass', 'broker'] },
        ).catch(() => null);
        if (!res) break;
        rowsOf(res).forEach((r: any) => { if (!String(r?.klass || '').trim()) pending.push(r); });
        kc = res?.next_cursor;
        if (!kc) break;
      }
      if (pending.length) {
        const byName = new Map<string, BrokerTarget>();
        targets.forEach((t) => {
          byName.set(String(t.broker).toUpperCase(), t);
          byName.set(String(t.internal).toUpperCase(), t);
        });
        for (const row of pending.slice(0, 60)) {
          const key = String(row.key || '').toUpperCase();
          const target = byName.get(String(row.broker || '').toUpperCase()) || byName.get(key)
            || { internal: key, broker: String(row.broker || key), klass: 'other', digits: 2 };
          const klass = classifyTarget(target).klass;
          const done = await base44.asServiceRole.entities.ChartAvailability
            .update(row.id, { klass })
            .then(() => true)
            .catch(() => false);
          if (done) klassBackfilled += 1;
        }
      }
    } catch {
      // A refused read or write leaves the rest of the run untouched.
    }

    const state = await readState(base44);
    const lastOf = storedLastFor(base44);
    const report: Verdict[] = [];
    let calls = 0;
    let stopped: string | null = null;
    let phase = state.phase;
    let offset = state.offset;
    let failOffset = -1;

    const testOne = async (t: BrokerTarget, mode: 'discover' | 'timeframes'): Promise<Verdict> => {
      const storedLast = await lastOf(t.broker);
      const verdict = await testTarget(live.sessionId as string, t, mode, storedLast);
      calls += verdict.calls;
      report.push(verdict);
      return verdict;
    };

    // ── Phase 1: discovery over the broker's whole list, in order ────────────
    if (phase === 'discover' && !only) {
      while (offset < targets.length) {
        if (calls >= maxCalls) { stopped = 'call_budget'; break; }
        if (Date.now() - started > BUDGET_MS) { stopped = 'time_budget'; break; }
        try {
          await testOne(targets[offset], 'discover');
        } catch (e: any) {
          stopped = `session: ${String(e?.message || e).slice(0, 160)}`;
          // The same instrument took the session down on two runs in a row (the broker drops the
          // session on a few dead symbols): hide it and move on instead of looping on it forever.
          if (state.fail_offset === offset) {
            const t = targets[offset];
            const c = classifyTarget(t);
            report.push({ key: c.key, broker: String(t.broker), klass: c.klass, label: c.label, digits: t.digits, ok: false, timeframes: [], calls: 0, reason: 'broker drops the session when asked for this symbol' });
            offset += 1; failOffset = -1; stopped = 'skipped_bad_symbol';
          } else {
            failOffset = offset;
          }
          break;
        }
        offset += 1;
      }
      if (!stopped && offset >= targets.length) {
        phase = 'timeframes';
        offset = 0;
      }
    }

    // ── Phase 2: fill in every timeframe for the instruments that passed ─────
    if (!stopped && phase === 'timeframes' && !only) {
      const offeredKeys: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const res: any = await base44.asServiceRole.entities.ChartAvailability.filter(
          { chart_ok: true },
          { limit: 500, cursor, fields: ['key'] },
        ).catch(() => null);
        rowsOf(res).forEach((r: any) => r?.key && offeredKeys.push(String(r.key)));
        cursor = res?.next_cursor;
        if (!cursor) break;
      }
      // Identity the same way the verdict wrote it: the desk's name when the
      // desk knows the instrument, else the broker's own name.
      const keyOf = (t: BrokerTarget) => canonicalSymbol(t.broker) || String(t.broker).toUpperCase();
      const byKey = new Map<string, BrokerTarget>();
      targets.forEach((t) => byKey.set(keyOf(t), t));
      while (offset < offeredKeys.length) {
        if (calls >= maxCalls) { stopped = 'call_budget'; break; }
        if (Date.now() - started > BUDGET_MS) { stopped = 'time_budget'; break; }
        const key = String(offeredKeys[offset] || "").toUpperCase();
        const target = byKey.get(key);
        offset += 1;
        if (!target) continue; // a row whose broker entry is gone is refreshed by the pass above
        try {
          await testOne(target, 'timeframes');
        } catch (e: any) {
          stopped = `session: ${String(e?.message || e).slice(0, 160)}`;
          break;
        }
      }
      if (!stopped && offset >= offeredKeys.length) {
        phase = 'done';
        offset = 0;
      }
    }

    // ── Phase 3 (steady state): keep the table current, oldest rows first ────
    if (!stopped && phase === 'done') {
      const cutoff = Date.now() - REFRESH_AFTER_MS;
      const stale = new Map<string, string>();
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const res: any = await base44.asServiceRole.entities.ChartAvailability.filter(
          {},
          { limit: 500, cursor, sort: 'checked_at', fields: ['key', 'checked_at'] },
        ).catch(() => null);
        rowsOf(res).forEach((r: any) => {
          if (!r?.key) return;
          const at = Date.parse(r.checked_at || '') || 0;
          if (at < cutoff) stale.set(String(r.key), r.checked_at || '');
        });
        cursor = res?.next_cursor;
        if (!cursor) break;
      }
      const due = targets.filter((t) => {
        const desk = String(t.internal || '').toUpperCase();
        return stale.has(t.broker.toUpperCase()) || stale.has(desk);
      });
      for (const t of due) {
        if (calls >= Math.min(maxCalls, 40)) { stopped = 'call_budget'; break; }
        if (Date.now() - started > BUDGET_MS) { stopped = 'time_budget'; break; }
        try {
          await testOne(t, 'timeframes');
        } catch (e: any) {
          stopped = `session: ${String(e?.message || e).slice(0, 160)}`;
          break;
        }
      }
      offset = 0;
    }

    // ── Named instruments: fill every frame for just these ───────────────────
    // The body's `symbols` list tests exactly the instruments named, in the
    // full-timeframe mode, and never moves the resumable pass's offset — so the
    // 20-minute walk is left exactly where it was.
    if (only) {
      const keyOf = (t: BrokerTarget) => canonicalSymbol(t.broker) || String(t.broker).toUpperCase();
      const wanted = new Set(only);
      const named = targets.filter(
        (t) =>
          wanted.has(String(t.broker).toUpperCase()) ||
          wanted.has(String(t.internal || '').toUpperCase()) ||
          wanted.has(keyOf(t)),
      );
      for (const t of named) {
        if (calls >= maxCalls) { stopped = 'call_budget'; break; }
        if (Date.now() - started > BUDGET_MS) { stopped = 'time_budget'; break; }
        try {
          await testOne(t, 'timeframes');
        } catch (e: any) {
          stopped = `session: ${String(e?.message || e).slice(0, 160)}`;
          break;
        }
      }
    }

    // One write for the whole verdict set.
    const rows = report.map((r) => ({
      key: r.key,
      chart_ok: Boolean(r.ok),
      timeframes: r.timeframes || [],
      broker: r.broker || '',
      klass: r.klass || 'other',
      label: r.label || r.key,
      digits: r.digits,
      reason: r.reason || '',
      checked_at: new Date().toISOString(),
    }));
    let written = 0;
    if (rows.length) {
      await base44.asServiceRole.entities.ChartAvailability.upsert(rows, { key: 'key' });
      written = rows.length;
    }

    await writeState(base44, {
      phase,
      offset,
      fail_offset: failOffset,
      cycle_started_at: state.cycle_started_at || new Date().toISOString(),
    });

    const offeredTotal = await base44.asServiceRole.entities.ChartAvailability.count({ chart_ok: true }).catch(() => null);
    const hiddenTotal = await base44.asServiceRole.entities.ChartAvailability.count({ chart_ok: false }).catch(() => null);
    const avgCalls = report.length ? calls / report.length : 1.6;
    const remaining = phase === 'discover'
      ? targets.length - offset
      : phase === 'timeframes'
        ? Math.max(0, (offeredTotal || 0) - offset)
        : 0;
    const runsLeft = remaining > 0 ? Math.ceil((remaining * avgCalls) / maxCalls) : 0;

    return Response.json({
      ok: true,
      phase,
      offset,
      stopped,
      session: { live: live.live, total: live.total },
      listed,
      tested: report.length,
      written,
      klass_backfilled: klassBackfilled,
      broker_calls: calls,
      offered: report.filter((r) => r.ok === true).length,
      hidden: report.filter((r) => r.ok === false).length,
      offered_total: offeredTotal,
      hidden_total: hiddenTotal,
      progress: {
        remaining_symbols: remaining,
        runs_left: runsLeft,
        eta_minutes: runsLeft * RUN_EVERY_MIN,
      },
      elapsed_ms: Date.now() - started,
      by_class: CLASS_ORDER.map((k) => ({ klass: k, tested: report.filter((r) => r.klass === k).length, offered: report.filter((r) => r.klass === k && r.ok).length })),
      report: report.map((r) => ({
        key: r.key, broker: r.broker, klass: r.klass, label: r.label, digits: r.digits,
        ok: r.ok, timeframes: r.timeframes, reason: r.reason, calls: r.calls,
      })),
      all_timeframes: ALL_TFS,
    });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}