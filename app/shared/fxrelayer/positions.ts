// Shared helpers for reading and matching a broker's open positions across
// the FXRelayer action functions (breakeven, target change, close). One copy,
// so matching rules stay identical everywhere.

export function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function ticketOf(p) {
  return p?.ticket ?? p?.position ?? p?.id ?? null;
}

export function dirOf(p) {
  const t = p?.type;
  if (t === 0) return 'buy';
  if (t === 1) return 'sell';
  return String(t ?? '').toLowerCase();
}

// Matches a position against a filter of symbol, direction, entry price and
// lot size — used by flows that never saw the broker's ticket.
export function matches(p, f) {
  if (String(p.symbol || '').toUpperCase() !== String(f.symbol || '').toUpperCase()) return false;
  if (f.direction) {
    const dir = dirOf(p);
    if (dir && dir !== String(f.direction).toLowerCase()) return false;
  }
  if (f.entry != null) {
    const open = num(p.open_price ?? p.price_open);
    if (open == null || Math.abs(open - f.entry) > Math.max(0.0001, Math.abs(f.entry) * 0.002)) return false;
  }
  if (f.volume != null) {
    const v = num(p.volume);
    if (v == null || Math.abs(v - f.volume) > 0.0001) return false;
  }
  return true;
}

// Two prices count as the same when they agree to within floating-point noise
// of the instrument's magnitude.
export function samePrice(a, b) {
  return a != null && b != null && Math.abs(a - b) <= Math.max(0.00001, Math.abs(b) * 0.00001);
}