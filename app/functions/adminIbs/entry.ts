import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { requireAdmin } from '../../shared/access/admin.ts';
import { ibRows, ibSummary, checkMark, networkIdsFrom, clearIbCache } from '../../shared/access/ibnetwork.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { writeAudit } from '../../shared/audit/log.ts';
import { read } from '../../shared/db/read.ts';

// The IBs tab. Admins and the owner only — an IB is refused here, and so is a
// member, whatever the screen showed them.
//
// list   — the IB roster. The owner sees every IB; an admin sees only the IBs
//          that admin marked, and only summary counts for them.
// mark   — marks an existing member or admin as an IB. Marking REMOVES the
//          admin role completely and drops them out of Admin Control.
// remove — takes IB status away: the person is a normal member again, never an
//          admin.
//
// Two things are impossible here by design: the owner is never markable, and
// the last remaining admin is never demotable.

const nameOf = (u: any) => u?.full_name || u?.email || 'Member';

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const gate = await requireAdmin(base44);
    if (!gate.ok) return gate.response;
    const actor = gate.user;
    const svc = base44.asServiceRole;

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'list');
    // Retried, and loud: a rate-limited read must not look like "no IBs".
    const users: any = await read(() => svc.entities.User.list(), { label: 'The IB list' });
    const userList: any[] = Array.isArray(users) ? users : (users?.items || []);
    const byId = Object.fromEntries(userList.map((u) => [u.id, u]));
    const rows = await ibRows(svc);

    // Who this admin marked. The owner marked by nobody, so they see all.
    const visibleTo = (row: any) =>
      isOwnerId(actor.id) || String(row.marked_by || row.parent_user_id || '') === String(actor.id);

    const shape = async (row: any) => {
      const user = byId[row.user_id] || null;
      const summary = await ibSummary(svc, rows, row.user_id);
      return {
        user_id: row.user_id,
        name: nameOf(user),
        email: user?.email || null,
        marked_by_name: row.marked_by_name || null,
        marked_at: row.marked_at || null,
        parent_user_id: row.parent_user_id || null,
        parent_kind: row.parent_kind || null,
        clients: summary.clients,
        sub_ibs: summary.sub_ibs,
        groups: summary.groups,
        group_names: summary.group_names,
      };
    };

    if (action === 'list') {
      const mine = rows.filter(visibleTo);
      const ibs = await Promise.all(mine.map(shape));
      return Response.json({
        ok: true,
        is_owner: isOwnerId(actor.id),
        ibs,
        // What the screen needs to render the marking form honestly.
        guards: {
          owner_protected: true,
          last_admin_protected: true,
          marking_removes_admin: true,
        },
      });
    }

    if (action === 'mark') {
      const email = String(body?.email || '').trim().toLowerCase();
      const target = userList.find((u) => String(u.email || '').toLowerCase() === email) || null;
      if (!target) return Response.json({ error: 'No member with that email.' }, { status: 404 });

      const check = await checkMark(svc, actor, target);
      if (!check.ok) return Response.json({ error: check.error }, { status: 400 });

      const before = { role: target.role || 'user', is_ib: false };
      // Marking an admin as an IB removes the admin role completely — the one
      // place in this job where a role changes, and only because it was asked
      // for in words by the person pressing the button.
      await svc.entities.User.update(target.id, { role: 'user' });
      // Admin Control lets go of them completely: the console grant goes with the
      // role, so marking an IB never leaves a console entry behind.
      const granted = await svc.entities.MainAdmin
        .filter({ user_id: target.id }, { limit: 20 })
        .catch(() => ({ items: [] }));
      for (const row of (granted?.items || [])) {
        await svc.entities.MainAdmin.delete(row.id).catch(() => null);
      }
      await svc.entities.IbProfile.create({
        user_id: target.id,
        parent_user_id: check.parentUserId,
        parent_kind: check.parentKind,
        status: 'active',
        marked_by: actor.id,
        marked_by_name: nameOf(actor),
        marked_at: new Date().toISOString(),
        note: target.role === 'admin'
          ? 'Admin access removed on marking as IB.'
          : 'Marked as IB.',
      });

      await writeAudit(svc, {
        actor,
        action: 'ib_mark',
        targetType: 'member',
        targetId: target.id,
        targetLabel: nameOf(target),
        before,
        after: { role: 'user', is_ib: true, parent_user_id: check.parentUserId, parent_kind: check.parentKind },
        detail: target.role === 'admin'
          ? 'Marked IB — admin access removed.'
          : 'Marked IB.',
      });

      // On the marking admin's own portal at once, not on the next minute.
      clearIbCache(svc);

      return Response.json({
        ok: true,
        user: { id: target.id, name: nameOf(target), email: target.email },
        admin_removed: before.role === 'admin',
      });
    }

    if (action === 'remove') {
      const userId = String(body?.user_id || '');
      const row = rows.find((r) => String(r.user_id) === userId) || null;
      if (!row) return Response.json({ error: 'That person is not an IB.' }, { status: 404 });
      if (!visibleTo(row)) return Response.json({ error: 'Forbidden' }, { status: 403 });
      if (isOwnerId(userId)) return Response.json({ error: 'The owner is never an IB.' }, { status: 400 });

      await svc.entities.IbProfile.update(row.id, {
        status: 'removed',
        removed_at: new Date().toISOString(),
      });
      // A normal member afterwards — never an admin.
      await svc.entities.User.update(userId, { role: 'user' });

      await writeAudit(svc, {
        actor,
        action: 'ib_remove',
        targetType: 'member',
        targetId: userId,
        targetLabel: nameOf(byId[userId]),
        before: { is_ib: true },
        after: { is_ib: false, role: 'user' },
        detail: 'IB status removed — the person is a normal member.',
      });

      clearIbCache(svc);

      return Response.json({ ok: true });
    }

    return Response.json({ error: 'Unknown action' }, { status: 400 });
  } catch {
    return Response.json({ error: 'Could not complete that action' }, { status: 500 });
  }
}