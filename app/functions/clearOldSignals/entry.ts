import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { effectiveDeskDay } from "../../shared/tracking/deskDay.ts";

// Manual board reset — admin only. The automatic rotation happens the moment
// the first signal of a new desk day lands (06:00 Europe/Dublin boundary); this
// endpoint archives whatever is still on the board by hand.
//
// Archived signals are NEVER deleted: each keeps its stored result and is
// marked with its desk day, so results history is preserved. The old nightly
// midnight wipe no longer runs.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));

    // The nightly schedule used to run this with no signed-in member; anyone
    // calling it signed-in must be an admin.
    const user = await base44.auth.me().catch(() => null);
    if (user && user.role !== 'admin') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const page = await base44.asServiceRole.entities.Signal.filter(
      { archived: { $ne: true } },
      { limit: 500, fields: ['id', 'board_day', 'created_date'] }
    );
    const board = page?.items || [];
    const days = [...new Set(board.map((s) => effectiveDeskDay(s)))].sort();

    if (body?.dryRun) {
      return Response.json({ dryRun: true, matched: board.length, days });
    }
    if (!board.length) {
      return Response.json({ archived: 0, days });
    }

    await base44.asServiceRole.entities.Signal.bulkUpdate(
      board.map((s) => ({ id: s.id, archived: true, archived_day: effectiveDeskDay(s) }))
    );
    return Response.json({ archived: board.length, days });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}