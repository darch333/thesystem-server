import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';
import { loadUniverse, resolveSymbol } from '../../shared/fxrelayer/universe.ts';
import { readZone } from '../../shared/signals/zone.ts';
import { pipsFromEntry, peakTpOf, raisePeak, settleSignal } from '../../shared/tracking/highWater.ts';
import { pulseBoard } from '../../shared/signals/pulse.ts';

// The tracker: every open signal is read against the live market and moved on
// as the market moves. It runs on a schedule with nobody watching, so a signal
// keeps being followed after the desk is closed.
//
// A signal is only ever moved forwards. Nothing here can pull a level back
// off, so a stop that was hit stays hit and a target that was reached stays
// reached, whatever the market does next.

// A signal stops being watched the moment it is closed.
const OPEN_STATUSES = ['active', 'tp1_hit', 'tp2_hit', 'tp3_hit', 'tp4_hit', 'tp5_hit'];

// How far a status may travel, so it can only ever advance.
const RANK = { active: 0, tp1_hit: 1, tp2_hit: 2, tp3_hit: 3, tp4_hit: 4, tp5_hit: 5 };

// Channel wording that means a metal or a coin rather than a ticker.
const ALIASES = { GOLD: 'XAUUSD', XAU: 'XAUUSD', BITCOIN: 'BTCUSD', BTC: 'BTCUSD' };

