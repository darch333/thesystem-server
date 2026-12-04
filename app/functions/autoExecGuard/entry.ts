import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { isAutocopierOwner } from '../../shared/autoexec/config.ts';

// The 20-second guard. Called by its own five-minute workflow, and by a pass that
// has just opened a pair (through this same function, never a second path), so it
// holds no price stream and no live window — it ticks inside its own slot.
//
// HOW LONG IT RUNS
// With nothing open and nothing deferred it does ONE tick and answers, so an idle
// five-minute run costs one tick instead of fifteen. The moment anything is open
// or a close is deferred it keeps its twenty-second loop for its whole window.
//
// WHY IT EXISTS
// The live window enters trades and closes after its own four-minute budget, so
// between two windows nothing is running. The -5% daily stop must still be
// judged at least every twenty seconds while the engine holds anything open, and
// a channel reply that asked for a close while the entry was in flight must be
// finished as soon as the broker confirms it. Both live here.
//
// WHAT IT CAN DO
// It places no orders. It can only close what this engine already opened, and it
// reads the account on the engine's own session — the same dedicated session the
// live window uses. A stored session that will not answer is re-opened through
// the engine's existing path, so the guard never acts on a session it cannot
// trust.
//
// WHO MAY CALL IT
// A workflow's call carries the identity of the workflow's creator, and this
// app's auto-execution workflows were created by the owner — so requiring the
// owner accepts exactly that call and refuses every other admin.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (!isAutocopierOwner(user)) {
      return Response.json({ error: 'Auto execution is owner-only.' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));

    // The switch, read first, with the lightest possible import graph: an OFF run
    // does one entity read and answers.
    const { readSetting } = await import('../../shared/autoexec/store.ts');
    const setting = await readSetting(base44.asServiceRole);
    if (!setting?.id) {
      return Response.json({ ok: false, error: 'The auto-execution setting row is missing.' }, { status: 500 });
    }
    if (String(setting.state || 'off') === 'off') {
      return Response.json({ ok: true, ran: false, ticks: 0, reason: 'The switch is off — nothing was read or closed.' });
    }

    const { runGuard } = await import('../../shared/autoexec/guard.ts');
    const ticks = Number(body?.ticks) > 0 ? Number(body.ticks) : undefined;
    const result = await runGuard(base44, { ticks });
    return Response.json({ ...result, result });
  } catch (error) {
    // Never echo a credential: this message is only ever the guard's own.
    return Response.json({ error: error?.message || 'The auto-execution guard failed' }, { status: 500 });
  }
}