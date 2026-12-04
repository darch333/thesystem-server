import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { requireAdmin } from '../../shared/access/admin.ts';
import { writeAudit } from '../../shared/audit/log.ts';

// The app-wide switches an admin changes from Admin Control, written through
// the server so the change is checked and logged like every other admin action.
//
// Only these keys are accepted, each with its own boolean — the switch list is
// closed on purpose, so this function can never be used to write an arbitrary
// setting row:
//   studio_chart_for_members — the default chart layout new members get
//   show_stocks              — whether stocks and ETFs are offered in pickers
const SWITCHES: Record<string, string> = {
  studio_chart_for_members: 'Studio chart for members',
  show_stocks: 'Show stocks and ETFs',
};

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const gate = await requireAdmin(base44);
    if (!gate.ok) return gate.response;
    const user = gate.user;

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const key = String(body.key || '');
    if (!SWITCHES[key]) return Response.json({ error: 'Unknown setting' }, { status: 400 });
    if (typeof body.value !== 'boolean') {
      return Response.json({ error: 'value must be true or false' }, { status: 400 });
    }
    const value = body.value;

    const page = await svc.entities.OwnerSetting
      .filter({ key }, { limit: 1 })
      .catch(() => ({ items: [] }));
    const row = (page.items || [])[0] || null;
    const before = row ? row[key] : null;

    if (row) await svc.entities.OwnerSetting.update(row.id, { [key]: value });
    else await svc.entities.OwnerSetting.create({ key, [key]: value });

    await writeAudit(svc, {
      actor: user,
      action: 'setting_change',
      targetType: 'setting',
      targetId: key,
      targetLabel: SWITCHES[key],
      before: { [key]: before },
      after: { [key]: value },
    });

    return Response.json({ ok: true, key, value });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not save that switch' }, { status: 500 });
  }
}