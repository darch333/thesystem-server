import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { sessionForRead } from '../../shared/ib/readSession.ts';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { LIVE_TESTING_LABEL } from '../../shared/fxrelayer/proxyPools.ts';
import { claimJobUnits, stoodDown } from '../../shared/db/background.ts';

// ── The session keeper ──────────────────────────────────────────────────────
//
// FXRelayer drops a session after roughly ten minutes of silence, and nothing
// was touching members' sessions between swipes — so by the time a member
// swiped, their stored id was usually a corpse and the order came back 404.
//
// This job touches the eligible members' sessions every five minutes so that
// when someone swipes, their session is already live.
//
// WHAT A KEEPALIVE CALL IS. /capabilities documents no keepalive endpoint, no
// idle timeout and no concurrent-session limit, so the cheapest call that
// proves a session is alive is used: one account read on the stored id
// (GET /sessions/{id}/account) — the same call the read resolver already
// probes with. That it RESETS the relay's idle timer is UNPROVEN; it is the
// best available evidence that the session is live, and a dead one is renewed.
//
// NOTHING HERE OPENS A SESSION ITSELF. The existing resolver decides — probe
// the stored id, adopt a live one, and only then renew through the existing
// ensureFxSession path (stored password, pinned proxy), which is what the read
// and swipe paths already use. Its own safety checks still apply: never the
// engine's session, never while the engine holds an open pair, never while a
// member's order is in flight.
//
// WHAT IT MUST NEVER TOUCH: the auto-execution engine's account and session,
// the engine's open pairs, LIVE TESTING, and any account whose last error says
// its credentials are wrong (that member has to act, not this job).
//
// ONE SUMMARY ROW, OVERWRITTEN. No log row per run: the counts, the failure
// reasons and the backoff map all live in the single RuntimeCache row
// `keeper:last`, so the job costs one row and the owner has one place to look.

const KEY = 'keeper:last';

// No concurrent-session limit is documented, so 30 is ASSUMED and the keeper
// stops 3 short of it — room for the engine, LIVE TESTING and the desk.
const ASSUMED_RELAY_CAP = 30;
const KEEPER_CAP = ASSUMED_RELAY_CAP - 3;

const CONCURRENCY = 4;
const MAX_RENEWALS = 5;
const BUDGET_MS = 90_000;

// A live probe is only written down when the stored stamp is older than this,
// so a member already warm costs no write at all.
const STAMP_AFTER_MS = 4 * 60 * 1000;

const BACKOFF_SOFT_MS = 10 * 60 * 1000;
const BACKOFF_HARD_MS = 60 * 60 * 1000;
const HARD_AFTER = 3;
const MAX_BACKOFF_ROWS = 200;

const ACTIVE_MS = 24 * 60 * 60 * 1000;

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);
const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const iso = (ms: number) => new Date(ms).toISOString();
const ageOf = (stamp: any) => {
  const t = stamp ? new Date(stamp).getTime() : 0;
  return Number.isFinite(t) && t > 0 ? t : 0;
};

// The member has to act — retrying cannot fix a refused login.
const CREDENTIALS_ISSUE =
  /invalid|unauthori[sz]ed|authori[sz]ation\s*fail|auth(entication)?\s*fail|wrong\s+password|login\s*fail|credential/i;

// A status that says nothing about the account itself. Never read as
// "not connected", and never retried inside the same run.
const isNoAnswer = (status: number) =>
  status === 0 || status === 429 || status === 422 || status === 500 || status === 502 || status === 503 || status === 504;

