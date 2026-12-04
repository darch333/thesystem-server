// The scanner's success rate, measured the way the signals desk measures one.
//
// Three things make the figure honest:
//
// 1. A start point. The first call writes the moment this rule went live and the
//    record is never moved. Nothing shown before it is counted, so the figure
//    starts clean without a single old record being deleted.
// 2. Only signals that were actually drawn as a marker. The chart writes a
//    ScannerSignalShown record the moment a marker appears (markSignalShown);
//    a caught-but-never-shown setup has no record here and is left out of the
//    rate and out of every total.
// 3. The desk's own result rule, read rather than restated. A scanner row
//    reaches TP1 before its stop and is stored `won` — and it is never reopened,
//    so the win and the pips it earned stay counted afterwards. A row stopped
//    before TP1 is stored `lost`. A row still following price is `open` and is
//    not counted as either. Rows that ran past the time stop are not results and
//    are not counted.
//
// The window is the rolling last 24 hours, never a calendar day.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';

const DAY = 24 * 60 * 60 * 1000;
const START_KEY = 'scanner_rate_v1';

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const svc = base44.asServiceRole;
    const now = Date.now();

    // ── 1. The start point, written once and never moved.
    const startRes = await svc.entities.ScannerRateStart.filter({ key: START_KEY }, { limit: 1 });
    let start = startRes?.items?.[0];
    if (!start) {
      start = await svc.entities.ScannerRateStart.create({
        key: START_KEY,
        rule: 'shown-v1',
        started_at: new Date(now).toISOString(),
      });
    }

    const startedAt = Date.parse(start.started_at) || now;
    const from = new Date(Math.max(startedAt, now - DAY)).toISOString();

    // ── 2. Only markers shown inside the window, and after the start point.
    const shownRes = await svc.entities.ScannerSignalShown.filter(
      { shown_at: { $gte: from } },
      { limit: 200, sort: '-shown_at' },
    );
    const shown = shownRes?.items || [];
    const keys = [...new Set(shown.map((r) => r.signal_key).filter(Boolean))].slice(0, 200);

    // ── 3. Their stored results, joined once.
    const rows = keys.length
      ? (await svc.entities.ScannerSignal.filter({ signal_key: { $in: keys } }, { limit: 200 }))?.items || []
      : [];
    const byKey = new Map(rows.map((r) => [r.signal_key, r]));

    let wins = 0;
    let losses = 0;
    let open = 0;
    shown.forEach((s) => {
      const row = byKey.get(s.signal_key);
      if (!row) return; // the row is gone: nothing to grade
      if (row.status === 'won') wins += 1;
      else if (row.status === 'lost') losses += 1;
      else if (row.status === 'active') open += 1;
      // expired and anything else is not a result: not a win, not a loss
    });

    const graded = wins + losses;

    return Response.json({
      started_at: start.started_at,
      window_from: from,
      shown: shown.length,
      wins,
      losses,
      open,
      graded,
      rate: graded ? Math.round((wins / graded) * 100) : null,
      computed_at: new Date(now).toISOString(),
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}