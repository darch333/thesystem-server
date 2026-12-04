import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { isOwnerId } from '../../shared/access/owner.ts';
import { unqueueSignal, requeueSignal } from '../../shared/autoexec/unqueue.ts';
import { writeAudit } from '../../shared/audit/log.ts';

// ── The unqueue control beside the autocopy lock ─────────────────────────────
//
// Owner only, because auto execution itself is owner-only. It touches ONE thing:
// the engine's own waiting row for a signal that has not been entered. It never
// opens a session, never reads a price and never goes near an order: a row that
// holds a ticket is refused by the shared action before anything is written.
//
// The answer says what actually stuck — `state: "open"` means the engine got
// there first and the trade stands.

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    if (!isOwnerId(user.id)) return Response.json({ error: 'Owner only.' }, { status: 403 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'unqueue');
    const signalId = String(body?.signal_id || '');
    if (!signalId) return Response.json({ error: 'A signal is required.' }, { status: 400 });

    const out = action === 'requeue'
      ? await requeueSignal(svc, signalId, user)
      : await unqueueSignal(svc, signalId, user);

    if (out.ok) {
      await writeAudit(svc, {
        actor: user,
        action: action === 'requeue' ? 'autoexec_requeue' : 'autoexec_unqueue',
        targetType: 'signal',
        targetId: signalId,
        targetLabel: String(out.row?.pair || signalId),
        before: { status: 'waiting' },
        after: { status: String(out.row?.status || ''), unqueued: action !== 'requeue' },
        detail: action === 'requeue'
          ? 'Put back in the autocopy queue by the owner.'
          : 'Removed from the autocopy queue by the owner — no order was placed for it.',
      }).catch(() => null);
    }

    return Response.json({
      ok: out.ok === true,
      state: out.state,
      error: out.error || null,
      signal_id: signalId,
      status: out.row?.status || null,
      unqueued: out.row?.unqueued === true,
      at: new Date().toISOString(),
    });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error) }, { status: 500 });
  }
}