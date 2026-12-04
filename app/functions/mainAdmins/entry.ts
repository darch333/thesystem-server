import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { isOwnerId } from '../../shared/access/owner.ts';
import { isMainAdmin } from '../../shared/access/mainadmins.ts';
import { ibRows, clearIbCache } from '../../shared/access/ibnetwork.ts';
import { writeAudit } from '../../shared/audit/log.ts';

// Who keeps Admin Control, and who is bumped down to IB.
//
// status        — any signed-in account: "am I a main admin?" (the console's own
//                 gate asks this before it paints).
// list          — the owner only: every admin, flagged main or not.
// add / remove  — the owner only: grant or take away main-admin status.
// demote_others — the owner only: every admin who is not a main admin becomes an
//                 IB — admin role removed, IB status granted under the owner — so
//                 they keep their clients and open the IB portal, and no longer
//                 reach Admin Control.

const nameOf = (u: any) => u?.full_name || u?.email || 'Member';

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'status');

    if (action === 'status') {
      return Response.json({
        ok: true,
        is_main_admin: await isMainAdmin(svc, user),
        is_owner: isOwnerId(user.id),
      });
    }

    // Everything else belongs to the owner alone.
    if (!isOwnerId(user.id)) {
      return Response.json({ error: 'Only the owner decides main admins.' }, { status: 403 });
    }

    const users: any = await svc.entities.User.list().catch(() => []);
    const userList: any[] = Array.isArray(users) ? users : (users?.items || []);
    const byId = Object.fromEntries(userList.map((u: any) => [u.id, u]));

    const rowsPage = await svc.entities.MainAdmin.filter({}, { limit: 300 }).catch(() => ({ items: [] }));
    const rows: any[] = rowsPage?.items ?? rowsPage ?? [];
    const mainIds = rows.map((r: any) => String(r.user_id));

    if (action === 'list') {
      const admins = userList
        .filter((u: any) => u?.role === 'admin' || mainIds.includes(String(u.id)))
        .map((u: any) => ({
          user_id: u.id,
          name: nameOf(u),
          email: u.email || '',
          role: u.role || 'user',
          is_main: isOwnerId(u.id) || mainIds.includes(String(u.id)),
          is_owner: isOwnerId(u.id),
        }))
        .sort((a, b) => Number(b.is_main) - Number(a.is_main) || a.name.localeCompare(b.name));
      return Response.json({ ok: true, is_owner: true, admins });
    }

    if (action === 'add' || action === 'remove') {
      const email = String(body?.email || '').trim().toLowerCase();
      const userId = String(body?.user_id || '');
      const target = userList.find((u: any) =>
        userId ? String(u.id) === userId : String(u.email || '').toLowerCase() === email,
      ) || null;
      if (!target) return Response.json({ error: 'No member with that email.' }, { status: 404 });
      if (isOwnerId(target.id)) return Response.json({ error: 'The owner is always a main admin.' }, { status: 400 });

      if (action === 'add') {
        if (!mainIds.includes(String(target.id))) {
          await svc.entities.MainAdmin.create({
            user_id: target.id,
            email: String(target.email || '').toLowerCase(),
            added_by: user.id,
            added_by_name: nameOf(user),
            added_at: new Date().toISOString(),
            note: 'Granted Admin Control.',
          });
        }
        await svc.entities.User.update(target.id, { role: 'admin' });
        // A main admin is not an IB: an earlier IB row is retired so the console
        // and the portal never both apply to one person.
        const held = (await ibRows(svc)).filter((r) => String(r.user_id) === String(target.id));
        for (const row of held) {
          await svc.entities.IbProfile.update(row.id, {
            status: 'removed',
            removed_at: new Date().toISOString(),
            note: 'Promoted to main admin.',
          }).catch(() => {});
        }
        await writeAudit(svc, {
          actor: user,
          action: 'main_admin_add',
          targetType: 'admin',
          targetId: target.id,
          targetLabel: nameOf(target),
          before: { role: target.role || 'user' },
          after: { role: 'admin', is_main_admin: true },
          detail: 'Granted Admin Control.',
        });
        // Their IB row went with it: every portal must read that at once.
        clearIbCache(svc);
        return Response.json({ ok: true });
      }

      const row = rows.find((r: any) => String(r.user_id) === String(target.id)) || null;
      if (row) await svc.entities.MainAdmin.delete(row.id);
      await writeAudit(svc, {
        actor: user,
        action: 'main_admin_remove',
        targetType: 'admin',
        targetId: target.id,
        targetLabel: nameOf(target),
        before: { is_main_admin: true },
        after: { is_main_admin: false },
        detail: 'Main-admin status removed.',
      });
      return Response.json({ ok: true });
    }

    if (action === 'demote_others') {
      const demoted: string[] = [];
      const admins = userList.filter((u: any) => u?.role === 'admin' && !isOwnerId(u.id));
      for (const admin of admins) {
        if (mainIds.includes(String(admin.id))) continue;
        // The IB role, plus the IB row that gives them a network and a portal.
        await svc.entities.User.update(admin.id, { role: 'ib' });
        const held = (await ibRows(svc)).filter((r) => String(r.user_id) === String(admin.id));
        if (held.length) {
          await svc.entities.IbProfile.update(held[0].id, {
            status: 'active',
            removed_at: null,
            note: 'Bumped down to IB — Admin Control removed.',
          }).catch(() => {});
        } else {
          await svc.entities.IbProfile.create({
            user_id: admin.id,
            parent_user_id: user.id,
            parent_kind: 'owner',
            status: 'active',
            marked_by: user.id,
            marked_by_name: nameOf(user),
            marked_at: new Date().toISOString(),
            note: 'Bumped down to IB — Admin Control removed.',
          }).catch(() => {});
        }
        demoted.push(nameOf(admin));
        await writeAudit(svc, {
          actor: user,
          action: 'admin_demote_ib',
          targetType: 'admin',
          targetId: admin.id,
          targetLabel: nameOf(admin),
          before: { role: 'admin' },
          after: { role: 'ib', is_ib: true },
          detail: 'Bumped down to IB status — Admin Control removed, IB portal only.',
        });
      }
      // A whole batch of new IB rows: every portal reads it on the next load.
      if (demoted.length) clearIbCache(svc);
      return Response.json({ ok: true, demoted });
    }

    return Response.json({ error: 'Unknown action' }, { status: 400 });
  } catch {
    return Response.json({ error: 'Could not complete that action' }, { status: 500 });
  }
}