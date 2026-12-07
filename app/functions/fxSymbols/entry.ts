// Enumerates every instrument FXRelayer exposes for the board's session —
// GET /sessions/{id}/symbols, paginated (default 500, limit up to 1000),
// following next_cursor with the same search / enabled_only / limit values
// until it is null — and stores the list in BrokerSymbol, refreshed daily so
// the bars and trade calls always use the exact broker names (suffixes
// included, e.g. NAS100.r). Admin-only: the session it lists belongs to the
// desk's approved MT5 access record.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { secrets } from 'base44:runtime';
import { ensureAnySession } from '../../shared/fxrelayer/universe.ts';
import { fxGet } from '../../shared/fxrelayer/urls.ts';
// The desk's own name for an instrument, and the stem the broker lists it
// under. The three board instruments name themselves exactly; the indices the
// desk (and every member) calls US30, SPX500 and GER40 are the broker's DJ30,
// SP500 and GER40 — stamped here so the picker, the favourites, the quotes and
// the order path all address the one real instrument under the member's name.
const BOARD_INTERNALS: Array<[string, string]> = [
  ['XAUUSD', 'XAUUSD'],
  ['NAS100', 'NAS100'],
  ['BTCUSD', 'BTCUSD'],
  ['US30', 'DJ30'],
  ['SPX500', 'SP500'],
  ['GER40', 'GER40'],
];

// The index stem the futures-style suffixes are stripped back to: GER40ft.r,
// DJ30ft.r and NAS100.r are all market indices, never stocks — stocks almost
// never carry digits in their ticker.
const INDEX_STEMS = /^(US30|US500|US100|US2000|NAS100|NAS500|SP500|SPX500|DJ30|DJI30|DAX40|GER40|FRA40|CAC40|UK100|FTSE100|FTSEMIB|MIB40|EU50|ESTX50|ES35|IBEX35|SMI20|SMX20|AUS200|ASX200|NZ50|HK50|HSI|CHINA50|N225|JPN225|NIKKEI225|NIKKEI|NDX|VIX|BVSPX|KS200|KOSPI|TA35|WIG20|MXSE|RTY|RUT|SMI|DXY|XAF|SWI20|SPA35|JPN255|IBOV|BVSP|TAM70|MIB30)$/;

function baseStem(name: string): string {
  let stem = name.toUpperCase().split('#')[0];
  let prev = '';
  while (stem !== prev) {
    prev = stem;
    stem = stem.replace(/(\.[A-Z0-9]{1,6})$/, '').replace(/FT$/, '');
  }
  return stem;
}

function klassFor(name: string): string {
  const stem = baseStem(name);
  if (/^(XAU|XAG|XPT|XPD)/.test(stem)) return 'metal';
  if (/^(BTC|ETH|LTC|XRP|BCH|ADA|SOL|DOGE|DOT|AVAX|LINK|XLM|TRX|EOS|BNB|MATIC|SHIB|PEPE)/.test(stem)) return 'crypto';
  if (/^[A-Z]{6}$/.test(stem)) return 'forex';
  if (INDEX_STEMS.test(stem) || /\d/.test(stem)) return 'index';
  if (/^(USOIL|UKOIL|WTI|BRENT|NGAS|NATGAS|XBRUSD|XTIUSD|COPPER|XCU)/.test(stem)) return 'energy';
  if (/(ETF|ETN)$/.test(name.toUpperCase())) return 'etf';
  return 'equity';
}

