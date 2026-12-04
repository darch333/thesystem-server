import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { codeKey } from '../../shared/groups/codes.ts';
import { isAdmin } from '../../shared/access/admin.ts';
import { writeAudit } from '../../shared/audit/log.ts';

// Fix members who carry a sign-up code but were never put in a group.
//
// Before this pass a member's code only lived on their MT5 access request, and
// the group was only ever read back from it — nothing ever wrote their
// membership. This reads every member who has no group and settles it:
//
//  - the group their newest request already names, when it still exists;
//  - otherwise the one group their stored code matches, ignoring case and spaces.
//
// It never guesses. A code that matches nothing, a code two groups share, and a
// request naming a group that has gone are left alone and listed with the
// reason. Nobody already in a group is touched, and no admin or role is changed.
// A dry run by default; { apply: true } writes the assignments.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    // Any admin may run this, exactly as the owner may — one shared check.
    if (!isAdmin(user)) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const apply = body?.apply === true;

    const svc = base44.asServiceRole;
    const groupPage = await svc.entities.Group.filter({}, { sort: 'created_date', limit: 500 });
    const groups = groupPage.items || [];
    const groupById = new Map(groups.map((g) => [g.id, g]));

    const userList: any = await svc.entities.User.list().catch(() => []);
    const users = Array.isArray(userList) ? userList : (userList?.items || []);

    // The newest request per member: it carries the code they came in with and,
    // usually, the group it was matched to.
    const newest: Record<string, any> = {};
    let cursor: string | undefined;
    for (let page = 0; page < 6; page++) {
      const res = await svc.entities.MTAccessRequest.filter(
        {},
        { sort: '-created_date', limit: 500, cursor }
      );
      for (const r of res?.items || []) {
        if (!r?.user_id) continue;
        if (!newest[r.user_id]) newest[r.user_id] = r;
      }
      if (!res?.has_more) break;
      cursor = res.next_cursor;
    }

    const fixed: any[] = [];
    const left: any[] = [];
    const alreadyGrouped: string[] = [];

    for (const u of users) {
      if (!u?.id) continue;
      if (u.role === 'admin') continue;      // admins are not members; untouched
      if (u.group_id) { alreadyGrouped.push(u.id); continue; }

      const request = newest[u.id] || null;
      const code = String(u.signup_code || request?.access_code || '').trim();
      const name = u.full_name || u.email || u.id;

      // 1. A request that already names an existing group is the strongest
      //    evidence there is — use it.
      if (request?.group_id && groupById.has(request.group_id)) {
        fixed.push({
          user_id: u.id,
          name,
          code,
          group_id: request.group_id,
          group_name: groupById.get(request.group_id).name,
          source: 'access request',
        });
        continue;
      }
      if (request?.group_id) {
        left.push({ user_id: u.id, name, code, reason: 'Their request names a group that no longer exists.' });
        continue;
      }
      if (!code) {
        left.push({ user_id: u.id, name, code, reason: 'No code stored anywhere — nothing to match.' });
        continue;
      }

      const key = codeKey(code);
      const matches = groups.filter((g) => codeKey(g.code_key || g.code) === key);
      if (matches.length === 0) {
        left.push({ user_id: u.id, name, code, reason: 'Code matches no group.' });
        continue;
      }
      if (matches.length > 1) {
        left.push({ user_id: u.id, name, code, reason: `Code matches ${matches.length} groups (${matches.map((m) => m.name).join(', ')}).` });
        continue;
      }
      fixed.push({
        user_id: u.id,
        name,
        code,
        group_id: matches[0].id,
        group_name: matches[0].name,
        source: 'sign-up code',
      });
    }

    let written = 0;
    if (apply) {
      for (let i = 0; i < fixed.length; i += 8) {
        const batch = fixed.slice(i, i + 8);
        const settled = await Promise.allSettled(
          batch.map((row) => svc.entities.User.update(row.user_id, { group_id: row.group_id }))
        );
        written += settled.filter((s) => s.status === 'fulfilled').length;
      }
    }

    if (apply && written > 0) {
      await writeAudit(svc, {
        actor: user,
        action: 'group_repair',
        targetType: 'group',
        targetId: null,
        targetLabel: 'Membership repair',
        before: null,
        after: { written, to_fix: fixed.length },
        detail: `${written} member${written === 1 ? '' : 's'} assigned to the group their sign-up code names`,
      });
    }

    return Response.json({
      applied: apply,
      members_scanned: users.filter((u) => u.role !== 'admin').length,
      already_grouped: alreadyGrouped.length,
      to_fix: fixed.length,
      written,
      fixed,
      left_alone: left,
    });
  } catch {
    return Response.json({ error: 'The repair pass failed' }, { status: 500 });
  }
}