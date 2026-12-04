// Execution speed: one row per broker action, written by the function that
// actually sent it. The timing is measured where the round trip happens — the
// member's swipe (or close, or break-even tap) to the broker's confirmation —
// so the desk reads real numbers rather than a browser estimate.
export type SpeedKind = 'open' | 'close' | 'partial_close' | 'breakeven';
export type SpeedResult = 'filled' | 'refused' | 'failed';

export type SpeedEntry = {
  kind: SpeedKind;
  result: SpeedResult;
  latency_ms?: number | null;
  instrument?: string | null;
  member?: { id?: string; full_name?: string; email?: string } | null;
  intent_id?: string | null;
  trade_id?: string | null;
  ticket?: string | number | null;
  sent_at?: string | null;
  confirmed_at?: string | null;
  detail?: string | null;
  // Every leg of the action, all on the server clock (the browser's own swipe
  // stamp is kept inside, labelled). Written as one object so the whole
  // timeline of a swipe is readable from its single speed record.
  steps?: Record<string, any> | null;
};

// Best effort on purpose: a timing record must never fail the trade it measures.
export async function recordSpeed(svc: any, entry: SpeedEntry): Promise<void> {
  const latency = Number(entry.latency_ms);
  if (!Number.isFinite(latency) || latency < 0) return;
  try {
    await svc.entities.TradeSpeed.create({
      kind: entry.kind,
      result: entry.result,
      latency_ms: Math.round(latency),
      instrument: entry.instrument || null,
      member_user_id: entry.member?.id || null,
      member_name: entry.member?.full_name || entry.member?.email || null,
      intent_id: entry.intent_id || null,
      trade_id: entry.trade_id || null,
      ticket: entry.ticket == null ? null : String(entry.ticket),
      sent_at: entry.sent_at || null,
      confirmed_at: entry.confirmed_at || null,
      detail: entry.detail || null,
      ...(entry.steps ? { steps: entry.steps } : {}),
    });
  } catch {}
}