import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { freezeBoard, boardKey } from '../../shared/giveaway/board.ts';
import { stateOf } from '../../shared/giveaway/rules.ts';
import { settleWinner } from '../../shared/giveaway/winner.ts';

// The final read, at the close of an auto-entry giveaway.
//
// One call, once: it takes the last ranking from the stored figures, saves it as
// the frozen snapshot, stamps the giveaway as frozen, then settles the winner
// from that frozen board and tells the owner exactly once.
//
// It is safe to call twice: a giveaway already frozen is never recomputed, and
// one whose winner has been settled sends nothing again. A giveaway that froze
// but never notified (a crash between the two) is settled on the next run.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const wanted = String(body?.giveaway_id || '');
    const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);

    const all = rowsOf(await svc.entities.Giveaway.list({ sort: 'starts_at', limit: 50 }));
    const due = all.filter((g: any) => (
      g.auto_enter === true &&
      stateOf(g) === 'finished' &&
      (!wanted || String(g.id) === wanted) &&
      // Still to freeze, or frozen but the winner was never settled.
      (!g.board_frozen_at || !g.winner_notified_at)
    ));

    const frozen: any[] = [];
    const winners: any[] = [];
    for (const g of due) {
      let rows: any[] | null = null;
      if (!g.board_frozen_at) {
        const board = await freezeBoard(svc, g);
        rows = board.rows;
        const leader = (Array.isArray(board.rows) ? board.rows : []).find((r: any) => Number(r.rank) === 1);
        frozen.push({
          giveaway_id: String(g.id),
          at: board.at,
          rows: board.rows.length,
          leader: leader?.name || null,
        });
      }
      // The winner comes from the frozen board, ranked exactly as the board
      // ranked it — nothing is recalculated here.
      const settled = await settleWinner(svc, g, rows || undefined);
      winners.push({ giveaway_id: String(g.id), ...settled });
    }

    const skipped = all
      .filter((g: any) => g.auto_enter === true && (!wanted || String(g.id) === wanted))
      .filter((g: any) => !due.some((d: any) => String(d.id) === String(g.id)))
      .map((g: any) => ({
        giveaway_id: String(g.id),
        state: stateOf(g),
        already_frozen: !!g.board_frozen_at,
        winner_settled: !!g.winner_notified_at,
      }));

    return Response.json({
      ok: true,
      frozen,
      winners,
      skipped,
      // Read back so the caller can see the snapshot it just took.
      boards: frozen.map((f: any) => boardKey(f.giveaway_id)),
    });
  } catch (error) {
    return Response.json({ error: String((error as any)?.message || error) }, { status: 500 });
  }
}