export default async function (req: Request): Promise<Response> {
  const started = Date.now();
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const svc = base44.asServiceRole;

    // Background work asks for its share of the minute before digging, so the
    // engine's reads are never made to queue behind the keeper. 5 units ≈ 10
    // reads, which is this run's read count.
    const claim = await claimJobUnits(svc, 5);
    if (!claim.ok) return Response.json(stoodDown('session_keeper', claim));

    // The one summary row: it also carries the per-account backoff map, so the
    // job needs no second row to remember who to leave alone.
    const prevRow = rowsOf(
      await svc.entities.RuntimeCache.filter({ key: KEY }, { limit: 1 }).catch(() => ({ items: [] })),
    )[0] || null;
    let prev: any = {};
    try { prev = JSON.parse(String(prevRow?.payload || '{}')) || {}; } catch { prev = {}; }
    const backoffIn: Record<string, any> = prev?.backoff && typeof prev.backoff === 'object' ? prev.backoff : {};

    const since24 = iso(Date.now() - ACTIVE_MS);

    // Seven reads, in parallel, once per run. The account list is ONE read.
    const [accPage, swipePage, copyPage, userPage, flightPage, enginePage, openPage] = await Promise.all([
      svc.entities.FxAccount.filter({}, { limit: 200, sort: '-updated_date' }).catch(() => ({ items: [] })),
      svc.entities.AutoCopyOrder.filter({ created_date: { $gte: since24 } }, { limit: 300 }).catch(() => ({ items: [] })),
      svc.entities.AutoCopyAccount.filter({}, { limit: 200 }).catch(() => ({ items: [] })),
      svc.entities.User.filter({}, '-last_active_at', 200, 0).catch(() => []),
      svc.entities.AutoCopyOrder
        .filter({ status: { $in: ['queued', 'sent'] }, closed_at: { $exists: false } }, { limit: 200 })
        .catch(() => ({ items: [] })),
      svc.entities.AutoExecSetting.filter({ key: 'autoexec' }, { limit: 1 }).catch(() => ({ items: [] })),
      svc.entities.AutoExecOrder
        .filter({ status: 'sent', closed_at: { $exists: false } }, { limit: 50 })
        .catch(() => ({ items: [] })),
    ]);

    const engine = rowsOf(enginePage)[0] || null;
    const engineSessionId = str(engine?.session_id);
    const engineOpen = rowsOf(openPage).length;

    // A member with an order still in flight is left completely alone.
    const inFlight = new Set(
      rowsOf(flightPage).map((o: any) => str(o.owner_user_id)).filter(Boolean),
    );

    // Recently active members get the scarce warm slots first.
    const swiped = new Set(rowsOf(swipePage).map((o: any) => str(o.owner_user_id)).filter(Boolean));
    const copyOn = new Set(rowsOf(copyPage).map((a: any) => str(a.owner_user_id)).filter(Boolean));
    const desk = new Set(
      (Array.isArray(userPage) ? userPage : rowsOf(userPage))
        .filter((u: any) => ageOf(u?.last_active_at) >= Date.now() - ACTIVE_MS)
        .map((u: any) => str(u.id))
        .filter(Boolean),
    );

    // ── Who may be kept warm ────────────────────────────────────────────────
    const pool = rowsOf(accPage).filter((a: any) => {
      if (!a?.id || !a?.fx_session_id) return false;
      if (!a?.mt5_password) return false;
      // connected, or previously connected (an error row is still a member we
      // want back — just not one whose credentials were refused).
      if (a.status !== 'connected' && a.status !== 'error') return false;
      if (a.status === 'blocked') return false;
      if (str(a.label) === LIVE_TESTING_LABEL) return false;
      if (engineSessionId && str(a.fx_session_id) === engineSessionId) return false;
      if (CREDENTIALS_ISSUE.test(str(a.session_error).replace(/proxy or broker connection\/authentication failed/gi, ''))) return false;
      if (inFlight.has(str(a.owner_user_id))) return false;
      return true;
    });

    // Priority: recent activity first, then least recently verified.
    const rank = (a: any) => {
      const owner = str(a.owner_user_id);
      const active = swiped.has(owner) || copyOn.has(owner) || desk.has(owner);
      return { active: active ? 0 : 1, stamp: ageOf(a.session_verified_at) };
    };
    pool.sort((x: any, y: any) => {
      const rx = rank(x);
      const ry = rank(y);
      if (rx.active !== ry.active) return rx.active - ry.active;
      return rx.stamp - ry.stamp;
    });

    const queue = pool.slice(0, KEEPER_CAP);
    const notReached = Math.max(0, pool.length - queue.length);

    let checked = 0;
    let alive = 0;
    let renewed = 0;
    let skipped = 0;
    let failed = 0;
    let renewalsUsed = 0;
    const reasons: Record<string, number> = {};
    const bump = (k: string) => { reasons[k] = (reasons[k] || 0) + 1; };
    const backoffOut: Record<string, any> = {};

    const runOne = async (a: any) => {
      const id = str(a.id);
      const held = backoffIn[id];
      if (held && Number(held.until) > Date.now()) {
        backoffOut[id] = held;
        skipped += 1;
        bump('backing_off');
        return;
      }

      checked += 1;
      const sid = str(a.fx_session_id);
      const owner = str(a.owner_user_id) || str(a.created_by_id) || id;

      let res: any;
      try {
        res = await sessionForRead(
          base44,
          svc,
          {
            userId: owner,
            session: { sessionId: sid, ids: [sid], account: a },
            engineSessionId,
            engineOpen,
            force: true,
          },
          {
            // The renewal budget is spent here, before the existing path runs,
            // so a run can never open more than its allowance.
            renew: async (b: any, request: any, entity: any, opts: any) => {
              if (renewalsUsed >= MAX_RENEWALS || Date.now() - started > BUDGET_MS) {
                return { ok: false, status: 0, error: 'This run has no renewal budget left.' };
              }
              renewalsUsed += 1;
              return ensureFxSession(b, request, entity, opts);
            },
          },
        );
      } catch {
        res = { ok: false, status: 0, retry: 'temporarily_unavailable' };
      }

      if (res?.ok) {
        if (res.how === 'renewed') renewed += 1;
        else alive += 1;

        // A live session is written down only when the stored stamp is stale.
        // Nothing is written for a session already stamped inside the window.
        if (res.how === 'kept') {
          const stamp = ageOf(a.session_verified_at);
          if (!stamp || Date.now() - stamp > STAMP_AFTER_MS) {
            await svc.entities.FxAccount
              .update(id, { session_verified_at: iso(Date.now()) })
              .catch(() => null);
          }
        }
        return;
      }

      const retry = str(res?.retry);
      const status = Number(res?.status) || 0;

      // Not the account's fault, and nothing to back off from: the resolver
      // stood down for a safety rule.
      if (retry === 'engine' || retry === 'engine_open' || retry === 'order_in_flight' || retry === 'no_account') {
        skipped += 1;
        bump(retry);
        return;
      }

      // Once the run's renewal allowance is gone, a zero-status answer is the
      // allowance rather than the account: skip it for this run and leave it
      // for the next one instead of backing it off for something it did not do.
      if (renewalsUsed >= MAX_RENEWALS && status === 0) {
        skipped += 1;
        bump('renewal_budget');
        return;
      }

      // A login the broker refused needs the member, not another attempt.
      if (retry === 'no_password') {
        skipped += 1;
        bump('credentials');
        backoffOut[id] = { until: Date.now() + BACKOFF_HARD_MS, fails: HARD_AFTER, reason: 'credentials' };
        return;
      }

      // Everything else is a failure that backs off. A 502, 504, 422 or a
      // throttle is a no-answer, never "not connected" — it is only recorded
      // here as a count and a backoff, never on the account's own status.
      failed += 1;
      const fails = Number(held?.fails || 0) + 1;
      const wait = fails >= HARD_AFTER || !isNoAnswer(status) ? (fails >= HARD_AFTER ? BACKOFF_HARD_MS : BACKOFF_SOFT_MS) : BACKOFF_SOFT_MS;
      backoffOut[id] = { until: Date.now() + wait, fails, reason: status ? `http_${status}` : 'no_answer' };
      bump(status ? `http_${status}` : 'no_answer');
    };

    // Four at a time, and no new account started once the run's time is gone.
    let cursor = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      for (;;) {
        const i = cursor;
        cursor += 1;
        if (i >= queue.length) return;
        if (Date.now() - started > BUDGET_MS) {
          skipped += 1;
          bump('run_budget');
          return;
        }
        await runOne(queue[i]);
      }
    });
    await Promise.all(workers);

    // Backoff rows that have expired are dropped; the map is bounded.
    const nowMs = Date.now();
    for (const [id, row] of Object.entries(backoffOut)) {
      if (Number((row as any)?.until) <= nowMs) delete backoffOut[id];
    }
    const prunedBackoff: Record<string, any> = {};
    for (const [id, row] of Object.entries(backoffOut).slice(-MAX_BACKOFF_ROWS)) prunedBackoff[id] = row;

    const summary = {
      at: iso(nowMs),
      run_ms: nowMs - started,
      eligible: pool.length,
      attempted: queue.length,
      not_reached: notReached,
      keeper_cap: KEEPER_CAP,
      assumed_relay_cap: ASSUMED_RELAY_CAP,
      checked,
      alive,
      renewed,
      skipped,
      failed,
      renewals_used: renewalsUsed,
      reasons,
      backoff: prunedBackoff,
    };

    // ONE row, overwritten. Never appended, never one row per run.
    await svc.entities.RuntimeCache.upsert(
      [{ key: KEY, payload: JSON.stringify(summary), saved_at: summary.at }],
      { key: 'key' },
    ).catch(() => null);

    return Response.json({ ok: true, job: 'session_keeper', ...summary });
  } catch (error: any) {
    return Response.json(
      { ok: false, job: 'session_keeper', error: String(error?.message || error).slice(0, 300) },
      { status: 500 },
    );
  }
}