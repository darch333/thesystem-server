import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { isAutocopierOwner } from '../../shared/autoexec/config.ts';

// One pass of auto execution. Called by the two workflows (an entity trigger the
// moment a signal lands, and the scheduled re-check) and by nobody else.
//
// WHO MAY CALL IT
// A function is given no platform flag or header that marks a call as coming
// from a workflow: `base44.auth.me()` reports the identity the call carries,
// and a workflow's call carries the identity of the workflow's CREATOR. Both of
// this app's auto-execution workflows were created by the owner, so requiring
// the owner accepts exactly those two calls and refuses every other admin. The
// previous "owner or any admin" rule is gone.
//
// WHAT AN OFF RUN COSTS
// The switch is read FIRST, with the smallest possible import graph (the setting
// row only). The pipeline — the FXRelayer client, the symbol resolver, market
// hours, the protection and alert modules — is loaded ONLY when the switch is
// on. That static import graph, loaded on every invocation before the switch was
// ever consulted, is what made OFF runs take 36-78 seconds; an OFF run now does
// one entity read and returns in about a second.
//
// CADENCE
// There is no re-check timer. A scheduled invocation runs one real pass and then
// holds the live price stream for the rest of its own five minutes, entering the
// moment the fill-side price reaches a waiting signal's zone. A signal-triggered
// invocation is a SINGLE pass and answers in seconds; its instrument joins the
// running stream on that stream's next refresh of the waiting set.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (!isAutocopierOwner(user)) {
      return Response.json({ error: 'Auto execution is owner-only.' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const trigger = body?.trigger ? String(body.trigger) : 'tick';
    const signalId = body?.signal_id ? String(body.signal_id) : null;

    // Simulated runs never reach the broker and are the owner's alone.
    if (body?.simulate) {
      const { runAutoExec } = await import('../../shared/autoexec/run.ts');
      const simulated = await runAutoExec(base44, { simulate: body.simulate });
      return Response.json({ ...simulated, result: simulated });
    }

    // The switch, read with the light graph. Nothing else is even loaded.
    const { readSetting } = await import('../../shared/autoexec/store.ts');
    const setting = await readSetting(base44.asServiceRole);
    if (!setting?.id) {
      return Response.json({ ok: false, error: 'The auto-execution setting row is missing.' }, { status: 500 });
    }
    if (String(setting.state || 'off') === 'off') {
      return Response.json({
        ok: true,
        state: 'off',
        ran: false,
        passes: 0,
        reason: 'The switch is off — nothing was read or sent.',
      });
    }

    const { runAutoExecLoop } = await import('../../shared/autoexec/watch.ts');
    const { PASS_BUDGET_MS } = await import('../../shared/autoexec/config.ts');
    // Only the scheduled pass holds the function open; a signal pass is one pass.
    const budgetMs = trigger === 'tick' ? PASS_BUDGET_MS : 0;
    const result = await runAutoExecLoop(base44, { signal_id: signalId, trigger, budget_ms: budgetMs });
    return Response.json({ ...result, result: result.last });
  } catch (error) {
    // Never echo a credential: this message is only ever the pipeline's own.
    return Response.json({ error: error?.message || 'Auto execution run failed' }, { status: 500 });
  }
}