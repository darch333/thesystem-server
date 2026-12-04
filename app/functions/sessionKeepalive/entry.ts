import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';

// Session keepalive.
//
// FXRelayer sessions idle out after roughly ten minutes of silence. This runs
// every five minutes on the live-feed schedule and touches every live session
// — linked one-swipe accounts, dedicated autocopier accounts and approved MT
// access requests — probing it (and re-opening it from the stored credentials
// when dead) BEFORE a member's next read finds a corpse. ensureFxSession
// itself skips any session verified within the last five minutes, so a member
// actively trading is never double-probed. Connection-blocked accounts are
// included here: this five-minute schedule is also the unblock retry, running
// the shared close → settle → open cycle until FXRelayer clears the binding.

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const svc = base44.asServiceRole;
    const [fa, ac, mt, fb, ab] = await Promise.all([
      svc.entities.FxAccount.filter({ fx_session_id: { $exists: true } }, { limit: 200 }),
      svc.entities.AutoCopyAccount.filter({ fx_session_id: { $exists: true } }, { limit: 200 }),
      svc.entities.MTAccessRequest.filter({ status: 'approved', fx_session_id: { $exists: true } }, { limit: 200 }),
      // Connection-blocked accounts may have no usable stored session id —
      // the five-minute unblock retry must still reach them here.
      svc.entities.FxAccount.filter({ status: 'blocked' }, { limit: 200 }),
      svc.entities.AutoCopyAccount.filter({ status: 'blocked' }, { limit: 200 }),
    ]);

    const rows: { request: any; entity: any }[] = [];
    const seen = new Set<string>();
    const add = (record: any, entity: any) => {
      if (record?.id && (record?.fx_session_id || record?.status === 'blocked') && !seen.has(record.id)) {
        seen.add(record.id);
        rows.push({ request: record, entity });
      }
    };
    (fa?.items ?? fa ?? []).forEach((r: any) => add(r, svc.entities.FxAccount));
    (ac?.items ?? ac ?? []).forEach((r: any) => add(r, svc.entities.AutoCopyAccount));
    (mt?.items ?? mt ?? []).forEach((r: any) => add(r, svc.entities.MTAccessRequest));
    (fb?.items ?? fb ?? []).forEach((r: any) => add(r, svc.entities.FxAccount));
    (ab?.items ?? ab ?? []).forEach((r: any) => add(r, svc.entities.AutoCopyAccount));

    // Independent probes run in small parallel batches; each is bounded by its
    // own timeout inside ensureFxSession.
    const results: { id: string; ok: boolean; error: string | null }[] = [];
    for (let i = 0; i < rows.length; i += 6) {
      const batch = rows.slice(i, i + 6);
      // forceProbe: every scheduled run pings every session for real. The
      // 5-minute skip window plus this schedule could otherwise leave a
      // session nobody is actively reading silent for up to ten minutes —
      // right at the broker's idle expiry — which is exactly the flap this
      // keepalive exists to prevent. One cheap account-read probe per
      // session per run keeps every session under the ten-minute silence.
      const settled = await Promise.allSettled(
        batch.map(({ request, entity }) =>
          ensureFxSession(svc, request, entity, { forceProbe: true }).then((ensured: any) => ({
            id: request.id,
            ok: ensured?.ok === true,
            error: ensured?.ok ? null : String(ensured?.error || '').slice(0, 120),
          })),
        ),
      );
      settled.forEach((step, j) => {
        results.push(
          step.status === 'fulfilled'
            ? step.value
            : { id: batch[j].request.id, ok: false, error: String(step.reason?.message || step.reason).slice(0, 120) },
        );
      });
    }

    const failed = results.filter((r) => !r.ok);
    // THE FAILURE LINE. A run that kept nothing, or kept a session that a chart
    // is about to find dead, must say so where it can be read — before a member
    // sees an empty chart. Logged every run, failed ids and the broker's own
    // reason, so an expired session is visible here and not only on the chart.
    if (failed.length || !results.length) {
      console.log(
        `[keepalive] ${new Date().toISOString()} kept=${results.length} alive=${results.length - failed.length} ` +
          `failed=${failed.map((f) => `${f.id.slice(0, 6)}:${f.error || 'unknown'}`).join(', ') || 'none'}` +
          `${results.length ? '' : ' — NO stored session to keep: the board has no live session id'}`,
      );
    } else {
      console.log(`[keepalive] ${new Date().toISOString()} kept=${results.length} alive=${results.length} failed=0`);
    }

    return Response.json({
      at: new Date().toISOString(),
      kept: results.length,
      alive: results.length - failed.length,
      failed,
      results,
    });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'Session keepalive failed' }, { status: 500 });
  }
}