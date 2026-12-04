import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { requireAdmin } from '../../shared/access/admin.ts';
import { writeAudit } from '../../shared/audit/log.ts';
import { read } from '../../shared/db/read.ts';

// Admins managing admins — every rule below is enforced HERE, not in the UI.
//
//  - any admin may list the admins, add one, or remove another;
//  - the last remaining admin can never be removed or demoted, not even by
//    themselves (the count is read on the server, in the same call);
//  - every add and every remove writes one line to the append-only log.
//
// Adding an admin who already has an account flips their role to admin. Adding
// an email with no account invites them with the admin role, so they are an
// admin the moment they join. Nothing else about a member is touched.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const gate = await requireAdmin(base44);
    if (!gate.ok) return gate.response;
    const user = gate.user;

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || 'list');

    // The retried read: a rate-limited user list used to come back as "no
    // admins", which read as if every admin had been removed.
    const allUsers = async () => {
      const res: any = await read(() => svc.entities.User.list(), { label: 'The admin list' });
      return Array.isArray(res) ? res : (res?.items || []);
    };

    // ── list ────────────────────────────────────────────────────────────────
    if (action === 'list') {
      const users = await allUsers();
      const admins = users.filter((u) => u.role === 'admin');

      // Who added each admin: the newest admin_add line naming their id.
      const page = await svc.entities.AdminAuditLog
        .filter({ action: 'admin_add' }, { sort: '-at', limit: 200 })
        .catch(() => ({ items: [] }));
      const addedBy = {};
      const addedAt = {};
      for (const row of page.items || []) {
        if (!row.target_id || addedBy[row.target_id]) continue;
        addedBy[row.target_id] = row.actor_name || row.actor_email || 'Admin';
        addedAt[row.target_id] = row.at || row.created_date || null;
      }

      return Response.json({
        me: user.id,
        total: admins.length,
        // The last admin is protected, so removal is only offered above one.
        can_remove: admins.length > 1,
        admins: admins
          .map((a) => ({
            user_id: a.id,
            name: a.full_name || a.email || 'Admin',
            email: a.email || '',
            is_self: a.id === user.id,
            added_by: addedBy[a.id] || null,
            added_at: addedAt[a.id] || null,
            created_date: a.created_date || null,
          }))
          .sort((x, y) => String(x.name).localeCompare(String(y.name))),
      });
    }

    // ── add ─────────────────────────────────────────────────────────────────
    if (action === 'add') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!EMAIL.test(email)) {
        return Response.json({ error: 'Enter a valid email address.' }, { status: 400 });
      }

      const users = await allUsers();
      const existing = users.find((u) => String(u.email || '').toLowerCase() === email);

      if (existing) {
        if (existing.role === 'admin') {
          return Response.json({ ok: true, already: true, name: existing.full_name || email });
        }
        await svc.entities.User.update(existing.id, { role: 'admin' });
        await writeAudit(svc, {
          actor: user,
          action: 'admin_add',
          targetType: 'admin',
          targetId: existing.id,
          targetLabel: `${existing.full_name || email} · ${email}`,
          before: { role: existing.role || 'user' },
          after: { role: 'admin' },
          detail: 'Existing member promoted to admin',
        });
        return Response.json({ ok: true, invited: false, name: existing.full_name || email });
      }

      // No account yet: invite them as an admin.
      try {
        await base44.users.inviteUser(email, 'admin');
      } catch {
        return Response.json(
          { error: 'That email has no account and the invite could not be sent. Try again, or have them sign up first.' },
          { status: 400 }
        );
      }
      await writeAudit(svc, {
        actor: user,
        action: 'admin_add',
        targetType: 'admin',
        targetId: null,
        targetLabel: email,
        before: null,
        after: { role: 'admin', invited: true },
        detail: 'Invited as an admin (no account yet)',
      });
      return Response.json({ ok: true, invited: true, name: email });
    }

    // ── remove ──────────────────────────────────────────────────────────────
    if (action === 'remove') {
      const userId = String(body.user_id || '').trim();
      if (!userId) return Response.json({ error: 'user_id is required' }, { status: 400 });

      const users = await allUsers();
      const target = users.find((u) => u.id === userId);
      if (!target) return Response.json({ error: 'That account was not found.' }, { status: 404 });
      if (target.role !== 'admin') {
        return Response.json({ ok: true, already: true, name: target.full_name || target.email || '' });
      }

      const admins = users.filter((u) => u.role === 'admin');
      if (admins.length <= 1) {
        return Response.json(
          { error: 'This is the last remaining admin, so it cannot be removed. Add another admin first.' },
          { status: 400 }
        );
      }

      await svc.entities.User.update(userId, { role: 'user' });
      await writeAudit(svc, {
        actor: user,
        action: 'admin_remove',
        targetType: 'admin',
        targetId: userId,
        targetLabel: `${target.full_name || target.email || userId} · ${target.email || ''}`,
        before: { role: 'admin' },
        after: { role: 'user' },
        detail: userId === user.id ? 'An admin removed their own admin role' : 'Admin role removed',
      });
      return Response.json({ ok: true, name: target.full_name || target.email || '', self: userId === user.id });
    }

    return Response.json({ error: 'Unknown action' }, { status: 400 });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not update admins' }, { status: 500 });
  }
}