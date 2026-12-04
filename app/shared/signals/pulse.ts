// The board pulse.
//
// One small record that ticks whenever the desk board changes: a signal is
// created, deleted, archived or moved on by the tracker. Every open desk
// subscribes to it, so a new signal reaches every member in about a second
// instead of waiting for that member's own poll.
//
// It carries a timestamp and, at most, which signal moved — never a level, a
// channel or anything else off the signal itself. A failed tick is logged and
// swallowed: the pulse is a speed-up, and the desks' own slow poll stays the
// guarantee.

export const PULSE_KEY = "board";

export async function pulseBoard(svc: any, reason: string, signal?: any) {
  try {
    await svc.entities.SignalPulse.upsert(
      [
        {
          key: PULSE_KEY,
          rev: Date.now(),
          at: new Date().toISOString(),
          reason: String(reason || "changed"),
          signal_id: signal?.id ? String(signal.id) : "",
          pair: signal?.pair ? String(signal.pair) : "",
        },
      ],
      { key: "key" },
    );
  } catch (e: any) {
    console.warn(`[pulseBoard] ${reason} not sent: ${String(e?.message || e).slice(0, 120)}`);
  }
}