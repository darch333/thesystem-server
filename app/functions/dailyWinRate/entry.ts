import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { readDeskStats, readDeskStatsByDay } from "../../shared/tracking/deskStats.ts";

// The day's record: how the signals of the day have gone so far.
//
// Every signal the desk posted today is counted, whatever any member did with
// it — this is the signals' own performance, not the members' trades.
//
// TODAY is the Dublin calendar day, 00:00 to 23:59 (Europe/Dublin, through the
// real time zone so the DST days are right). The desk runs 24 hours a day, so
// the day turns at midnight and the desk is at zero until its first result of
// the new day — there is no 06:00 hand-over and no hold-over of yesterday's
// numbers. All of it lives in shared/tracking/deskStats.ts, so the header chip,
// the performance panel and every design's board read the same boundary.
//
// The desk's win rule: reaching TP1 is a win, full stop. A signal that has
// touched TP1 counts as a win the moment it does — whether it is still running
// toward further targets, was stopped back to breakeven, or never reached
// another level. Only a stop hit before TP1 was ever touched is a loss, so a
// day where nothing has reached TP1 and nothing has been stopped out is not a
// 0% day, it is a day with no result.
//
// Everything is tallied per instrument: each signal counts against its own
// pair, never merged with another symbol's record.

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);

    // The desk belongs to signed-in members; nobody else reads its record.
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    // Counting happens here rather than in the browser. Service-role read: the
    // desk's own record, tallied per instrument — no individual signal is ever
    // handed to the browser from here.
    //
    // `period` picks the window: today (the default), the past two weeks, this
    // week, last week, this month or last month. Every one is counted by the
    // same rules, so a past week reads exactly like today does.
    const body = await req.json().catch(() => ({}));

    // The homepage's week chart asks for the same week split into its five
    // trading days; everything else reads exactly as it did.
    if (body?.week_days === true) {
      const week = await readDeskStatsByDay(base44.asServiceRole, Date.now());
      return Response.json(week);
    }

    const period = String(body?.period || "today");
    const day = await readDeskStats(base44.asServiceRole, period, Date.now());
    return Response.json(day);
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}