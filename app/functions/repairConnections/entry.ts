import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { approveAndSync } from '../../shared/mtaccess/approve.ts';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { writeAudit } from '../../shared/audit/log.ts';
import { LIVE_TESTING_LABEL } from '../../shared/fxrelayer/proxyPools.ts';
import { readRelayHealth } from '../../shared/fxrelayer/relayHealth.ts';
import { rowsOf, str, sleep, readCache, writeCache } from '../../shared/db/cache.ts';
import {
  buildRepairPlan,
  stopReason,
  scrub,
  BATCH_SIZE,
  BATCH_PAUSE_MS,
  MAX_PER_PRESS,
  PREVIEW_TTL_MS,
  PRESS_BUDGET_MS,
  ASSUMED_RELAY_CAP,
  CAP_HEADROOM,
} from '../../shared/mtaccess/repairPlan.ts';

// ── Repair the members whose MT5 connection never opened ────────────────────
//
// Two steps, never one. `preview` is read only: it lists every member the press
// would touch and touches nothing — no relay call, no session, no open.
// `repair` is the press itself, and it refuses to run without a fresh preview.
//
// It opens NOTHING itself. It walks the same two existing paths every other
// caller uses:
//
//   · a member who already has an account record → ensureFxSession (the
//     existing resolver/renewal path: probe, then reopen on the pinned proxy
//     with the stored password);
//   · a member with no account record at all → approveAndSync (the existing
//     approval path, which links the account and opens it).
//
// At most 3 members at a time, at least 20 seconds between batches, at most 15
// per press, and it stops dead the moment the relay answers 429, 502 or 504 or
// reports a session limit. It never retries inside the press, never closes a
// session to make room, and never touches the engine account, an open engine
// pair, LIVE TESTING, a member with an order in flight, or an account whose
// credentials were refused.
//
// One summary row (`repair:last`), overwritten every press. No log row per
// attempt, and never a login, a password or a broker body anywhere.
const PREVIEW_KEY = 'repair:preview';
const SUMMARY_KEY = 'repair:last';

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    if (!isOwnerId(user.id)) {
      return Response.json({ error: 'Only the owner can repair connections.' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    // Anything that is not an explicit repair is the preview: the safe default.
    const mode = body?.mode === 'repair' ? 'repair' : 'preview';

    const svc = base44.asServiceRole;
    const started = Date.now();

    const [reqPage, accPage, enginePage, openPage, flightPage] = await Promise.all([
      svc.entities.MTAccessRequest.filter({ status: 'approved' }, { limit: 200 }).catch(() => ({ items: [] })),
      svc.entities.FxAccount.filter({}, { limit: 400 }).catch(() => ({ items: [] })),
      svc.entities.AutoExecSetting.filter({ key: 'autoexec' }, { limit: 1 }).catch(() => ({ items: [] })),
      svc.entities.AutoExecOrder
        .filter({ status: 'sent', closed_at: { $exists: false } }, { limit: 20 })
        .catch(() => ({ items: [] })),
      svc.entities.AutoCopyOrder
        .filter({ status: { $in: ['queued', 'sent'] }, closed_at: { $exists: false } }, { limit: 200 })
        .catch(() => ({ items: [] })),
    ]);

    const plan = buildRepairPlan({
      requests: rowsOf(reqPage),
      accounts: rowsOf(accPage),
      engineSessionId: str(rowsOf(enginePage)[0]?.session_id),
      engineOpen: rowsOf(openPage).length,
      inFlight: new Set(rowsOf(flightPage).map((o: any) => str(o.owner_user_id)).filter(Boolean)),
      liveTestingLabel: LIVE_TESTING_LABEL,
      now: started,
    });

    // ── Preview: lists, touches nothing ────────────────────────────────────
    if (mode === 'preview') {
      await writeCache(svc, PREVIEW_KEY, { at: new Date().toISOString(), candidates: plan.counts.processable });
      const last = await readCache(svc, SUMMARY_KEY);
      return Response.json({
        ok: true,
        mode: 'preview',
        rows: plan.rows,
        counts: plan.counts,
        batch: { size: BATCH_SIZE, pause_ms: BATCH_PAUSE_MS, max: MAX_PER_PRESS },
        cap: { assumed: ASSUMED_RELAY_CAP, headroom: CAP_HEADROOM },
        last: last?.value ?? null,
      });
    }

    // ── Repair: only ever after a fresh preview ────────────────────────────
    const preview = await readCache(svc, PREVIEW_KEY);
    const previewAt = Date.parse(str(preview?.value?.at)) || 0;
    if (!previewAt || started - previewAt > PREVIEW_TTL_MS) {
      return Response.json(
        { error: 'Preview the list first, then press Repair now.', needs_preview: true },
        { status: 409 },
      );
    }

    const before = await readRelayHealth();
    if (!before.ok) {
      return Response.json(
        {
          error: "The relay's session count could not be read, so nothing was attempted.",
          needs_retry: true,
        },
        { status: 409 },
      );
    }
    const limit = Number(before.limit) > 0 ? Number(before.limit) : ASSUMED_RELAY_CAP;
    const cap = Math.max(1, limit - CAP_HEADROOM);

    const queue = plan.jobs.filter((j) => !j.skip_reason);
    const skippedRows = plan.rows.filter((r) => r.skip_reason);
    const pressable = queue.slice(0, MAX_PER_PRESS);

    const items: any[] = [];
    let stopped: string | null = null;

    if (before.live !== null && before.live >= cap) {
      stopped = `The relay already holds ${before.live} live sessions (cap ${cap}) — nothing was attempted`;
    } else {
      let index = 0;
      while (index < pressable.length && !stopped) {
        if (Date.now() - started > PRESS_BUDGET_MS) {
          stopped = 'The press ran out of time — the rest are left for the next press';
          break;
        }
        const batch = pressable.slice(index, index + BATCH_SIZE);
        for (const job of batch) {
          const outcome = await attempt(job, base44, svc);
          items.push(outcome.item);
          if (outcome.stop) {
            stopped = outcome.stop;
            break;
          }
        }
        index += batch.length;
        // A pause only ever between batches, never after the last one.
        if (!stopped && index < pressable.length) await sleep(BATCH_PAUSE_MS);
      }
    }

    // Nothing attempted means nothing changed: the count is the one already read.
    const after = items.length > 0 ? await readRelayHealth() : before;
    const connected = items.filter((i) => i.outcome === 'connected').length;
    const failing = items.filter((i) => i.outcome === 'failing').length;
    const waiting = items.filter((i) => i.outcome === 'waiting').length;
    const remaining = Math.max(0, queue.length - items.length);

    // One summary row, overwritten every press. Counts and reasons only.
    const reasons: Record<string, number> = {};
    for (const it of items) {
      if (it.outcome === 'connected') continue;
      const key = scrub(it.reason) || 'No reason given';
      reasons[key] = (reasons[key] || 0) + 1;
    }
    const summary = {
      at: new Date().toISOString(),
      attempted: items.length,
      connected,
      failing,
      waiting,
      skipped: skippedRows.length,
      remaining,
      stopped_reason: stopped,
      reasons: Object.entries(reasons).slice(0, 8).map(([reason, count]) => ({ reason, count })),
      health: { before: before.live, after: after.ok ? after.live : null, limit, cap },
    };
    await writeCache(svc, SUMMARY_KEY, summary);

    await writeAudit(svc, {
      actor: user,
      action: 'repair_connections',
      targetType: 'session',
      targetLabel: `${connected} repaired`,
      detail: `${items.length} attempted, ${connected} connected, ${failing} failing, ${waiting} waiting, ${skippedRows.length} skipped, ${remaining} left for the next press${stopped ? ` — ${stopped}` : ''}`,
      after: {
        connected,
        failing,
        waiting,
        skipped: skippedRows.length,
        remaining,
        sessions_before: before.live,
        sessions_after: after.ok ? after.live : null,
        cap,
      },
    });

    return Response.json({
      ok: true,
      mode: 'repair',
      ...summary,
      items,
      skipped: skippedRows,
    });
  } catch (error: any) {
    return Response.json(
      { error: str(error?.message).slice(0, 200) || 'The repair could not run' },
      { status: 500 },
    );
  }
}

// One member, through the existing path for their kind. Returns the row the
// owner sees plus, when the relay itself told us to stop, the reason to stop.
// The broker answered and said no to THIS account (a wrong login or server): that is
// one member's details, not the relay struggling, so the press carries on.
const brokerSaidNo = (text: string) => /stage=(broker_|directory_)|rejection=broker_/i.test(text);

async function attempt(
  job: any,
  base44: any,
  svc: any,
): Promise<{ item: any; stop: string | null }> {
  const name = job.name;
  try {
    if (job.kind === 'account') {
      const res = await ensureFxSession(base44, job.record, svc.entities.FxAccount, { forceProbe: true });
      // The relay's own last answer: an open's status, or a probe's status when
      // the stored session was kept because the relay was flapping.
      const status = Number(res?.status) || Number(res?.probe_status) || 0;
      const stop = stopReason(status, str(res?.error));
      if (res?.ok) {
        return {
          item: { member: name, outcome: 'connected', reason: status ? `The relay answered HTTP ${status}` : null },
          stop,
        };
      }
      const lastError = await lastErrorOf(svc, job);
      return {
        item: {
          member: name,
          outcome: res?.busy ? 'waiting' : 'failing',
          reason: lastError || scrub(res?.error) || 'The session could not be reopened',
        },
        stop: brokerSaidNo(lastError) ? null : stop || stopReason(0, lastError),
      };
    }

    const res = await approveAndSync(base44, job.record);
    const status = Number(res?.status) || 0;
    if (res?.ok) {
      return { item: { member: name, outcome: 'connected', reason: null }, stop: stopReason(status, '') };
    }
    const lastError = await lastErrorOf(svc, job);
    return {
      item: {
        member: name,
        outcome: 'failing',
        reason: lastError || scrub(res?.error) || 'The session could not be opened',
      },
      stop: brokerSaidNo(lastError) ? null : stopReason(status, lastError),
    };
  } catch (error: any) {
    const lastError = await lastErrorOf(svc, job);
    return {
      item: {
        member: name,
        outcome: 'failing',
        reason: lastError || scrub(error?.message) || 'The repair could not run',
      },
      stop: stopReason(Number(error?.status) || 0, lastError || str(error?.message)),
    };
  }
}

// What the record itself now says went wrong — the same line Admin Control
// shows. Read only when an attempt failed, so a press costs no extra reads on
// the members it repaired.
async function lastErrorOf(svc: any, job: any): Promise<string> {
  const store = job.kind === 'account' ? svc.entities.FxAccount : svc.entities.MTAccessRequest;
  const fresh = await store.get(job.record?.id).catch(() => null);
  return scrub(fresh?.session_error);
}