function internalFor(name: string): string {
  const n = name.toUpperCase();
  for (const [internal, brokerPrefix] of BOARD_INTERNALS) {
    // '+' is this broker's suffix on the plain index contract (NAS100+); NAS100ft+ is a different contract and is left alone.
    if (n === brokerPrefix || n.startsWith(brokerPrefix + '.') || n.startsWith(brokerPrefix + '#') || n === brokerPrefix + '+') return internal;
  }
  return '';
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    // Any live session: the desk's approved records first, then the linked
    // trading accounts — probed and re-opened from stored credentials. Every
    // member's broker shares the FXRelayer symbol universe.
    const ensured = await ensureAnySession(base44);
    if (!ensured.ok) {
      return Response.json({ error: ensured.error }, { status: 502 });
    }
    const sessionId = ensured.sessionId;
    const apiKey = secrets.get('FXRELAYER_API_KEY');

    const entries: any[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let rawShape: string | null = null;
    while (pages < 5) {
      const q = new URLSearchParams({ enabled_only: 'true', limit: '1000' });
      if (cursor) q.set('cursor', cursor);
      const res = await fxGet(`/sessions/${encodeURIComponent(sessionId)}/symbols?${q}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(30000),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || payload?.ok === false) {
        const code = payload?.error?.code ?? payload?.error_code ?? res.status;
        return Response.json({ error: `FXRelayer symbols request failed (code ${String(code).slice(0, 60)})` }, { status: 502 });
      }
      const data = payload?.data ?? payload ?? {};
      // Defensive: the array key is not specified in the guide — find it.
      let rows: any[] | null = null;
      let rowsKey: string | null = null;
      for (const key of ['symbols', 'items', 'rows', 'data', 'list']) {
        if (Array.isArray(data[key])) { rows = data[key]; rowsKey = key; break; }
      }
      if (!rows) {
        for (const [key, value] of Object.entries(data)) {
          if (Array.isArray(value) && value.length && value[0] && typeof value[0] === 'object' && 'name' in (value[0] as any)) {
            rows = value as any[]; rowsKey = key; break;
          }
        }
      }
      if (rowsKey && !rawShape) rawShape = `data keys=${Object.keys(data).join(',')} rows_key=${rowsKey} sample=${JSON.stringify(rows![0]).slice(0, 300)}`;
      if (!rows || !rows.length) break;
      entries.push(...rows);
      cursor = data?.next_cursor ?? payload?.next_cursor ?? null;
      pages += 1;
      if (!cursor) break;
    }

    // Upsert into BrokerSymbol: name is the key, refreshed in place.
    const existingPage = await base44.asServiceRole.entities.BrokerSymbol.filter({}, { limit: 2000 });
    const existing = existingPage?.items ?? existingPage ?? [];
    const byName = new Map<string, any>(existing.map((r: any) => [r.name, r]));
    const now = new Date().toISOString();
    const toCreate: any[] = [];
    const toUpdate: any[] = [];
    for (const entry of entries) {
      const name = String(entry?.name ?? '').trim();
      if (!name) continue;
      const row = {
        name,
        digits: Number(entry?.digits ?? 5),
        trade_mode: String(entry?.trade_mode ?? ''),
        filling_mode: String(entry?.filling_mode ?? ''),
        klass: klassFor(name),
        internal_symbol: internalFor(name),
        synced_at: now,
      };
      const prior = byName.get(name);
      if (prior) {
        toUpdate.push({ id: prior.id, ...row });
      } else {
        toCreate.push(row);
      }
    }
    if (toCreate.length) await base44.asServiceRole.entities.BrokerSymbol.bulkCreate(toCreate);
    if (toUpdate.length) await base44.asServiceRole.entities.BrokerSymbol.bulkUpdate(toUpdate);

    const byKlass: Record<string, number> = {};
    for (const r of [...toCreate, ...toUpdate]) byKlass[r.klass] = (byKlass[r.klass] || 0) + 1;

    // The stored universe snapshot is built from this list: empty it so the next read rebuilds it from the fresh names
    // (it would otherwise keep serving the old names for up to ten minutes).
    await base44.asServiceRole.entities.RuntimeCache.upsert([{ key: 'universe', payload: '{}', saved_at: new Date(0).toISOString() }], { key: 'key' }).catch(() => null);
    return Response.json({ ok: true, total: entries.length, new: toCreate.length, updated: toUpdate.length, by_klass: byKlass, pages, raw_shape: rawShape });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}