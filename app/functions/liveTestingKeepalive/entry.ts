import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { LIVE_TESTING_LABEL } from '../../shared/fxrelayer/proxyPools.ts';
import { fxGet } from '../../shared/fxrelayer/urls.ts';

// Standalone five-minute keepalive for the LIVE TESTING account ONLY.
//
// Reads the account's exact stored session id (GET /sessions/{id}/account)
// every five minutes, keeping it under the idle expiry. It writes nothing at
// all — no bars, no session changes, no re-opens: a session that does not
// answer is reported, and recovery belongs to the next real reader. It touches
// nothing else: no trades, no orders, no other account.
export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const svc = base44.asServiceRole;
    const page = await svc.entities.FxAccount.filter({ label: LIVE_TESTING_LABEL }, { limit: 5 });
    const accounts: any[] = page?.items ?? page ?? [];

    const results: { id: string; ok: boolean; error: string | null }[] = [];
    for (const acc of accounts) {
      // No stored session — nothing to read.
      if (!acc.fx_session_id) continue;
      let ok = false;
      let error: string | null = null;
      try {
        const res = await fxGet(
          `/sessions/${encodeURIComponent(String(acc.fx_session_id))}/account`,
          {
            headers: { Authorization: `Bearer ${process.env.FXRELAYER_API_KEY}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
          },
        );
        ok = res.ok;
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch {
        error = 'timeout';
      }
      results.push({ id: acc.id, ok, error });
    }

    return Response.json({
      accounts: results.length,
      alive: results.filter((r) => r.ok).length,
      results,
    });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'LIVE TESTING keepalive failed' }, { status: 500 });
  }
}