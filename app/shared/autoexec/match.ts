// ── Auto execution: matching broker positions to signals ────────────────────
//
// Pure helpers, no imports: the broker's positions list is searched by the
// ticket this engine recorded, and by the signal key inside the order comment.
// Keeping them here means the matching rules can be tested without a broker and
// are identical on every path that needs them.

const num = (v: any): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function ticketOf(p: any): string | null {
  const t = p?.ticket ?? p?.position ?? p?.id ?? null;
  return t == null || t === '' ? null : String(t);
}

export function positionOf(positions: any[], ticket: any): any | null {
  if (ticket == null || ticket === '') return null;
  return (positions || []).find((p) => String(ticketOf(p) ?? '') === String(ticket)) || null;
}

// Positions this engine placed, found by the signal key inside the order
// comment: the broker's own list is the record, so a lost response can never
// leave an order unmatched — and no position without that key is ever matched.
export function positionsWithPrefix(positions: any[], prefix: string): any[] {
  if (!prefix) return [];
  return (positions || []).filter((p) => String(p?.comment ?? '').startsWith(prefix));
}

// The broker's own closing deal for one ticket, tolerantly read: each known
// field spelling is tried, and the LAST matching closing deal wins.
export function closingDealOf(deals: any[], ticket: any): { reason: string; price: number | null } | null {
  if (!Array.isArray(deals) || ticket == null) return null;
  let found: { reason: string; price: number | null } | null = null;
  for (const d of deals) {
    const pos = d?.position ?? d?.position_id ?? d?.positionId ?? d?.order ?? d?.ticket;
    if (String(pos ?? '') !== String(ticket)) continue;
    const entry = String(d?.entry ?? d?.entry_type ?? d?.entryType ?? d?.type ?? '').toLowerCase();
    const isOut = entry === 'out' || entry === 'out_by' || entry === '1' || entry.startsWith('out');
    if (!isOut) continue;
    found = {
      reason: String(d?.reason ?? d?.close_reason ?? d?.comment ?? '').toLowerCase(),
      price: num(d?.price),
    };
  }
  return found;
}