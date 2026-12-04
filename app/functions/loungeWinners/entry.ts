import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { loadLounge, recordWinners } from '../../shared/lounge/board.ts';

// Crowns the winners of periods that have already finished.
//
// This is the scheduled half of the lounge: it runs on its own so a week or a
// month that ends while nobody has the room open still gets its winner written
// at the moment the period closed. A period with no closed trade crowns
// nobody, and a recorded winner is never rewritten. The lounge's own load does
// the same sweep, so a missed run catches up on the next open.
export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const svc = base44.asServiceRole;
    const ctx = await loadLounge(svc);
    const fresh = await recordWinners(svc, ctx, Date.now());

    return Response.json({
      recorded: fresh.length,
      winners: fresh.map((w) => ({ period: w.period_label, board: w.board, name: w.name, profit_pct: w.profit_pct })),
    });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'Could not record the winners' }, { status: 500 });
  }
}