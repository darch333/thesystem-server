import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { isOwnerId } from '../../shared/access/owner.ts';
import { writeAudit } from '../../shared/audit/log.ts';

// The owner's default Autocopier set-up link — the fallback for a client who has
// no group link of their own.
//
// Owner only, enforced HERE and nowhere else: the settings row itself is open to
// app admins for the app's other switches, so this function is what makes the
// set-up link the owner's alone. An empty value clears it, which is a real
// answer — the page then tells those clients to ask their IB.
const KEY = 'autocopier_setup_url';
const LABEL = 'Autocopier set-up link';

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (!isOwnerId(user.id)) {
      return Response.json({ error: 'Only the owner can set the set-up link' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const raw = String(body?.url ?? '').trim();
    let url = '';
    if (raw) {
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        return Response.json({ error: 'Enter a full link, starting with https://' }, { status: 400 });
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return Response.json({ error: 'Enter a full link, starting with https://' }, { status: 400 });
      }
      url = parsed.toString();
    }

    const svc = base44.asServiceRole;
    const page = await svc.entities.OwnerSetting
      .filter({ key: KEY }, { limit: 1 })
      .catch(() => ({ items: [] }));
    const row: any = ((page as any)?.items ?? page ?? [])[0] || null;
    const before = row?.autocopier_setup_url || '';

    if (row) await svc.entities.OwnerSetting.update(row.id, { autocopier_setup_url: url });
    else await svc.entities.OwnerSetting.create({ key: KEY, autocopier_setup_url: url });

    await writeAudit(svc, {
      actor: user,
      action: 'setting_change',
      targetType: 'setting',
      targetId: KEY,
      targetLabel: LABEL,
      before: { [KEY]: before },
      after: { [KEY]: url },
    });

    return Response.json({ ok: true, url });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 200) }, { status: 500 });
  }
}