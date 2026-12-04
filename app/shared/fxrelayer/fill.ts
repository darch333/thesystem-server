// The small vocabulary both halves of a swipe share: which intent states end
// the wait, which of them mean the broker filled the order, and the plain
// reads of a broker position. One copy, imported by the order function and the
// settle function, so the two can never read a fill differently.

export const TERMINAL_INTENT_STATES = new Set([
  'executed', 'filled', 'done', 'completed', 'applied',
  'rejected', 'failed', 'cancelled', 'expired', 'error',
]);

export const POSITIVE_INTENT_STATES = new Set([
  'executed', 'filled', 'done', 'completed', 'applied',
]);

export function num(v: any): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function ticketOf(p: any): any {
  return p?.ticket ?? p?.position ?? p?.id ?? null;
}

// A level is held only when the broker's own record carries it.
export function holdsLevel(p: any, key: 'sl' | 'tp', want: number | null): boolean {
  if (want == null) return true;
  const got = num(p?.[key]);
  return got != null && Math.abs(got - want) < 1e-4;
}