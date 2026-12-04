// READING BROKER HISTORY THROUGH A SESSION THAT IS ALREADY LIVE.
//
// This helper only ever LOOKS: it lists the sessions the API key holds and
// returns the id of one that the broker itself reports as alive. It never
// opens, closes, re-opens, resets or rebinds anything, and it never calls the
// ensure/adopt helpers — those can create a session, and a history read must
// never be the reason one exists.
//
// A 502, a 504 or a timed-out listing is an UNKNOWN answer about the list, not
// "no sessions": the list is asked again a few times before the caller is told
// there is nothing live. A listing that reads cleanly and contains no live
// session is the one case that ends in "nothing is open".
import { secrets } from 'base44:runtime';
import { fxGet } from './urls.ts';

const LIST_ATTEMPTS = 4;
// Waits before each repeat listing. The first read is immediate; the repeats
// give a flapping gateway time to come back rather than reading a 502 as truth.
const LIST_GAPS_MS = [0, 2000, 5000, 10000];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface LiveSessionResult {
  ok: boolean;
  sessionId?: string;
  live?: number;
  total?: number;
  login?: string;
  error?: string;
}

export async function liveSessionOnly(): Promise<LiveSessionResult> {
  let lastError = 'no answer from the session listing';
  for (let attempt = 0; attempt < LIST_ATTEMPTS; attempt += 1) {
    if (LIST_GAPS_MS[attempt]) await sleep(LIST_GAPS_MS[attempt]);
    let res: Response;
    try {
      res = await fxGet('/sessions', {
        headers: {
          Authorization: `Bearer ${secrets.get('FXRELAYER_API_KEY')}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch (e: any) {
      // A timeout says nothing about what is open — ask again.
      lastError = `session listing timed out (${String(e?.message || e).slice(0, 90)})`;
      continue;
    }
    if (!res.ok) {
      // 502 / 504 / 429 / anything else: the list is unknown, never "empty".
      lastError = `session listing answered HTTP ${res.status}`;
      continue;
    }
    const data = await res.json().catch(() => null);
    if (data == null) {
      lastError = 'session listing body could not be read';
      continue;
    }
    const list: any[] = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
    const live = list.filter((s) => s && s.alive === true && s.id);
    if (!live.length) {
      return {
        ok: false,
        live: 0,
        total: list.length,
        error: 'No live FXRelayer session — nothing is currently open to read history through',
      };
    }
    // One session is enough: bars are account-agnostic market data, and using a
    // second one would only double the broker traffic.
    const chosen = live[0];
    return {
      ok: true,
      sessionId: String(chosen.id),
      live: live.length,
      total: list.length,
      login: String(chosen.login ?? chosen.login_str ?? ''),
    };
  }
  return { ok: false, error: `Could not read the session list — ${lastError}` };
}