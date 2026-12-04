// ── Auto execution: the pass record, the stream's health, the slow-pass note ──
//
// Nothing in this file decides anything about a trade. It records what already
// happened so a slow or silent engine is visible instead of invisible, and it
// writes the two facts the owner's health panel shows:
//
//   EnginePassLog    one small row per pass: trigger, duration, whether it
//                    finished, what it sent, and why it stopped.
//   autoexec:stream  one RuntimeCache row: is the price stream connected, since
//                    when, and when the last usable price arrived.

import { PASS_SLOW_MS } from './config.ts';
import { alertOwner } from './alerts.ts';

const STREAM_KEY = 'autoexec:stream';
const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

// One row per pass. Never throws: a log that cannot be written must never stop
// a pass, and a pass that ran is never blocked by its own bookkeeping.
export async function recordPass(
  svc: any,
  pass: { trigger: string; signal_id?: string | null; ms: number; ok: boolean; error?: string | null; sent?: number; waiting?: number },
): Promise<void> {
  const ms = Math.max(0, Math.round(Number(pass?.ms) || 0));
  const slow = ms > PASS_SLOW_MS;
  await svc.entities.EnginePassLog
    .create({
      at: new Date().toISOString(),
      trigger: String(pass?.trigger || 'tick'),
      signal_id: pass?.signal_id ? String(pass.signal_id) : null,
      ms,
      ok: pass?.ok !== false,
      error: pass?.error ? String(pass.error).slice(0, 300) : null,
      sent: Number(pass?.sent) || 0,
      waiting: Number(pass?.waiting) || 0,
      slow,
    })
    .catch(() => null);

  // A slow pass, told once per ten minutes per trigger — grouped, so a heavy
  // minute cannot flood the phone.
  if (slow) {
    const bucket = Math.floor(Date.now() / (10 * 60 * 1000));
    await alertOwner(svc, {
      type: 'pass_slow',
      eventId: `slow:${bucket}:${String(pass?.trigger || 'tick')}`,
      title: 'Auto execution — a slow pass',
      body: `A ${String(pass?.trigger || 'tick')} pass took ${(ms / 1000).toFixed(1)} seconds. The engine is still working; the sweep repeats every 20 seconds, so nothing is left unread.`,
    }).catch(() => null);
  }
}

// ── The price stream's own state ────────────────────────────────────────────
export interface StreamHealth {
  connected: boolean;
  since: number | null;      // when it last became connected (or went down)
  last_price_ts: number | null;
  symbols: string[];
  at: number | null;
}

async function readStreamRow(svc: any) {
  try {
    return rowsOf(await svc.entities.RuntimeCache.filter({ key: STREAM_KEY }, { limit: 1 }))[0] || null;
  } catch {
    return null;
  }
}

// Merge-write, so the tick handler and the watchdog never wipe each other.
export async function recordStream(svc: any, patch: Partial<StreamHealth>): Promise<void> {
  try {
    const row = await readStreamRow(svc);
    let held: any = {};
    if (row?.payload) {
      try {
        held = JSON.parse(String(row.payload)) || {};
      } catch {
        held = {};
      }
    }
    const next = { ...held, ...patch, at: Date.now() };
    const body = { payload: JSON.stringify(next), saved_at: new Date().toISOString() };
    if (row?.id) await svc.entities.RuntimeCache.update(row.id, body);
    else await svc.entities.RuntimeCache.create({ key: STREAM_KEY, ...body });
  } catch {
    /* a health row that cannot be written costs nothing but a blank panel field */
  }
}

export async function readStreamHealth(svc: any): Promise<StreamHealth> {
  const row = await readStreamRow(svc);
  if (!row?.payload) return { connected: false, since: null, last_price_ts: null, symbols: [], at: null };
  try {
    const held = JSON.parse(String(row.payload)) || {};
    return {
      connected: held.connected === true,
      since: Number(held.since) || null,
      last_price_ts: Number(held.last_price_ts) || null,
      symbols: Array.isArray(held.symbols) ? held.symbols.map(String) : [],
      at: Number(held.at) || null,
    };
  } catch {
    return { connected: false, since: null, last_price_ts: null, symbols: [], at: null };
  }
}