const norm = (pair) => {
  const raw = String(pair || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return ALIASES[raw] || raw;
};

// One pip on this instrument, used to give a single-price entry a little room —
// price rarely prints an exact level, and a zone of no width would never fill.
function pipSize(pair) {
  const p = norm(pair);
  if (p === 'XAUUSD' || p === 'XAGUSD') return 0.1;
  if (p === 'BTCUSD' || p === 'ETHUSD') return 1;
  if (/JPY$/.test(p)) return 0.01;
  if (/^[A-Z]{6}$/.test(p)) return 0.0001;
  return 1;
}

// Signed pips from entry to a price, in the trade's direction — the desk's
// result measure, taken from the ONE shared rule so the tracker, the stats and
// the cards can never disagree about the same signal.
function pipsTo(signal: any, price: number): number | null {
  return pipsFromEntry(signal, price);
}

// The signal's take-profit levels that carry a price, in order.
function tpLevels(signal: any) {
  return [1, 2, 3, 4, 5]
    .map((n) => ({ n, tp: Number(signal[`tp${n}`]) }))
    .filter((l) => Number.isFinite(l.tp) && l.tp > 0);
}


// Quotes come from the broker's own feed through the stored session — the
// same shared path the charts read, so the tracker and the member never
// disagree about the market. A pair the broker does not list keeps its last
// reading.
async function fetchBrokerQuotes(base44: any, pairs: string[]) {
  const page = await base44.asServiceRole.entities.MTAccessRequest.filter(
    { status: 'approved' },
    { sort: '-session_synced_at', limit: 5 },
  );
  const record = (page?.items ?? page ?? []).find((r: any) => r.fx_session_id) || (page?.items ?? page ?? [])[0];
  if (!record) return {};
  const ensured = await ensureFxSession(base44, record, base44.asServiceRole.entities.MTAccessRequest);
  if (!ensured.ok) return {};
  const universe = await loadUniverse(base44);
  const wanted = [...new Set(pairs.map((p) => norm(p)))].filter(Boolean).slice(0, 25);
  const settled = await Promise.allSettled(
    wanted.map(async (symbol) => {
      const broker = resolveSymbol(universe, symbol)?.broker || symbol;
      const data = await fxSessionFetch(ensured.sessionId, `quote/${encodeURIComponent(broker)}`, {
        retries: 1,
        timeoutMs: 10000,
      });
      if (!data?.ok || !data?.data) return null;
      const bid = Number(data.data.bid);
      const ask = Number(data.data.ask);
      if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null;
      return [symbol, (bid + ask) / 2] as const;
    }),
  );
  const quotes: Record<string, number> = {};
  settled.forEach((s) => {
    if (s.status === 'fulfilled' && s.value) quotes[s.value[0]] = s.value[1];
  });
  return quotes;
}

// Where a signal stands against the price just read. A trade is only on once
// price has actually traded into the entry zone (or it was a market entry), so
// a limit that never filled is never reported as won or lost.
function advance(signal: any, price: number) {
  const buy = signal.direction === 'buy';
  const zone = readZone(signal.entry_min, signal.entry_max, signal.pair);
  // The fill-touch tolerance: the 2 pips the tracker has always allowed when
  // deciding a price reached a real (two-number) entry zone.
  const tol = pipSize(signal.pair) * 2;

  const market = /market|instant|now/i.test(String(signal.order_type || ''));
  const inZone = zone.ok && price >= zone.lo - tol && price <= zone.hi + tol;
  // A limit/stop is filled by price trading INTO its zone — and also by price that moved clean through the zone between two
  // reads (a fast move skips the narrow band). The previous read is the stored last_price; a first read never counts as a cross.
  const pending = /limit|stop/i.test(String(signal.order_type || ''));
  const prev = Number(signal.last_price);
  const crossed = pending && zone.ok && Number.isFinite(prev) && prev > 0
    && ((prev < zone.lo - tol && price > zone.hi + tol) || (prev > zone.hi + tol && price < zone.lo - tol));
  const entryHit = signal.entry_hit === true || market || inZone || crossed;

  const patch: any = {
    last_price: price,
    tracked_at: new Date().toISOString(),
    entry_hit: entryHit,
  };

  // Nothing is decided until the trade is actually on.
  if (!entryHit) return patch;

  // The desk's result rule: reaching a target is a win the signal can never
  // lose — a fall back into the entry zone no longer closes it at breakeven.
  // The highest target reached is the signal's high-water mark: it is raised as
  // the market moves and never lowered, whatever price does next.
  const levels = [1, 2, 3, 4, 5]
    .map((n) => ({ n, tp: Number(signal[`tp${n}`]) }))
    .filter((l) => Number.isFinite(l.tp) && l.tp > 0);
  let reached = 0;
  for (const { n, tp } of levels) {
    if (buy ? price >= tp : price <= tp) reached = n;
  }
  const peakPatch = raisePeak(signal, reached);
  const merged = { ...signal, ...peakPatch };

  // A level only counts when the signal actually carries one. A blank level
  // arrives as null, and null reads as zero — which every price is already
  // past, so an unguarded comparison would close every signal at once.
  const sl = Number(signal.stop_loss);
  if (Number.isFinite(sl) && sl > 0 && (buy ? price <= sl : price >= sl)) {
    // The stop only decides the result when no target was reached before it: a
    // signal that banked a target keeps that target's pips, and the stop is
    // recorded purely as how it finally closed.
    return { ...patch, ...peakPatch, ...settleSignal(merged, 'stop') };
  }

  if (reached >= 1) {
    // The final target closes the signal out as a win; lower targets stay on
    // the board while the trade keeps running.
    const finalTp = levels[levels.length - 1];
    if (reached >= finalTp.n) {
      return { ...patch, ...peakPatch, ...settleSignal(merged, 'tp') };
    }
    const next = `tp${reached}_hit`;
    if ((RANK[next] ?? 99) <= (RANK[signal.status] ?? 0)) return { ...patch, ...peakPatch };
    return { ...patch, ...peakPatch, status: next };
  }
  // Nothing new reached: the mark stays exactly where it is, even when price
  // has fallen back past every target the signal already banked.
  return { ...patch, ...peakPatch };
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));

    // The schedule runs with no signed-in member; anyone else calling this must
    // be an admin.
    const user = await base44.auth.me().catch(() => null);
    if (user && user.role !== 'admin') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    // The desk is a rolling 24-hour board, so the open set is small enough to
    // read and write in one pass.
    const open = await base44.asServiceRole.entities.Signal.filter(
      { status: { $in: OPEN_STATUSES } },
      { limit: 500 },
    );
    const signals = open?.items || [];
    if (!signals.length) return Response.json({ watched: 0, priced: 0, advanced: 0 });

    const pairs = [...new Set(signals.map((s) => String(s.pair || '')))];
    const quotes = await fetchBrokerQuotes(base44, pairs);

    // Fallback pricing: a pair the broker session could not quote is read
    // from its freshest stored candle — and ONLY if that candle is under ten
    // minutes old. Stale data never settles a signal; it is skipped instead.
    const FALLBACK_MAX_MS = 10 * 60 * 1000;
    const missingPairs = [...new Set(pairs.map(norm))].filter((p) => !Number.isFinite(quotes[p])).slice(0, 25);
    for (const p of missingPairs) {
      try {
        const cPage = await base44.asServiceRole.entities.MarketCandle.filter(
          { symbol: p, timeframe: { $in: ['M1', 'M5', 'M15'] }, last_bar_ms: { $gte: Date.now() - FALLBACK_MAX_MS } },
          { sort: '-last_bar_ms', limit: 1 }
        );
        const rec = (cPage?.items ?? cPage ?? [])[0];
        if (!rec) continue;
        const bars = JSON.parse(String(rec.bars || '[]'));
        const last = Array.isArray(bars) ? bars[bars.length - 1] : null;
        const close = Number(Array.isArray(last) ? last[4] : last?.close);
        if (Number.isFinite(close) && close > 0) quotes[p] = close;
      } catch {}
    }

    const updates: any[] = [];

    // Stale-skip settling: a signal with no fresh quote AND no candle under
    // ten minutes old may still be plainly finished, provable from the stored
    // candles. The guardrails:
    //  - only bars timestamped after the signal was posted are evidence;
    //  - only series stored after the broker-to-UTC clock fix may decide an
    //    outcome, so shifted bars never settle anything;
    //  - a loss needs the stop crossed, a win the final target crossed;
    //  - both crossed (mixed evidence), or an entry that never filled, is not
    //    a result — mixed signals are locked as finished_unconfirmed instead.
    const CLOCK_FIX_AT = Date.parse('2026-10-22T00:00:00Z');
    const staleSettle: Record<string, any> = {};
    const stalePairs = [...new Set(pairs.map(norm))].filter((p) => !Number.isFinite(quotes[p])).slice(0, 25);
    for (const p of stalePairs) {
      try {
        const cPage = await base44.asServiceRole.entities.MarketCandle.filter(
          { symbol: p, timeframe: { $in: ['M1', 'M5', 'M15'] } },
          { sort: '-last_bar_ms', limit: 3 }
        );
        for (const rec of cPage?.items ?? cPage ?? []) {
          if (Date.parse(rec.updated_date || '') < CLOCK_FIX_AT) continue;
          const bars = JSON.parse(String(rec.bars || '[]'));
          if (Array.isArray(bars) && bars.length) { staleSettle[p] = bars; break; }
        }
      } catch {}
    }

    // Target priority: a stop-out is never allowed to overwrite a target the
    // signal already reached. Before a loss is stamped, the pair's stored
    // candles are checked for the HIGHEST target touched after the signal posted
    // (and before the stop, where the stop was crossed) — post-fix series only,
    // bars timestamped after the signal, never in the future. The candles are
    // loaded once per pair per pass, so only signals about to lose pay for it.
    const pairBarsCache = new Map<string, any[]>();
    const barsPeakTouched = async (signal: any): Promise<number> => {
      const p = norm(signal.pair);
      if (!p) return 0;
      let all = pairBarsCache.get(p);
      if (!all) {
        all = [];
        try {
          const cPage = await base44.asServiceRole.entities.MarketCandle.filter(
            { symbol: p, timeframe: { $in: ['M1', 'M5', 'M15'] } },
            { sort: '-last_bar_ms', limit: 30 },
          );
          for (const rec of cPage?.items ?? cPage ?? []) {
            if (Date.parse(rec.updated_date || '') < CLOCK_FIX_AT) continue;
            const bars = JSON.parse(String(rec.bars || '[]'));
            for (const r of (Array.isArray(bars) ? bars : [])) {
              if (!Array.isArray(r)) continue;
              const t0 = Number(r[0]);
              const t = t0 > 1e12 ? t0 : t0 * 1000;
              const h = Number(r[2]);
              const l = Number(r[3]);
              if (Number.isFinite(t) && Number.isFinite(h) && Number.isFinite(l)) all.push({ t, h, l });
            }
          }
          all.sort((x: any, y: any) => x.t - y.t);
        } catch {}
        pairBarsCache.set(p, all);
      }
      const posted = Date.parse(signal.created_date || '');
      if (!Number.isFinite(posted)) return 0;
      if (!tpLevels(signal).length) return 0;
      const buy = signal.direction === 'buy';
      const cutoff = Date.now() + 2 * 60000;
      const rows = all.filter((r: any) => r.t >= posted && r.t <= cutoff);
      if (!rows.length) return 0;
      // Where the stop was first crossed — a target touched after the stop
      // cannot rescue a trade that was already out.
      const sl = Number(signal.stop_loss);
      let firstSl = Infinity;
      if (Number.isFinite(sl) && sl > 0) {
        const hit = rows.find((r: any) => (buy ? r.l <= sl : r.h >= sl));
        if (hit) firstSl = hit.t;
      }
      let best = 0;
      for (const { n, tp } of tpLevels(signal)) {
        const hit = rows.find((r: any) => (buy ? r.h >= tp : r.l <= tp));
        if (hit && hit.t <= firstSl) best = n;
      }
      return best;
    };

    // A member's own close resolves the signal before the market does. When a
    // copied trade is closed — by the member, or by reaching the target the
    // broker held it to — the client's realised outcome is the signal's
    // outcome, and it leaves the still-running set.
    const OUTCOME_STATUS: Record<string, string> = {
      win: 'closed_win',
      loss: 'closed_loss',
      breakeven: 'closed_breakeven',
    };
    const openIds = signals.map((s) => s.id);
    const copyPage = openIds.length
      ? await base44.asServiceRole.entities.TradeJournal.filter(
          { signal_id: { $in: openIds }, source: 'mt5' },
          { limit: 500, fields: ['signal_id', 'outcome', 'updated_date'] },
        )
      : null;
    const latestCopy = new Map<string, any>();
    for (const copy of copyPage?.items || []) {
      const prev = latestCopy.get(copy.signal_id);
      if (!prev || String(copy.updated_date || '') > String(prev.updated_date || '')) {
        latestCopy.set(copy.signal_id, copy);
      }
    }

    for (const signal of signals) {
      // Past the 24-hour board window: expired. It stays visible, locked for
      // everyone under its own badge, and is never counted as a win or loss.
      if (Date.parse(signal.created_date) < Date.now() - 24 * 60 * 60 * 1000) {
        // Off the board window: a signal that reached a target expires as the
        // win it earned; only a target-less one expires with no result.
        updates.push({ id: signal.id, ...settleSignal(signal, 'expired') });
        continue;
      }
      const copyOutcome = latestCopy.get(signal.id)?.outcome;
      const clientStatus = copyOutcome ? OUTCOME_STATUS[copyOutcome] : null;
      if (clientStatus && clientStatus !== signal.status) {
        // A signal that already reached a target is a win whatever the member's
        // own copy did afterwards — a copied loss or breakeven close can never
        // demote it. Its pips come from the high-water mark, not from the close.
        if (peakTpOf(signal) >= 1) {
          updates.push({ id: signal.id, ...settleSignal(signal, 'client') });
        } else {
          const patch: any = { id: signal.id, status: clientStatus, closed_by: 'client' };
          if (clientStatus === 'closed_loss') {
            const pips = pipsTo(signal, Number(signal.stop_loss));
            if (pips != null) patch.result_pips = pips;
          } else if (clientStatus === 'closed_breakeven') {
            patch.result_pips = 0;
          }
          updates.push(patch);
        }
        continue;
      }
      if (clientStatus) continue;

      const price = quotes[norm(signal.pair)];
      if (!Number.isFinite(price)) {
        // The stale-skip branch: nothing fresh for this pair. The stored
        // candles may still prove the signal plainly finished.
        const rawBars = staleSettle[norm(signal.pair)];
        if (!rawBars) continue;
        const posted = Date.parse(signal.created_date || '');
        if (!Number.isFinite(posted)) continue;

        const buy = signal.direction === 'buy';
        const market = /market|instant|now/i.test(String(signal.order_type || ''));
        // A signal that has already touched TP1 is governed by the desk's
        // breakeven rule and stays with live tracking — candles don't settle it.
        if ((RANK[signal.status] ?? 0) >= 1) continue;

        const zone = readZone(signal.entry_min, signal.entry_max, signal.pair);
        if (!zone.ok) continue;
        const a = zone.lo;
        const b = zone.hi;
        const tol = pipSize(signal.pair) * 2;
        const sl = Number(signal.stop_loss);
        const levels = [1, 2, 3, 4, 5].map((n) => Number(signal[`tp${n}`])).filter((v) => Number.isFinite(v) && v > 0);
        const finalTp = levels.length ? levels[levels.length - 1] : null;

        // Evidence only: post-fix bars, timestamped after the signal posted,
        // never stamped in the future.
        const bars = rawBars
          .map((r: any) => {
            if (!Array.isArray(r)) return null;
            const t0 = Number(r[0]);
            const t = t0 > 1e12 ? t0 : t0 * 1000;
            return { t, h: Number(r[2]), l: Number(r[3]) };
          })
          .filter((r: any) => r && Number.isFinite(r.t) && Number.isFinite(r.h) && Number.isFinite(r.l)
            && r.t >= posted && r.t <= Date.now() + 2 * 60000)
          .sort((x: any, y: any) => x.t - y.t);
        if (!bars.length) continue; // no post-fix evidence at all — leave it alone

        // A trade that never went on decides nothing: a limit that never
        // filled cannot lose, whatever the candles did around it.
        let entered = market || signal.entry_hit === true;
        if (!entered) {
          for (const r of bars) {
            if (r.l <= b + tol && r.h >= a - tol) { entered = true; break; }
          }
        }
        if (!entered) continue;

        // Where the stop was first crossed, if at all.
        const slHit = sl > 0 ? (bars.find((r: any) => (buy ? r.l <= sl : r.h >= sl)) as any) : null;
        const firstSl = slHit ? slHit.t : Infinity;
        // The highest target the candles show was touched before the stop. A
        // target reached before the stop is banked and can never be overwritten
        // by the stop that came after it.
        let candlePeak = 0;
        let sameBarAsStop = false;
        for (const { n, tp } of tpLevels(signal)) {
          const hit = bars.find((r: any) => (buy ? r.h >= tp : r.l <= tp)) as any;
          if (!hit) continue;
          if (hit.t < firstSl) candlePeak = n;
          else if (hit.t === firstSl) sameBarAsStop = true;
        }
        const merged = { ...signal, ...raisePeak(signal, candlePeak) };
        const peak = peakTpOf(merged);

        if (firstSl !== Infinity) {
          // The trade is out at the stop: it settles as the win it earned, or
          // as a loss when no target was ever reached.
          if (peak >= 1) {
            updates.push({ id: signal.id, ...settleSignal(merged, 'stop') });
          } else if (sameBarAsStop) {
            // Mixed evidence: a target and the stop inside the same bar, so the
            // candles cannot say which came first — locked unconfirmed.
            updates.push({ id: signal.id, status: 'finished_unconfirmed' });
          } else {
            updates.push({ id: signal.id, ...settleSignal(merged, 'stop') });
          }
        } else {
          // No stop: the signal is finished only when its final target was
          // crossed. A lower target alone leaves it running and only raises the
          // high-water mark.
          const finalN = (() => { for (let n = 5; n >= 1; n--) if (Number(signal[`tp${n}`]) > 0) return n; return 0; })();
          const finalPrice = finalN ? Number(signal[`tp${finalN}`]) : null;
          const finalHit = finalPrice != null && finalPrice > 0 && bars.some((r: any) => (buy ? r.h >= finalPrice : r.l <= finalPrice));
          if (finalHit) {
            updates.push({ id: signal.id, ...settleSignal({ ...merged, ...raisePeak(merged, finalN) }, 'tp') });
          } else if (candlePeak >= 1) {
            updates.push({ id: signal.id, ...raisePeak(signal, candlePeak) });
          }
        }
        continue;
      }
      const patch = advance(signal, price);
      if (patch.status === 'closed_loss') {
        // Before a loss is stamped: if the candles show a target was touched
        // since posting (before the stop), that target wins — a later stop-out
        // never overwrites it. The pips run from entry to the highest target
        // the signal actually reached.
        const touched = await barsPeakTouched(signal);
        const highest = Math.max(peakTpOf(signal), touched);
        if (highest >= 1) {
          Object.assign(patch, settleSignal({ ...signal, ...raisePeak(signal, highest) }, 'stop'));
        }
      }
      if (patch.status === signal.status) delete patch.status;
      updates.push({ id: signal.id, ...patch });
    }

    if (body?.dryRun) {
      return Response.json({
        dryRun: true,
        watched: signals.length,
        priced: updates.length,
        advanced: updates.filter((u) => u.status).length,
        quotes: Object.keys(quotes),
        sample: updates.filter((u) => u.status).slice(0, 25).map((u) => ({ id: u.id, status: u.status })),
      });
    }

    if (updates.length) {
      await base44.asServiceRole.entities.Signal.bulkUpdate(updates);
      // Statuses and locks moved: every open desk redraws now, so a lock or a
      // closed signal shows as it happened rather than on the next poll.
      await pulseBoard(base44.asServiceRole, 'tracked');
    }

    return Response.json({
      watched: signals.length,
      priced: updates.length,
      advanced: updates.filter((u) => u.status).length,
      quotes: Object.keys(quotes),
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}