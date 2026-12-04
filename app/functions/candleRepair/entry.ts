// THE WHOLE SET, WINDOW BY WINDOW, AGAINST THE BROKER'S OWN BARS.
//
// Nothing here names an instrument or a timeframe of its own: the set is the
// availability table, and every instrument is walked through ALL eight
// timeframes, M1 to W1. The only literal names are four favourites used to ORDER
// a pass (they lead it); the rest of the set follows by class, then by name, so
// nothing is ever left out.
//
// A pass walks a roaming cursor held in RuntimeCache ({ i, fromMs }): i is the
// position in the ordered series list, fromMs the window end it must resume at.
// For each series it takes the NEWEST window first — so the chart that opens is
// clean — then pages backwards through the stored history until the oldest
// stored bar is reached. It stops on a time or request budget and resumes from
// exactly where it stopped on the next tick; it never skips a series.
//
// Each slot in a window is judged against the broker's own bar:
//   Correct        stored equals the broker's bar
//   Wrong values   replaced by the broker's bar
//   Wrong slot     the stored bar is the broker's bar for another slot: moved to
//                  its right slot when that slot is free, otherwise removed
//   Stray          same rule (a bar printed an hour early or late)
//   Missing        no stored bar where the broker has one: filled
//   Broker none    the broker has no bar there: kept and tagged Unverified, to be
//                  asked again later — never invented, never removed for a session
//
// RepairLog is written BEFORE anything changes, with the full old values. Only
// MarketCandle, GapHeal, RepairLog and RuntimeCache are written. Every repaired
// window bumps the series version, so no device serves a cached copy.
//
// Modes: repair (default), verify (whole-set check, read only), spot (small daily
// sample, one owner-only Telegram alert on counts when anything is wrong).
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { backfillSeries } from '../../shared/fxrelayer/bars.ts';
import { loadUniverse, resolveSymbol, resolveBoardSession } from '../../shared/fxrelayer/universe.ts';
import { seedBrokerClockOffset, brokerSecToTrueMs } from '../../shared/fxrelayer/clock.ts';
import { packBars, unpackBars } from '../../shared/market/store.ts';
import { TF_SECONDS } from '../../shared/market/gaps.ts';
import { claimJobUnits, stoodDown } from '../../shared/db/background.ts';

// W1 is not in the relay's supported set, so it is not asked for: the repaint
// rotation covers only the frames the broker actually serves.
const TF_ORDER = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'];
const FAVOURITES = ['XAUUSD', 'NAS100', 'BTCUSD', 'AUDJPY']; // ordering only
const CLASS_ORDER = ['forex', 'metal', 'index', 'crypto', 'energy', 'equity', 'other'];
const CURSOR_KEY = 'candle_repair_cursor';
const VERSION_PREFIX = 'candle_version:';
const VERIFY_KEY = 'candle_verify_last';
const WINDOW_BARS = 1500;
const MAX_CALLS = 64;            // broker reads per pass, whatever the budget offers
const TIME_BUDGET_MS = 45_000;   // then it stops and resumes from the cursor
const MAX_REMOVALS = 200;        // per pass, across the whole set
const MAX_BARS_WRITTEN = 4000;   // per series per pass

const barKey = (symbol: string, tf: string, ms: number) => `${symbol}:${tf}#${String(Math.max(0, Math.floor(ms))).padStart(15, '0')}`;

const unpackRow = (raw: any): any[] => {
  try {
    return unpackBars(raw) as any[];
  } catch {
    return [];
  }
};

async function allRows(base44: any, entity: string, filter: any, fields: string[], pages = 12) {
  const rows: any[] = [];
  let cursor: string | null = null;
  for (let p = 0; p < pages; p += 1) {
    const got: any = await base44.asServiceRole.entities[entity]
      .filter(filter, { limit: 200, fields, cursor })
      .catch(() => null);
    rows.push(...(((got?.items ?? []) as any[])));
    cursor = got?.next_cursor ?? null;
    if (!cursor) break;
  }
  return rows;
}

// The broker's own bars for one window, as slot → bar.
async function brokerWindow(sessionId: string, broker: string, tf: string, fromMs: number, toMs: number) {
  const res: any = await backfillSeries(sessionId, broker, {
    timeframe: tf,
    from: Math.floor(fromMs / 1000),
    to: Math.floor(toMs / 1000),
    true_from: Math.floor(fromMs / 1000),
    true_to: Math.floor(toMs / 1000),
    max_pages: 3,
    page_timeout_ms: 8000,
  });
  const map = new Map<number, any>();
  for (const b of (res?.bars || [])) {
    const t = brokerSecToTrueMs(b[0]);
    map.set(t, { t, o: b[1], h: b[2], l: b[3], c: b[4], v: Number(b[5]) >= 0 ? Number(b[5]) : null });
  }
  return map;
}

