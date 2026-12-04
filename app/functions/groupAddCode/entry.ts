import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { writeAudit } from '../../shared/audit/log.ts';
import { addCodeToGroup } from '../../shared/groups/addCode.ts';

// Add another access code to a group. The permission, the code rules and the
// write all live in shared/groups/addCode.ts, so the portal, Admin Control and
// the end-to-end proof exercise one code path rather than three copies of it.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    const body = await req.json().catch(() => ({}));
    const groupId = String(body?.group_id || '');

    const svc = base44.asServiceRole;
    const out = await addCodeToGroup(svc, user, groupId, body?.code);
    if (!out.ok) return Response.json({ error: out.error }, { status: out.status });

    await writeAudit(svc, {
      actor: user,
      action: 'group_add_code',
      targetType: 'group',
      targetId: out.group?.id || groupId,
      targetLabel: out.group?.name || 'Group',
      before: { extra_codes: (out.extras || []).filter((c) => c !== out.code) },
      after: { extra_codes: out.extras || [] },
    });

    return Response.json({ ok: true, code: out.code, group: out.group });
  } catch {
    return Response.json({ error: 'Could not add that access code' }, { status: 500 });
  }
}