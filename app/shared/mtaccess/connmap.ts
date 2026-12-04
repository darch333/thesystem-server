import { classifyConnection, CONN_LABEL } from './connstate.ts';
import { mergedDetail } from './details.ts';

// ── The client details one IB may read, in one place ─────────────────────────
//
// A client's phone, MT5 login, MT5 server, access code and connection state are
// spread across their user record, their MT5 access request and their group join
// request. This reads all three once and answers with one row per client, so
// every screen shows the same values and the same state.
//
// The MT5 password is never copied out of the record it is stored in: this
// returns only the fields listed below, so no caller can be handed it by
// accident. "Not provided" is written as a real value rather than a blank.

export interface ClientDetail {
  email: string;
  phone: string;
  mt5_login: string;
  mt5_server: string;
  account_name: string;
  access_code: string;
  connection: string;
  connection_label: string;
  connection_reason: string;
}

const str = (v: any) => String(v ?? '').trim();
const NONE = 'Not provided';

// The newest request per client — it holds the details they last submitted.
function newestByUser(rows: any[]) {
  const map: Record<string, any> = {};
  for (const row of rows) {
    const id = str(row?.user_id);
    if (!id || map[id]) continue;
    map[id] = row;
  }
  return map;
}

/**
 * Read the details for a set of clients. One MT5-request read and one join
 * request read, whatever the number of clients.
 */
export async function clientDetails(svc: any, userIds: string[], usersById: Record<string, any> = {}) {
  const ids = Array.from(new Set((userIds || []).map(str).filter(Boolean)));
  const out: Record<string, ClientDetail> = {};
  if (!ids.length) return out;

  const pageOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);
  const [mtPage, joinPage] = await Promise.all([
    svc.entities.MTAccessRequest
      .filter({ user_id: { $in: ids } }, { sort: '-created_date', limit: Math.min(ids.length * 3, 400) })
      .catch(() => null),
    svc.entities.ClientRequest
      .filter({ user_id: { $in: ids } }, { sort: '-created_date', limit: Math.min(ids.length * 3, 400) })
      .catch(() => null),
  ]);
  const mt = newestByUser(pageOf(mtPage));
  const join = newestByUser(pageOf(joinPage));

  for (const id of ids) {
    const req = mt[id] || null;
    const cr = join[id] || null;
    const member = usersById[id] || null;
    const conn = classifyConnection(req, member);
    // The client's own record is read last, as the copy that a completed form
    // always writes — so a detail saved there shows even when the request row
    // holding it was never created for them.
    const d = mergedDetail(member, req ? [req] : [], cr ? [cr] : []);
    out[id] = {
      email: d.email || NONE,
      phone: d.phone || NONE,
      mt5_login: d.mt5_login || NONE,
      mt5_server: d.mt5_server || NONE,
      account_name: d.account_name || NONE,
      access_code: d.access_code || NONE,
      connection: conn.state,
      connection_label: CONN_LABEL[conn.state] || conn.label,
      connection_reason: conn.reason || '',
    };
  }
  return out;
}

/** Merge those details onto a list of client rows, never overwriting a real value. */
export function withDetails(rows: any[], details: Record<string, ClientDetail>) {
  return (rows || []).map((row: any) => {
    const d = details[str(row?.user_id)] || null;
    if (!d) return row;
    return {
      ...row,
      email: row?.email || d.email,
      phone: row?.phone || d.phone,
      mt5_login: str(row?.mt5_login) || d.mt5_login,
      mt5_server: str(row?.mt5_server) || d.mt5_server,
      account_name: str(row?.account_name) || str(row?.name) || d.account_name,
      access_code: str(row?.access_code) || d.access_code,
      group_code: str(row?.group_code) || d.access_code,
      connection: d.connection,
      connection_label: d.connection_label,
      connection_reason: d.connection_reason,
    };
  });
}