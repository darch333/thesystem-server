// The admin list of symbols whose candles keep coming back empty or malformed.
//
// The chart calls this once per failing series: action "log" upserts one
// record per SYMBOL:TIMEFRAME with a ten-minute cooldown so a busy board can
// never spam writes, and action "list" reads the whole list back for the Data
// Health tab.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';

const COOLDOWN_MS = 10 * 60 * 1000;

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'list');

    if (action === 'log') {
      const symbol = String(body?.symbol || '').trim().toUpperCase();
      const timeframe = String(body?.timeframe || '').trim().toUpperCase();
      const issue = String(body?.issue || 'No bars returned').slice(0, 200);
      if (!symbol || !timeframe) {
        return Response.json({ error: 'symbol and timeframe are required' }, { status: 400 });
      }
      const key = `${symbol}:${timeframe}`;
      const res = await base44.asServiceRole.entities.SymbolDataIssue.filter({ key }, { limit: 1 });
      const existing = (res?.items || [])[0];
      if (existing && existing.last_seen && Date.now() - Date.parse(existing.last_seen) < COOLDOWN_MS) {
        return Response.json({ ok: true, logged: false });
      }
      const now = new Date().toISOString();
      if (existing) {
        await base44.asServiceRole.entities.SymbolDataIssue.update(existing.id, {
          issue,
          hits: (Number(existing.hits) || 0) + 1,
          last_seen: now,
        });
      } else {
        await base44.asServiceRole.entities.SymbolDataIssue.create({
          key,
          symbol,
          timeframe,
          issue,
          hits: 1,
          first_seen: now,
          last_seen: now,
        });
      }
      return Response.json({ ok: true, logged: true });
    }

    const page = await base44.asServiceRole.entities.SymbolDataIssue.list({ sort: '-last_seen', limit: 200 });
    const items = page?.items ?? page ?? [];
    return Response.json({ ok: true, issues: items });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}