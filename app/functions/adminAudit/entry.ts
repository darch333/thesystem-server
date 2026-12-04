import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { requireAdmin } from '../../shared/access/admin.ts';
import { read } from '../../shared/db/read.ts';

// The admin activity log, read back — newest first, filterable by admin and by
// action. Read only: the log is written by backend code alone and no entry can
// ever be changed or deleted, by an admin or anyone else.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const gate = await requireAdmin(base44);
    if (!gate.ok) return gate.response;

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const actorId = String(body.actor_id || '').trim();
    const action = String(body.action || '').trim();
    const limit = Math.min(Math.max(Number(body.limit) || 200, 1), 500);

    const query: any = {};
    if (actorId) query.actor_user_id = actorId;
    if (action) query.action = action;

    // Retried, and loud — an empty log used to be the shape of a failed read.
    const page = await read(
      () => svc.entities.AdminAuditLog.filter(query, { sort: '-at', limit }),
      { label: 'The activity log' },
    );

    const rows = (page.items || []).map((r) => ({
      id: r.id,
      actor_user_id: r.actor_user_id || null,
      actor_name: r.actor_name || 'Admin',
      actor_email: r.actor_email || '',
      action: r.action || 'unknown',
      target_type: r.target_type || null,
      target_id: r.target_id || null,
      target_label: r.target_label || null,
      before: r.before || null,
      after: r.after || null,
      detail: r.detail || null,
      at: r.at || r.created_date || null,
    }));

    // The menu options come from a wider read than the visible page, so an
    // admin can pick someone whose last action has already scrolled off.
    const facetPage = await read(
      () => svc.entities.AdminAuditLog.filter({}, { sort: '-at', limit: 500 }),
      { label: 'The activity log' },
    );
    const actors = new Map();
    const actions = new Set();
    for (const r of facetPage.items || []) {
      if (r.actor_user_id && !actors.has(r.actor_user_id)) {
        actors.set(r.actor_user_id, r.actor_name || r.actor_email || 'Admin');
      }
      if (r.action) actions.add(r.action);
    }

    return Response.json({
      total: rows.length,
      entries: rows,
      actors: [...actors.entries()].map(([id, name]) => ({ id, name })),
      actions: [...actions].sort(),
    });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not load the activity log' }, { status: 500 });
  }
}