// Records that a scanner signal was actually drawn as a marker on the chart.
//
// The chart calls this the moment a marker appears. A signal that the scanner
// caught but never displayed has no record here, and the success rate leaves it
// out completely — the rate is measured only on setups the member was shown.
//
// The write is idempotent: the signal's id is the key, so a marker redrawn on
// every render, every instrument and every reload is recorded once. Only a
// signal that exists is accepted, and only its own stored terms are copied —
// nothing the caller sends is trusted beyond the id.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const { id } = await req.json().catch(() => ({}));
    if (!id || typeof id !== 'string') return Response.json({ error: 'id is required' }, { status: 400 });

    const svc = base44.asServiceRole;
    const signal = await svc.entities.ScannerSignal
      .get(id)
      .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!signal) return Response.json({ error: 'Not found' }, { status: 404 });

    const already = await svc.entities.ScannerSignalShown.filter({ key: id }, { limit: 1 });
    const existing = already?.items?.[0];
    if (existing) return Response.json({ recorded: false, shown_at: existing.shown_at });

    const record = await svc.entities.ScannerSignalShown.create({
      key: id,
      signal_key: signal.signal_key,
      symbol: signal.symbol,
      timeframe: signal.timeframe,
      direction: signal.direction,
      shown_at: new Date().toISOString(),
      candle_time: signal.candle_time,
      entry_price: signal.entry_price,
      stop_price: signal.invalidation,
      targets: Array.isArray(signal.targets) ? signal.targets : [],
    });

    return Response.json({ recorded: true, shown_at: record.shown_at });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}