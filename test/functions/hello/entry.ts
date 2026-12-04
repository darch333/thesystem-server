import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
export default async function (req: Request): Promise<Response> {
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me().catch(() => null);
  const body = await req.json().catch(() => ({}));
  await base44.asServiceRole.entities.RuntimeCache.upsert([{ key: 'fn:hello', payload: String(body.n ?? 0) }], { key: 'key' });
  const mine = user ? await base44.entities.NotificationSetting.filter({}) : [];
  return Response.json({ who: user?.email ?? null, secret: secrets.get('TEST_SECRET') ?? null, mine: mine.length });
}
