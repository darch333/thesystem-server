// The economic calendar for the app, read once and shared.
//
// GET /news/forex on the relay REST base — same API key, same address, no MT5
// session and no proxy: this endpoint needs neither. All impacts and currencies
// arrive in the single call and are filtered in the app. The copy is cached for
// the whole app and refreshed at most once every five minutes by the shared
// module, so no member, screen or viewer can ever trigger a relay read.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { readForexNews } from '../../shared/news/forex.ts';

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e: any) => (e?.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const result = await readForexNews(base44);
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error: any) {
    return Response.json({
      ok: false,
      unavailable: true,
      events: [],
      meta: null,
      reason: String(error?.message || error).slice(0, 200),
    }, { status: 500 });
  }
}