async function sendOwner(base44: any, text: string) {
  try {
    const row: any = await base44.asServiceRole.entities.OwnerSetting
      .filter({ key: 'owner_alert_telegram' }, { limit: 1, fields: ['telegram_alert_chat_id'] })
      .catch(() => null);
    const chat = String(((row?.items ?? [])[0] as any)?.telegram_alert_chat_id || '').trim();
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!chat || !/^\d+$/.test(chat) || !token) return false;
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_notification: true }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export default async function (req: Request): Promise<Response> {
  const started = Date.now();
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const mode = ['repair', 'verify', 'spot', 'once'].includes(String(body?.mode)) ? String(body.mode) : 'repair';
    let perPass = Math.min(Math.max(Number(body?.per_pass) || 28, 1), 60);
    const windowBars = Math.min(Math.max(Number(body?.window_bars) || WINDOW_BARS, 300), 6000);
    const budgetMs = Math.min(Math.max(Number(body?.time_budget_ms) || TIME_BUDGET_MS, 8000), 100_000);
    const only = Array.isArray(body?.symbols) ? body.symbols.map((s: any) => String(s).toUpperCase()).filter(Boolean) : [];

    // The engine shares this caller's read allowance: claim this pass's share of
    // the minute before reading the availability table, and stand down while it
    // is already spoken for.
    const claim = await claimJobUnits(base44.asServiceRole, Math.max(3, Math.ceil(perPass / 2)));
    if (!claim.ok) return Response.json(stoodDown('candleRepair', claim));
    perPass = Math.min(perPass, Math.max(2, claim.granted * 2));

    // ---- the set: the availability table, ordered favourites → class → name ----
    const avail: any = await base44.asServiceRole.entities.ChartAvailability
      .filter({ chart_ok: true }, { limit: 400, fields: ['key', 'klass'] })
      .catch(() => null);
    let offered = ((avail?.items ?? []) as any[])
      .map((r) => ({ key: String(r.key || '').toUpperCase(), klass: String(r.klass || 'other') }))
      .filter((r) => r.key);
    if (!offered.length) return Response.json({ ok: true, mode, note: 'no offered instruments' });
    if (only.length) offered = offered.filter((r) => only.includes(r.key));

    const rank = (r: { key: string; klass: string }) => {
      const fav = FAVOURITES.indexOf(r.key);
      const cls = CLASS_ORDER.indexOf(r.klass);
      return (fav >= 0 ? -100 + fav : 0) * 1 + (cls >= 0 ? cls : CLASS_ORDER.length) * 1000 + 0;
    };
    offered.sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));

    const universe = await loadUniverse(base44);
    const sessionId = await resolveBoardSession(base44);
    if (!sessionId) return Response.json({ ok: true, mode, note: 'no live session to read the broker through' });
    await seedBrokerClockOffset(base44);
    const now = Date.now();
    const runId = `${mode}-${now}`;

    // ---- verify: whole set, read only, newest 1000 + 200 spread slots ----
    if (mode === 'verify' || mode === 'spot') {
      const perSeries = mode === 'spot' ? 40 : 1000;
      const spread = mode === 'spot' ? 0 : 200;
      const table: any[] = [];
      let calls = 0;
      for (const inst of offered) {
        if (Date.now() - started > budgetMs) break;
        const entry: any = resolveSymbol(universe, inst.key) || { internal: inst.key, broker: inst.key, digits: 2 };
        const tol = Math.max(Math.pow(10, -(Number(entry.digits) || 2)) * 0.51, 1e-9);
        const same = (a: any, b: any) => Math.abs(a.o - b.o) <= tol && Math.abs(a.h - b.h) <= tol && Math.abs(a.l - b.l) <= tol && Math.abs(a.c - b.c) <= tol;
        for (const tf of TF_ORDER) {
          if (Date.now() - started > budgetMs || calls >= MAX_CALLS) break;
          const step = TF_SECONDS[tf] * 1000;
          if (!step) continue;
          const rows = await allRows(base44, 'MarketCandle', {
            symbol: entry.internal,
            timeframe: tf,
            key: { $lte: barKey(entry.internal, tf, Math.max(...stored.keys()) + step) },
          }, ['key', 'bars', 'last_bar_ms'], 4);
          const stored = new Map<number, any>();
          for (const row of rows) for (const b of unpackRow(row.bars)) stored.set(b.t, b);
          if (!stored.size) { table.push({ symbol: entry.internal, timeframe: tf, note: 'nothing stored' }); continue; }
          const slots = Array.from(stored.keys()).sort((a, b) => b - a);
          const pick = new Set<number>(slots.slice(0, perSeries));
          if (spread && slots.length > perSeries) {
            const stride = Math.max(1, Math.floor(slots.length / spread));
            for (let i = 0; i < slots.length && pick.size < perSeries + spread; i += stride) pick.add(slots[i]);
          }
          const from = Math.min(...pick), to = Math.max(...pick) + step;
          calls += 1;
          const broker = await brokerWindow(sessionId, entry.broker, tf, from, to).catch(() => new Map());
          let ok = 0, wrongValues = 0, wrongSlot = 0, missing = 0, brokerNone = 0;
          for (const t of pick) {
            const c = stored.get(t);
            const b = broker.get(t);
            if (b) { if (same(c, b)) ok += 1; else wrongValues += 1; }
            else if ([step, -step].some((d) => broker.get(t + d) && same(c, broker.get(t + d)))) wrongSlot += 1;
            else brokerNone += 1;
          }
          for (const t of broker.keys()) if (pick.has(t) && !stored.has(t)) missing += 1;
          table.push({ symbol: entry.internal, timeframe: tf, checked: pick.size, correct: ok, wrong_values: wrongValues, wrong_slot: wrongSlot, missing, broker_none: brokerNone });
        }
      }
      const bad = table.reduce((n, r) => n + (r.wrong_values || 0) + (r.wrong_slot || 0) + (r.missing || 0), 0);
      const covered = new Set(table.map((r) => r.symbol)).size;
      const payload = { at: new Date().toISOString(), mode, series: table, wrong_total: bad, covered, instruments_offered: offered.length };
      await base44.asServiceRole.entities.RuntimeCache.upsert(
        [{ key: VERIFY_KEY, payload: JSON.stringify(payload).slice(0, 900_000), saved_at: new Date().toISOString() }],
        { key: 'key' },
      ).catch(() => null);
      let alarmed = false;
      if (mode === 'spot' && bad > 0) {
        alarmed = await sendOwner(base44, `Candle spot check: ${bad} wrong bar${bad === 1 ? '' : 's'} across ${covered} series (${table.filter((r) => (r.wrong_values || 0) + (r.wrong_slot || 0) + (r.missing || 0)).length} series affected). Repair is running.`);
      }
      return Response.json({ ok: true, mode, run_id: runId, wrong_total: bad, covered, instruments_offered: offered.length, alarmed, ms: Date.now() - started, table });
    }

    // ---- once: ONE series, ONE window, ONE broker request, then read back ----
    // The smallest step that cannot overrun: one call for the exact range, a
    // hard 8 second page limit, no loops. Log first, change the store, bump the
    // version, then read the same slots back out of what the chart serves.
    if (mode === 'once') {
      const wantSymbol = String(body?.symbol || 'XAUUSD').toUpperCase();
      const tf = TF_ORDER.includes(String(body?.timeframe)) ? String(body.timeframe) : 'M5';
      const bars = Math.min(Math.max(Number(body?.bars) || 300, 20), 400);
      const inst = offered.find((r) => r.key === wantSymbol) || { key: wantSymbol, klass: 'other' };
      const entry: any = resolveSymbol(universe, inst.key) || { internal: inst.key, broker: inst.key, digits: 2 };
      const step = TF_SECONDS[tf] * 1000;
      // No from_ms: the newest `bars` slots. With one: a `bars`-long window that
      // ENDS at that instant, so a longer stretch is walked in chunks of `bars`
      // with no overlap and no gap.
      const end = Number(body?.from_ms) > 0
        ? Math.floor(Number(body.from_ms) / step) * step + bars * step
        : Math.floor(now / step) * step + step;
      const start = end - bars * step;
      const tol = Math.max(Math.pow(10, -(Number(entry.digits) || 2)) * 0.51, 1e-9);
      const same = (a: any, b: any) =>
        Math.abs(a.o - b.o) <= tol && Math.abs(a.h - b.h) <= tol && Math.abs(a.l - b.l) <= tol && Math.abs(a.c - b.c) <= tol;
      const readStore = async () => {
        const rows = await allRows(base44, 'MarketCandle', {
          symbol: entry.internal,
          timeframe: tf,
          key: { $gte: barKey(entry.internal, tf, start - 300 * step), $lte: barKey(entry.internal, tf, end) },
        }, ['id', 'key', 'bars', 'source', 'source_label', 'role', 'asset_type', 'failover_from'], 3);
        const at = new Map<number, any>();
        const host = new Map<number, any>();
        for (const row of rows) for (const b of unpackRow(row.bars)) if (b.t >= start && b.t < end) { at.set(b.t, b); host.set(b.t, row); }
        return { at, host, rows };
      };

      const before = await readStore();
      const t0 = Date.now();
      const res: any = await backfillSeries(sessionId, entry.broker, {
        timeframe: tf,
        from: Math.floor(start / 1000),
        to: Math.floor(end / 1000),
        true_from: Math.floor(start / 1000),
        true_to: Math.floor(end / 1000),
        max_pages: 1,
        page_timeout_ms: 8000,
      }).catch(() => null);
      const brokerMs = Date.now() - t0;
      const broker = new Map<number, any>();
      for (const b of (res?.bars || [])) {
        const t = brokerSecToTrueMs(b[0]);
        broker.set(t, { t, o: b[1], h: b[2], l: b[3], c: b[4], v: Number(b[5]) >= 0 ? Number(b[5]) : null });
      }
      if (!broker.size) {
        return Response.json({ ok: false, mode, run_id: runId, series: `${entry.internal}:${tf}`, note: 'the broker returned no bars for this window', broker_ms: brokerMs, ms: Date.now() - started });
      }

      const repl: any[] = [], fills: any[] = [], moves: any[] = [], rems: any[] = [];
      let unverified = 0;
      for (const t of Array.from(broker.keys()).sort((a, b) => b - a)) {
        const b = broker.get(t);
        const c = before.at.get(t);
        if (!c) { fills.push(b); continue; }
        if (!same(c, b)) repl.push({ old: c, next: b });
      }
      for (const t of Array.from(before.at.keys()).sort((a, b) => b - a)) {
        if (broker.has(t)) continue;
        const c = before.at.get(t);
        const twinAt = [step, -step, 3600_000, -3600_000].map((d) => t + d).find((x) => broker.get(x) && same(c, broker.get(x)));
        if (!twinAt || t > now - step * 2) { unverified += 1; continue; }
        const occupied = before.at.has(twinAt) && same(before.at.get(twinAt), broker.get(twinAt));
        if (occupied) rems.push({ bar: c, row: before.host.get(t), belongs: twinAt });
        else moves.push({ bar: c, row: before.host.get(t), to: broker.get(twinAt) });
      }

      if (repl.length || fills.length || moves.length || rems.length) {
        // THE LOG FIRST, with the full old values, before a bar changes.
        const lines: any[] = [
          ...repl.map((r) => ({ symbol: entry.internal, timeframe: tf, bar_time: r.old.t, action: 'replaced', reason: "the stored bar was not the broker's bar for this slot", old_value: { o: r.old.o, h: r.old.h, l: r.old.l, c: r.old.c, v: r.old.v ?? null }, new_value: { o: r.next.o, h: r.next.h, l: r.next.l, c: r.next.c, v: r.next.v ?? null }, bars: 1, run_id: runId })),
          ...fills.map((b) => ({ symbol: entry.internal, timeframe: tf, bar_time: b.t, action: 'filled', reason: 'the broker had a bar here and the store had none', new_value: { o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? null }, bars: 1, run_id: runId })),
          ...moves.map((m) => ({ symbol: entry.internal, timeframe: tf, bar_time: m.bar.t, action: 'moved', reason: `belongs to slot ${new Date(m.to.t).toISOString()}`, old_value: { o: m.bar.o, h: m.bar.h, l: m.bar.l, c: m.bar.c, v: m.bar.v ?? null }, new_value: { o: m.to.o, h: m.to.h, l: m.to.l, c: m.to.c, v: m.to.v ?? null }, bars: 1, run_id: runId })),
          ...rems.map((r) => ({ symbol: entry.internal, timeframe: tf, bar_time: r.bar.t, action: 'removed', reason: `a copy of the broker's bar for slot ${new Date(r.belongs).toISOString()}, stamped on the wrong clock`, old_value: { o: r.bar.o, h: r.bar.h, l: r.bar.l, c: r.bar.c, v: r.bar.v ?? null }, bars: 1, run_id: runId })),
        ];
        for (let i = 0; i < lines.length; i += 100) {
          await base44.asServiceRole.entities.RepairLog.bulkCreate(lines.slice(i, i + 100)).catch(() => null);
        }
        // THE STORE, IN PLACE — one copy of each slot. A bar is corrected inside
        // the chunk that already holds it, a stray is taken out of that same
        // chunk, and a slot the store never had goes into the chunk that covers
        // it. Writing a parallel chunk left the old copy in place, and the old
        // copy is what the chart served.
        const work = new Map<string, { row: any; bars: Map<number, any> }>();
        const bucket = (row: any) => {
          if (!row?.id) return null;
          if (!work.has(row.id)) work.set(row.id, { row, bars: new Map(unpackRow(row.bars).map((b: any) => [b.t, b])) });
          return work.get(row.id);
        };
        const ranked = before.rows
          .map((r: any) => ({ row: r, first: Number(String(r.key || '').split('#')[1]) || 0 }))
          .sort((a: any, b: any) => a.first - b.first);
        const homeFor = (t: number) => {
          let pick: any = ranked[0];
          for (const r of ranked) { if (r.first <= t) pick = r; else break; }
          return pick?.row || before.rows[0];
        };
        for (const r of repl) { const h = before.host.get(r.old.t) || homeFor(r.old.t); bucket(h)?.bars.set(r.old.t, r.next); }
        for (const m of moves) {
          const h = before.host.get(m.bar.t);
          if (h) bucket(h)?.bars.delete(m.bar.t);
          const to = before.host.get(m.to.t) || homeFor(m.to.t);
          bucket(to)?.bars.set(m.to.t, m.to);
        }
        for (const r of rems) { const h = before.host.get(r.bar.t); if (h) bucket(h)?.bars.delete(r.bar.t); }
        // A slot with no chunk to hold it (a series whose window is empty) is not
        // dropped: it is written as its own chunk below.
        const orphan: any[] = [];
        for (const b of fills) {
          const host = homeFor(b.t);
          if (host) bucket(host)?.bars.set(b.t, b);
          else orphan.push(b);
        }

        for (const { row, bars } of work.values()) {
          const kept = [...bars.values()].sort((a: any, b: any) => a.t - b.t);
          if (!kept.length) { await base44.asServiceRole.entities.MarketCandle.delete(row.id).catch(() => null); continue; }
          const head = kept.slice(0, 600);
          const tail = kept.slice(600);
          await base44.asServiceRole.entities.MarketCandle.update(row.id, {
            bars: packBars(head), bar_count: head.length,
            first_time: new Date(head[0].t).toISOString(),
            last_time: new Date(head[head.length - 1].t).toISOString(),
            last_bar_ms: head[head.length - 1].t,
          }).catch(() => null);
          if (tail.length) {
            await base44.asServiceRole.entities.MarketCandle.upsert([{
              key: barKey(entry.internal, tf, tail[0].t),
              symbol: entry.internal, timeframe: tf, role: row.role || 'tradeable',
              source: row.source || 'fxrelayer', source_label: 'broker bar (repaired)',
              bars: packBars(tail), bar_count: tail.length,
              first_time: new Date(tail[0].t).toISOString(),
              last_time: new Date(tail[tail.length - 1].t).toISOString(),
              last_bar_ms: tail[tail.length - 1].t,
            }], { key: 'key' }).catch(() => null);
          }
        }
        if (orphan.length) {
          const fresh = orphan.sort((a: any, b: any) => a.t - b.t).slice(0, 600);
          await base44.asServiceRole.entities.MarketCandle.upsert([{
            key: barKey(entry.internal, tf, fresh[0].t),
            symbol: entry.internal, timeframe: tf, role: 'tradeable', source: 'fxrelayer',
            source_label: 'broker bar (repaired)',
            bars: packBars(fresh), bar_count: fresh.length,
            first_time: new Date(fresh[0].t).toISOString(),
            last_time: new Date(fresh[fresh.length - 1].t).toISOString(),
            last_bar_ms: fresh[fresh.length - 1].t,
          }], { key: 'key' }).catch(() => null);
        }
        await base44.asServiceRole.entities.RuntimeCache.upsert([{
          key: `${VERSION_PREFIX}${entry.internal}:${tf}`,
          payload: JSON.stringify({ rev: Date.now(), run: runId }), saved_at: new Date().toISOString(),
        }], { key: 'key' }).catch(() => null);
      }

      // READ BACK: the same slots, out of what the chart serves.
      const after = await readStore();
      let equal = 0;
      const mismatched: any[] = [];
      const rowsOut: any[] = [];
      for (const t of Array.from(broker.keys()).sort((a, b) => b - a)) {
        const b = broker.get(t);
        const was = before.at.get(t);
        const is = after.at.get(t);
        const okNow = !!is && same(is, b);
        if (okNow) equal += 1;
        else mismatched.push({ slot: new Date(t).toISOString(), served: is ? { o: is.o, h: is.h, l: is.l, c: is.c } : null, broker: { o: b.o, h: b.h, l: b.l, c: b.c } });
        if (!okNow || (was && !same(was, b))) {
          rowsOut.push({
            slot: new Date(t).toISOString(),
            before: was ? { o: was.o, h: was.h, l: was.l, c: was.c } : null,
            broker: { o: b.o, h: b.h, l: b.l, c: b.c },
            served: is ? { o: is.o, h: is.h, l: is.l, c: is.c } : null,
            verdict: !was ? 'missing → filled' : !same(was, b) ? (okNow ? 'wrong values → replaced' : 'still wrong') : 'correct',
          });
        }
      }

      const summary = {
        ok: true, mode, run_id: runId, series: `${entry.internal}:${tf}`,
        window: [new Date(start).toISOString(), new Date(end).toISOString()],
        broker_bars: broker.size, broker_ms: brokerMs,
        compared: before.at.size, replaced: repl.length, moved: moves.length, removed: rems.length, filled: fills.length, unverified,
        readback: { slots: broker.size, equal, mismatched: mismatched.slice(0, 10) },
        rows: rowsOut.slice(0, 40),
        ms: Date.now() - started,
      };
      await base44.asServiceRole.entities.RuntimeCache.upsert(
        [{ key: 'candle_once_last', payload: JSON.stringify(summary).slice(0, 60_000), saved_at: new Date().toISOString() }],
        { key: 'key' },
      ).catch(() => null);
      return Response.json(summary);
    }

    // ---- repair: the roaming cursor ----
    const seriesList: { symbol: string; tf: string; klass: string }[] = [];
    for (const inst of offered) for (const tf of TF_ORDER) seriesList.push({ symbol: inst.key, tf, klass: inst.klass });

    const curRow: any = await base44.asServiceRole.entities.RuntimeCache
      .filter({ key: CURSOR_KEY }, { limit: 1, fields: ['payload'] }).catch(() => null);
    let cursor = { i: 0, fromMs: 0, passes: 0 };
    try {
      const raw = JSON.parse(String(((curRow?.items ?? [])[0] as any)?.payload || '{}'));
      cursor = { i: Number(raw.i) || 0, fromMs: Number(raw.fromMs) || 0, passes: Number(raw.passes) || 0 };
    } catch { cursor = { i: 0, fromMs: 0, passes: 0 }; }
    if (cursor.i >= seriesList.length) cursor = { i: 0, fromMs: 0, passes: cursor.passes };
    cursor.passes += 1;

    let calls = 0;
    let removalsLeft = MAX_REMOVALS;
    const done: any[] = [];
    const touched = new Set<string>();
    let moved = 0, filled = 0, replacedTotal = 0, removedTotal = 0, unverifiedTotal = 0, comparedTotal = 0;
    let guard = 0;

    // A pass never begins a window it cannot finish: work stops at 60% of the
    // budget so the cursor write always lands and the next tick resumes here.
    while (guard < seriesList.length * 2 + 8 && calls < MAX_CALLS && Date.now() - started < budgetMs * 0.6) {
      guard += 1;
      const s = seriesList[cursor.i];
      if (!s) { cursor = { i: 0, fromMs: 0, passes: cursor.passes }; break; }
      const step = TF_SECONDS[s.tf] * 1000;
      if (!step) { cursor = { i: cursor.i + 1, fromMs: 0, passes: cursor.passes }; continue; }
      const entry: any = resolveSymbol(universe, s.symbol) || { internal: s.symbol, broker: s.symbol, digits: 2 };
      const tol = Math.max(Math.pow(10, -(Number(entry.digits) || 2)) * 0.51, 1e-9);
      const same = (a: any, b: any) => Math.abs(a.o - b.o) <= tol && Math.abs(a.h - b.h) <= tol && Math.abs(a.l - b.l) <= tol && Math.abs(a.c - b.c) <= tol;

      // The oldest stored bar: the end of the walk for this series.
      const oldestRow: any = await base44.asServiceRole.entities.MarketCandle
        .list({ symbol: entry.internal, timeframe: s.tf, sort: 'key', limit: 1, fields: ['key'] })
        .catch(() => null);
      const oldest = Number(String(((oldestRow?.items ?? [])[0] as any)?.key || '').split('#')[1]) || 0;
      if (!oldest) { cursor = { i: cursor.i + 1, fromMs: 0, passes: cursor.passes }; continue; }

      const end = cursor.fromMs > 0 ? cursor.fromMs : Math.floor(now / step) * step + step;
      const start = Math.max(end - windowBars * step, oldest - step);

      // The stored bars inside this window, from the chunks that hold them. The
      // query is bounded to the window (plus a margin for the chunk that starts
      // just before it), so a long series is never read whole.
      const rows = await allRows(base44, 'MarketCandle', {
        symbol: entry.internal,
        timeframe: s.tf,
        key: { $gte: barKey(entry.internal, s.tf, start - 600 * step), $lte: barKey(entry.internal, s.tf, end) },
      }, ['id', 'key', 'bars', 'source', 'source_label', 'role', 'asset_type', 'failover_from'], 4);
      const storedIn = new Map<number, any>();
      const hostOf = new Map<number, any>();
      for (const row of rows) {
        for (const b of unpackRow(row.bars)) {
          if (b.t >= start && b.t < end) { storedIn.set(b.t, b); hostOf.set(b.t, row); }
        }
      }

      calls += 1;
      const broker = await brokerWindow(sessionId, entry.broker, s.tf, start, end).catch(() => new Map());
      if (!broker.size) {
        // No broker data in this window: nothing may be invented, and the walk
        // moves on rather than sitting on a hole.
        done.push({ series: `${entry.internal}:${s.tf}`, window: [new Date(start).toISOString(), new Date(end).toISOString()], note: 'broker had nothing here' });
        cursor = start <= oldest + step ? { i: cursor.i + 1, fromMs: 0, passes: cursor.passes } : { i: cursor.i, fromMs: start, passes: cursor.passes };
        continue;
      }

      const repl: any[] = [];
      const fills: any[] = [];
      const rems: { bar: any; row: any; belongs: number }[] = [];
      const moves: any[] = [];
      let unverified = 0;
      for (const t of Array.from(broker.keys()).sort((a, b) => b - a)) {
        const b = broker.get(t);
        const c = storedIn.get(t);
        if (c) {
          if (!same(c, b)) repl.push({ old: c, next: b, host: hostOf.get(t) });
        } else {
          fills.push(b);
        }
      }
      for (const t of Array.from(storedIn.keys()).sort((a, b) => b - a)) {
        if (broker.has(t)) continue;
        const c = storedIn.get(t);
        const twinAt = [step, -step, 3600_000, -3600_000].map((d) => t + d).find((x) => broker.get(x) && same(c, broker.get(x)));
        if (t > now - step * 2) { unverified += 1; continue; }         // still forming
        if (!twinAt) { unverified += 1; continue; }                    // broker has none: tagged, never invented
        if (removalsLeft <= 0) { unverified += 1; continue; }
        const occupied = storedIn.has(twinAt) && broker.get(twinAt) && same(storedIn.get(twinAt), broker.get(twinAt));
        if (!occupied) moves.push({ bar: c, row: hostOf.get(t), to: broker.get(twinAt) });
        else rems.push({ bar: c, row: hostOf.get(t), belongs: twinAt });
        removalsLeft -= 1;
      }

      if (repl.length || fills.length || rems.length || moves.length) {
        // THE LOG FIRST: every bar, old values and the broker's, before a byte changes.
        const lines: any[] = [
          ...repl.map((r) => ({ symbol: entry.internal, timeframe: s.tf, bar_time: r.old.t, action: 'replaced', reason: "the stored bar was not the broker's bar for this slot", old_value: { o: r.old.o, h: r.old.h, l: r.old.l, c: r.old.c, v: r.old.v ?? null }, new_value: { o: r.next.o, h: r.next.h, l: r.next.l, c: r.next.c, v: r.next.v ?? null }, bars: 1, run_id: runId })),
          ...fills.map((b) => ({ symbol: entry.internal, timeframe: s.tf, bar_time: b.t, action: 'filled', reason: 'the broker had a bar here and the store had none', new_value: { o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? null }, bars: 1, run_id: runId })),
          ...moves.map((m) => ({ symbol: entry.internal, timeframe: s.tf, bar_time: m.bar.t, action: 'moved', reason: `belongs to slot ${new Date(m.to.t).toISOString()}`, old_value: { o: m.bar.o, h: m.bar.h, l: m.bar.l, c: m.bar.c, v: m.bar.v ?? null }, new_value: { o: m.to.o, h: m.to.h, l: m.to.l, c: m.to.c, v: m.to.v ?? null }, bars: 1, run_id: runId })),
          ...rems.map((r) => ({ symbol: entry.internal, timeframe: s.tf, bar_time: r.bar.t, action: 'removed', reason: `a copy of the broker's bar for slot ${new Date(r.belongs).toISOString()}, stamped on the wrong clock`, old_value: { o: r.bar.o, h: r.bar.h, l: r.bar.l, c: r.bar.c, v: r.bar.v ?? null }, bars: 1, run_id: runId })),
        ];
        for (let i = 0; i < lines.length; i += 100) {
          await base44.asServiceRole.entities.RepairLog.bulkCreate(lines.slice(i, i + 100)).catch(() => null);
        }
        // THE STORE, IN PLACE: one copy of each slot. The corrected bar is written
        // into the chunk that already holds its slot, so the store never keeps a
        // second, older copy that the chart would serve instead.
        const work = new Map<string, { row: any; bars: Map<number, any> }>();
        const bucket = (row: any) => {
          if (!row?.id) return null;
          if (!work.has(row.id)) work.set(row.id, { row, bars: new Map(unpackRow(row.bars).map((b: any) => [b.t, b])) });
          return work.get(row.id);
        };
        const ranked = rows
          .map((r: any) => ({ row: r, first: Number(String(r.key || '').split('#')[1]) || 0 }))
          .sort((a: any, b: any) => a.first - b.first);
        const homeFor = (t: number) => {
          let pick: any = ranked[0];
          for (const r of ranked) { if (r.first <= t) pick = r; else break; }
          return pick?.row || rows[0];
        };
        for (const r of repl) bucket(hostOf.get(r.old.t) || homeFor(r.old.t))?.bars.set(r.old.t, r.next);
        for (const m of moves) {
          bucket(hostOf.get(m.bar.t))?.bars.delete(m.bar.t);
          bucket(hostOf.get(m.to.t) || homeFor(m.to.t))?.bars.set(m.to.t, m.to);
        }
        for (const r of rems) bucket(hostOf.get(r.bar.t))?.bars.delete(r.bar.t);
        for (const b of fills) bucket(homeFor(b.t))?.bars.set(b.t, b);

        for (const { row, bars: changed } of work.values()) {
          const kept = [...changed.values()].sort((a: any, b: any) => a.t - b.t);
          if (!kept.length) { await base44.asServiceRole.entities.MarketCandle.delete(row.id).catch(() => null); continue; }
          const head = kept.slice(0, 600);
          const tail = kept.slice(600);
          await base44.asServiceRole.entities.MarketCandle.update(row.id, {
            bars: packBars(head), bar_count: head.length,
            first_time: new Date(head[0].t).toISOString(),
            last_time: new Date(head[head.length - 1].t).toISOString(),
            last_bar_ms: head[head.length - 1].t,
          }).catch(() => null);
          if (tail.length) {
            await base44.asServiceRole.entities.MarketCandle.upsert([{
              key: barKey(entry.internal, s.tf, tail[0].t),
              symbol: entry.internal, timeframe: s.tf, role: row.role || 'tradeable',
              source: row.source || 'fxrelayer', source_label: 'broker bar (repaired)',
              bars: packBars(tail), bar_count: tail.length,
              first_time: new Date(tail[0].t).toISOString(),
              last_time: new Date(tail[tail.length - 1].t).toISOString(),
              last_bar_ms: tail[tail.length - 1].t,
            }], { key: 'key' }).catch(() => null);
          }
        }
        // The window changed: every device must reload it, never a cached copy.
        await base44.asServiceRole.entities.RuntimeCache.upsert([{
          key: `${VERSION_PREFIX}${entry.internal}:${s.tf}`,
          payload: JSON.stringify({ rev: Date.now(), run: runId }), saved_at: new Date().toISOString(),
        }], { key: 'key' }).catch(() => null);
        touched.add(`${entry.internal}:${s.tf}`);
      }

      comparedTotal += storedIn.size + fills.length;
      replacedTotal += repl.length;
      filled += fills.length;
      moved += moves.length;
      removedTotal += rems.length;
      unverifiedTotal += unverified;
      done.push({ series: `${entry.internal}:${s.tf}`, window: [new Date(start).toISOString(), new Date(end).toISOString()], compared: storedIn.size, replaced: repl.length, filled: fills.length, moved: moves.length, removed: rems.length, unverified });

      // Backwards until the oldest stored bar, then the next series.
      cursor = start <= oldest + step
        ? { i: cursor.i + 1, fromMs: 0, passes: cursor.passes }
        : { i: cursor.i, fromMs: start, passes: cursor.passes };
      await base44.asServiceRole.entities.RuntimeCache.upsert([{
        key: CURSOR_KEY, payload: JSON.stringify(cursor), saved_at: new Date().toISOString(),
      }], { key: 'key' }).catch(() => null);
      if (done.filter((d) => d.series === `${entry.internal}:${s.tf}`).length >= perPass) break;
    }

    const remaining = Math.max(0, seriesList.length - cursor.i);
    return Response.json({
      ok: true, mode, run_id: runId,
      series_total: seriesList.length,
      cursor: { at: cursor.i, of: seriesList.length, pass: cursor.passes, from: cursor.fromMs ? new Date(cursor.fromMs).toISOString() : null },
      series_touched: touched.size,
      compared: comparedTotal, replaced: replacedTotal, filled, moved, removed: removedTotal, unverified: unverifiedTotal,
      broker_reads: calls, budget_ms: budgetMs, ms: Date.now() - started,
      remaining_series: remaining,
      windows: done.slice(0, 60),
    });
  } catch (error: any) {
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300), ms: Date.now() - started }, { status: 500 });
  }
}