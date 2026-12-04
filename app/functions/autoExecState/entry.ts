import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { controlDenied, savedMeta, resolveCredentials } from '../../shared/autoexec/account.ts';
import { accountGuard } from '../../shared/autoexec/broker.ts';
import { LOT_SIZE, STREAM_FALLBACK_POLL_MS } from '../../shared/autoexec/config.ts';
import { ensureSetting } from '../../shared/autoexec/store.ts';
import { EVENT_KEY, readEvent } from '../../shared/autoexec/events.ts';
import { dublinDayKey } from '../../shared/autoexec/dailyStop.ts';
import { readAlertHistory } from '../../shared/autoexec/alerts.ts';
import { readStreamHealth } from '../../shared/autoexec/health.ts';
import { statsDayRange } from '../../shared/tracking/deskStats.ts';

// What the owner's auto-execution panel reads: the switch, whether the details
// are saved (never their values), whether the account is safe to use, the
// dedicated session, the real cadence, how many signals are waiting right now,
// when the last check ran, and the log.
//
// Owner only. Anyone else — another admin or a group admin included — gets a
// 403 and no data at all.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const svc = base44.asServiceRole;
    if (await controlDenied(svc, user)) {
      return Response.json({ error: 'Auto execution is not available on this account.' }, { status: 403 });
    }

    const setting = await ensureSetting(svc);
    const credentials = await resolveCredentials(svc);
    const meta = await savedMeta(svc);
    const guard = credentials.ok
      ? await accountGuard(svc, credentials.login)
      : { ok: false, error: null };

    const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

    let log: any[] = [];
    let waiting = 0;
    try {
      const page = await svc.entities.AutoExecOrder.list({ sort: '-created_date', limit: 20 });
      const rows = rowsOf(page);
      log = rows.map((r) => ({
        id: r.id,
        at: r.processed_at || r.created_date || null,
        posted_at: r.signal_created_at || null,
        pair: r.pair,
        direction: r.direction,
        status: r.status,
        reason: r.reason,
        entry_price: r.entry_price ?? null,
        stop_loss: r.stop_loss ?? null,
        tp1: r.tp1 ?? null,
        tp2: r.tp2 ?? null,
        legs: Array.isArray(r.legs) ? r.legs : [],
        leg_a_ticket: r.leg_a_ticket || null,
        leg_b_ticket: r.leg_b_ticket || null,
        half_filled: r.half_filled === true,
        urgent_unprotected: r.urgent_unprotected === true,
        urgent_note: r.urgent_note || null,
        breakeven_status: r.breakeven_status || null,
        breakeven_price: r.breakeven_price ?? null,
        breakeven_at: r.breakeven_at || null,
        breakeven_note: r.breakeven_note || null,
      }));
    } catch {
      log = [];
    }
    try {
      const page = await svc.entities.AutoExecOrder.filter({ status: 'waiting' }, { limit: 50, sort: '-created_date' });
      waiting = rowsOf(page).length;
    } catch {
      waiting = 0;
    }

    // ── Signals today, and what became of each one ───────────────────────────
    // The owner's at-a-glance proof that nothing was missed: every signal the
    // desk posted today, the one outcome the engine gave it, and how long after
    // it landed that happened. A signal with no row at all is listed as exactly
    // that, so an unseen signal can never hide behind a tidy log.
    const day = statsDayRange();
    const dayStartIso = new Date(day.startMs).toISOString();
    const dayEndIso = new Date(day.endMs).toISOString();
    const stamp = (v: any) => {
      const t = Date.parse(String(v || ''));
      return Number.isFinite(t) ? t : null;
    };
    const zoneOf = (a: any, b: any) => {
      const x = Number(a);
      const y = Number(b);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x <= 0 || y <= 0) return { lo: null, hi: null };
      return { lo: Math.min(x, y), hi: Math.max(x, y) };
    };

    // The channel each signal arrived from, by the name the owner gave it, so the
    // list says WHICH channel posted a signal — the count per channel below is
    // then answerable without reading records by hand.
    let channelNames: Map<string, string> = new Map();
    try {
      channelNames = new Map(
        rowsOf(await svc.entities.SignalChannel.filter({}, { limit: 50 })).map((c: any) => [
          String(c.chat_id || ''),
          String(c.name || ''),
        ]),
      );
    } catch {
      channelNames = new Map();
    }
    const labelOf = (chat: any) => String(channelNames.get(String(chat || '')) || '');

    let signalsToday: any[] = [];
    let channelCounts: any[] = [];
    let counts = { received: 0, taken: 0, skipped: 0, failed: 0, missed: 0, waiting: 0, unmapped: 0, unseen: 0 };
    try {
      const [orderPage, signalPage] = await Promise.all([
        svc.entities.AutoExecOrder.filter(
          { created_date: { $gte: dayStartIso, $lt: dayEndIso } },
          { sort: '-created_date', limit: 100 },
        ),
        svc.entities.Signal.filter({ created_date: { $gte: dayStartIso, $lt: dayEndIso } }, { limit: 100 }),
      ]);
      const ordersToday = rowsOf(orderPage);
      const posted = rowsOf(signalPage);
      const rowFor = new Map();
      for (const r of ordersToday) {
        const key = String(r.signal_id || '');
        if (key && !rowFor.has(key)) rowFor.set(key, r);
      }
      const postedIds = new Set(posted.map((s: any) => String(s.id)));

      const line = (base: any, row: any) => {
        const at = stamp(base.created_date);
        const seen = row ? stamp(row.created_date) : null;
        const done = row ? stamp(row.processed_at) : null;
        const z = zoneOf(base.entry_min, base.entry_max);
        return {
          id: String(base.id),
          posted_at: base.created_date || null,
          channel: labelOf(base.channel),
          pair: String(base.pair || '').toUpperCase(),
          direction: base.direction || '',
          zone_lo: row?.zone_lo ?? z.lo,
          zone_hi: row?.zone_hi ?? z.hi,
          status: row ? String(row.status || '') : 'unseen',
          reason: row
            ? String(row.reason || '')
            : 'No outcome at all yet — the sweep picks it up within 60 seconds.',
          seen_ms: at != null && seen != null ? Math.max(0, seen - at) : null,
          entry_ms: at != null && done != null ? Math.max(0, done - at) : null,
          outcome_at: row?.processed_at || row?.created_date || null,
        };
      };

      signalsToday = posted.map((s: any) => line(s, rowFor.get(String(s.id)) || null));
      // A signal posted before midnight but acted on today still belongs on the
      // list: it is a signal the engine handled today and its outcome must show.
      for (const r of ordersToday) {
        const sid = String(r.signal_id || '');
        if (!sid || postedIds.has(sid)) continue;
        signalsToday.push({
          ...line({ id: sid, created_date: r.signal_created_at, pair: r.pair, direction: r.direction, entry_min: r.zone_lo, entry_max: r.zone_hi }, r),
        });
      }
      signalsToday.sort((a: any, b: any) => String(b.posted_at || '').localeCompare(String(a.posted_at || '')));
      signalsToday = signalsToday.slice(0, 60);

      for (const s of signalsToday) {
        counts.received += 1;
        if (s.status === 'sent') counts.taken += 1;
        else if (s.status === 'skipped') counts.skipped += 1;
        else if (s.status === 'failed') counts.failed += 1;
        else if (s.status === 'missed') counts.missed += 1;
        else if (s.status === 'waiting') counts.waiting += 1;
        else if (s.status === 'unseen') counts.unseen += 1;
        if (s.status === 'skipped' && /not mapped/i.test(String(s.reason || ''))) counts.unmapped += 1;
      }

      // The same counts, split by channel: received, taken, waiting, skipped,
      // missed, failed. A signal with no named channel is listed as "unknown"
      // rather than dropped, so the totals always add up.
      const perChannel = new Map<string, any>();
      for (const s of signalsToday) {
        const name = s.channel || 'unknown';
        const row = perChannel.get(name) || {
          channel: name, received: 0, taken: 0, waiting: 0, skipped: 0, missed: 0, failed: 0, unseen: 0,
        };
        row.received += 1;
        if (s.status === 'sent') row.taken += 1;
        else if (s.status === 'waiting') row.waiting += 1;
        else if (s.status === 'skipped') row.skipped += 1;
        else if (s.status === 'missed') row.missed += 1;
        else if (s.status === 'failed') row.failed += 1;
        else if (s.status === 'unseen') row.unseen += 1;
        perChannel.set(name, row);
      }
      channelCounts = [...perChannel.values()].sort((a, b) => b.received - a.received);
    } catch {
      signalsToday = [];
      channelCounts = [];
    }

    // ── Engine health ────────────────────────────────────────────────────────
    // The live feed's own state, the last passes and how long they took, the
    // last five signals from saved to both orders confirmed, and the catch rate
    // over the last 24 hours. Read only: nothing here changes a decision.
    const stream = await readStreamHealth(svc);
    let passes: any[] = [];
    try {
      passes = rowsOf(await svc.entities.EnginePassLog.list({ sort: '-created_date', limit: 12 }));
    } catch {
      passes = [];
    }
    const delayOf = (row: any) => {
      const a = Date.parse(String(row?.posted_at || ''));
      const b = Date.parse(String(row?.at || ''));
      return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, b - a) : null;
    };
    const lastFiveDelays = log
      .filter((r: any) => r.status === 'sent')
      .map(delayOf)
      .filter((n: any) => n != null)
      .slice(0, 5);

    let last24 = { posted: 0, taken: 0, missed_tp1: 0, missed_engine: 0, waiting: 0, skipped: 0, failed: 0, unseen: 0 };
    try {
      const since24 = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const [orderPage24, signalPage24] = await Promise.all([
        svc.entities.AutoExecOrder.filter({ created_date: { $gte: since24 } }, { sort: '-created_date', limit: 200 }),
        svc.entities.Signal.filter({ created_date: { $gte: since24 } }, { sort: '-created_date', limit: 200 }),
      ]);
      const bySignal = new Map<string, any>();
      for (const r of rowsOf(orderPage24)) {
        const key = String(r.signal_id || '');
        if (key && !bySignal.has(key)) bySignal.set(key, r);
      }
      for (const s of rowsOf(signalPage24)) {
        last24.posted += 1;
        const row = bySignal.get(String(s.id));
        const status = String(row?.status || '');
        const why = String(row?.reason || '');
        if (!row) last24.unseen += 1;
        else if (status === 'sent') last24.taken += 1;
        else if (status === 'waiting') last24.waiting += 1;
        else if (status === 'skipped') last24.skipped += 1;
        else if (status === 'failed') last24.failed += 1;
        else if (status === 'missed') {
          // Already past its own first target when the engine first looked:
          // nothing could have taken it, and it is separated from a real miss.
          if (/TP1 has already|no longer live|stop loss has already/i.test(why)) last24.missed_tp1 += 1;
          else last24.missed_engine += 1;
        } else last24.unseen += 1;
      }
    } catch {
      /* the panel shows the figures it could read */
    }
    const catchBase = last24.taken + last24.missed_engine;
    const lastPass = passes[0] || null;

    const alerts = (await readAlertHistory(svc, 12)).map((r: any) => ({
      at: r.created_date || null,
      type: r.reason || '',
      title: r.old_value?.title || '',
      body: r.old_value?.body || '',
      urgent: r.old_value?.urgent === true,
    }));

    return Response.json({
      state: String(setting?.state || 'off'),
      // The owner's two channel switches. ON unless the stored row says exactly
      // false, so a row written before they existed reads as ON.
      channels: {
        session_trades: setting?.session_trades_on !== false,
        gold_scalps: setting?.gold_scalps_on !== false,
      },
      can_go_live: Boolean(credentials.ok && guard.ok),
      // Presence and provenance only. Never a login, a password or a server.
      details: {
        saved: Boolean(credentials.ok),
        source: credentials.source,
        saved_at: meta.saved_at,
        saved_by: meta.saved_by,
      },
      account: {
        ok: Boolean(guard.ok),
        message: credentials.ok
          ? (guard.error || 'Account details are set.')
          : 'Missing — the dedicated account details have not been provided yet.',
      },
      limits: {
        lot_size: LOT_SIZE,
        max_signal_age_minutes: Number(setting?.max_signal_age_minutes) || 30,
        max_spread_pct: Number(setting?.max_spread_pct) || 20,
        max_open_positions: Number(setting?.max_open_positions) || 30,
        daily_loss_limit_pct: Number(setting?.daily_loss_limit_pct) || 5,
        min_free_margin: Number(setting?.min_free_margin) || 150,
        breakeven_buffer_points: Number(setting?.breakeven_buffer_points) || 0,
        day_start_balance: setting?.day_start_balance ?? null,
      },
      session: {
        open: Boolean(setting?.session_id),
        verified_at: setting?.session_verified_at || null,
        error: setting?.session_error || null,
      },
      // The daily -5% stop, as it stands: on until midnight Irish time, with the
      // loss that fired it. Read from the persistent halt row, so the panel shows
      // exactly the same thing after a restart or a redeploy.
      halt: await (async () => {
        const row = await readEvent(svc, EVENT_KEY.halt).catch(() => null);
        if (!row || String(row.status) !== 'on') return { on: false };
        if (String(row.day || '') !== dublinDayKey()) return { on: false, expired_day: row.day || null };
        return { on: true, day: row.day || null, loss_pct: row.loss_pct ?? null, at: row.at || null };
      })(),
      // The day's own cash movements, as the last read saw them. A withdrawal is
      // not a loss, so the daily stop leaves these out of its figure — shown here
      // so the number it judges on can always be checked against the account.
      day_cash: {
        day: setting?.day_cash_day || null,
        deposits: Number(setting?.day_cash_deposits) || 0,
        withdrawals: Number(setting?.day_cash_withdrawals) || 0,
        net: Number(setting?.day_cash_net) || 0,
        at: setting?.day_cash_at || null,
      },
      // The real cadence, in the words the panel shows: a live price stream,
      // with a direct read of the price every 2 seconds as its fallback.
      cadence: {
        mode: 'stream',
        fallback_seconds: Math.round(STREAM_FALLBACK_POLL_MS / 1000),
        signal_reaction: 'the moment a signal lands',
        note: 'A new signal is acted on within a second of landing. While a signal waits for its zone the engine holds a live price stream on its own account and enters on the update that takes the price into the zone. If the stream goes quiet for more than five seconds it reads the price itself every two seconds until the stream returns.',
      },
      waiting,
      health: {
        stream: {
          connected: stream.connected,
          since: stream.since ? new Date(stream.since).toISOString() : null,
          last_price_at: stream.last_price_ts ? new Date(stream.last_price_ts).toISOString() : null,
          symbols: stream.symbols,
        },
        last_pass_at: lastPass?.at || lastPass?.created_date || null,
        last_pass_ms: lastPass ? Number(lastPass.ms) || null : null,
        last_pass_trigger: lastPass?.trigger || null,
        last_pass_ok: lastPass ? lastPass.ok !== false : null,
        last_pass_error: lastPass?.error || null,
        slow_passes: passes.filter((p: any) => p.slow === true).length,
        passes: passes.map((p: any) => ({
          at: p.at || p.created_date || null,
          trigger: p.trigger || null,
          ms: Number(p.ms) || null,
          ok: p.ok !== false,
          error: p.error || null,
          sent: Number(p.sent) || 0,
          waiting: Number(p.waiting) || 0,
          slow: p.slow === true,
        })),
        last_five_delays_ms: lastFiveDelays,
        last_24h: last24,
        catch_pct: catchBase > 0 ? Math.round((last24.taken / catchBase) * 100) : null,
      },
      day: { key: day.key, start: dayStartIso, end: dayEndIso },
      signals_today: signalsToday,
      today_counts: counts,
      channel_counts: channelCounts,
      last_check_at: setting?.last_check_at || setting?.last_run_at || null,
      last_run_at: setting?.last_run_at || null,
      last_result: setting?.last_result || null,
      last_error: setting?.last_error || null,
      log,
      alerts,
    });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not read auto execution' }, { status: 500 });
  }
}