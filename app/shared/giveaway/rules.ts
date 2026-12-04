// ── The giveaway's clock and its one calculation ─────────────────────────────
//
// The window is IRISH time, always. The owner types a wall clock ("2026-11-16
// 00:00") and the server turns it into a fixed instant using the Europe/Dublin
// offset that applied on that date — so a winter giveaway and a summer giveaway
// both start at midnight in Dublin, never at midnight UTC.
//
// Nothing here reads the database or a broker: it is arithmetic, so the same
// rules can be used by the board, the admin screen and the proof harness.

export const GIVEAWAY_TZ = 'Europe/Dublin';

const str = (v: any) => (v === null || v === undefined ? '' : String(v));

export function r2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function dublinOffsetMs(ms: number): number {
  const dtf = new Intl.DateTimeFormat('en-GB', {
    timeZone: GIVEAWAY_TZ,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const p: any = {};
  for (const part of dtf.formatToParts(new Date(ms))) p[part.type] = part.value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - ms;
}

// "2026-11-16T00:00" typed as Irish time → the absolute instant.
export function dublinToUtc(local: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(str(local).trim());
  if (!m) return null;
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  let guess = naive;
  for (let i = 0; i < 2; i += 1) guess = naive - dublinOffsetMs(guess);
  return new Date(guess).toISOString();
}

// The instant → the wall clock an Irish member would read.
export function utcToDublin(iso: string): string {
  const ms = Date.parse(str(iso));
  if (!Number.isFinite(ms)) return '';
  const p: any = {};
  for (const part of new Intl.DateTimeFormat('en-GB', {
    timeZone: GIVEAWAY_TZ,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(ms))) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}T${p.hour % 24}:${p.minute}`;
}

export type GiveawayState = 'off' | 'upcoming' | 'live' | 'finished';

export function windowOf(g: any): { startMs: number; endMs: number } {
  return { startMs: Date.parse(str(g?.starts_at)), endMs: Date.parse(str(g?.ends_at)) };
}

export function stateOf(g: any, nowMs: number = Date.now()): GiveawayState {
  if (g?.active === false) return 'off';
  const { startMs, endMs } = windowOf(g);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 'off';
  if (nowMs < startMs) return 'upcoming';
  if (nowMs > endMs) return 'finished';
  return 'live';
}

// The days a closed position may belong to, as the stored day keys are written
// (UTC dates). The window's own instants are already absolute, so its first and
// last UTC dates bracket exactly the positions that closed inside it.
export function windowDays(g: any): { firstDay: string; lastDay: string } {
  const { startMs, endMs } = windowOf(g);
  return {
    firstDay: new Date(startMs).toISOString().slice(0, 10),
    lastDay: new Date(endMs).toISOString().slice(0, 10),
  };
}

export function insideWindow(g: any, iso: any): boolean {
  const ms = Date.parse(str(iso));
  const { startMs, endMs } = windowOf(g);
  return Number.isFinite(ms) && Number.isFinite(startMs) && ms >= startMs && ms <= endMs;
}

// ── The calculation, as one line the screen prints verbatim ──────────────────
//
//   gain % = profit inside the window ÷ balance at the start of the window
//
// and the start balance is the account as it stood when the window opened:
// what the balance is now, minus what the window itself earned, minus the money
// that was paid in or taken out inside it. A deposit therefore raises the
// balance and the money paid in by the same amount and cancels out — it can
// never move the percentage, in either direction.
export function openingBalance(balanceNow: number, profit: number, netCapital: number): number | null {
  if (!Number.isFinite(balanceNow)) return null;
  const start = balanceNow - profit - netCapital;
  return start > 0 ? r2(start) : null;
}

export function gainPct(profit: number, startBalance: number | null): number | null {
  if (startBalance == null || !(startBalance > 0)) return null;
  return r2((profit / startBalance) * 100);
}

// ── The gain, as the owner has decided it ───────────────────────────────────
//
//   gain % = profit inside the window ÷ (opening balance + deposits inside it)
//
// Withdrawals are NOT subtracted: money taken out does not make the money that
// traded any smaller. An account funded inside the window opens at 0, so its
// denominator is simply what was deposited — which is the whole point: a member
// who joins with a fresh deposit is measured against the money they put in, not
// against nothing.
export function gainOn(profit: number, denominator: number | null): number | null {
  if (denominator == null || !(denominator > 0)) return null;
  return r2((profit / denominator) * 100);
}

export function calculationLine(profit: number, startBalance: number | null, depositsInWindow: number): string {
  const opening = startBalance == null ? 'not readable yet' : `$${r2(startBalance).toFixed(2)}`;
  const deposits = depositsInWindow > 0 ? `+ $${r2(depositsInWindow).toFixed(2)} deposited inside the window` : '+ no deposits inside the window';
  return `Gain % = profit inside the window ($${r2(profit).toFixed(2)}) ÷ (opening balance ${opening} ${deposits}) — withdrawals are not subtracted.`;
}

// Two members with the same gain are separated by the higher number of winning
// trades, then by the earlier last close. Anything still level is a real tie and
// is handed to the owner to decide.
export function compareRows(a: any, b: any): number {
  const ga = Number(a?.gain_pct ?? -Infinity);
  const gb = Number(b?.gain_pct ?? -Infinity);
  if (gb !== ga) return gb - ga;
  const wa = Number(a?.wins || 0);
  const wb = Number(b?.wins || 0);
  if (wb !== wa) return wb - wa;
  const la = a?.last_close_ms == null ? Infinity : Number(a.last_close_ms);
  const lb = b?.last_close_ms == null ? Infinity : Number(b.last_close_ms);
  if (la !== lb) return la - lb;
  return str(a?.user_id).localeCompare(str(b?.user_id));
}

export function levelAfterBreaks(a: any, b: any): boolean {
  return (
    Number(a?.gain_pct ?? 0) === Number(b?.gain_pct ?? 0) &&
    Number(a?.wins || 0) === Number(b?.wins || 0) &&
    (a?.last_close_ms ?? null) === (b?.last_close_ms ?? null)
  );
}