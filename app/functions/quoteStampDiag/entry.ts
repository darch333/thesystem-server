// A one-off, READ-ONLY diagnostic: what does the broker actually stamp a price
// with, and what does the parser make of it?
//
// Owner only. It opens ONE stream cycle on the engine's EXISTING session (it
// never creates, re-opens or closes a session, and refuses if there is none),
// captures the first raw tick verbatim, and makes ONE REST quote read on that
// same session. It places no order, writes no entity, changes no switch and
// sends nothing to Telegram, email or push. Its only output is the response.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
import { runStreamCycle } from '../../shared/fxrelayer/stream.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';
import { readSetting } from '../../shared/autoexec/store.ts';
import { getBrokerClockOffset, getBrokerClockNote } from '../../shared/fxrelayer/clock.ts';

export default async function (req: Request): Promise<Response> {
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me().catch(() => null);
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const svc = base44.asServiceRole;
  const setting = await readSetting(svc);
  if (String(setting?.owner_user_id || '') !== String(user.id)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }
  const sessionId = String(setting?.session_id || '');
  if (!sessionId) {
    return Response.json({ ok: false, error: 'The engine holds no session — nothing was read, and none was opened.' });
  }

  const apiKey = secrets.get('FXRELAYER_API_KEY');
  if (!apiKey) return Response.json({ ok: false, error: 'No relay key configured.' });

  const cacheRow = (await svc.entities.QuoteCache.filter({ symbol: 'XAUUSD' }, { limit: 1 }))?.items?.[0] || null;
  const broker = String(cacheRow?.broker_symbol || 'XAUUSD');

  // ── ONE stream tick, exactly as it arrived ────────────────────────────────
  const ticks: any[] = [];
  const received: number[] = [];
  const cycle = await runStreamCycle({
    apiKey,
    sessionId,
    brokers: [broker],
    holdMs: 12000,
    cycle: 1,
    onTicks: (batch: any[]) => {
      for (const t of batch || []) {
        if (ticks.length < 3) {
          ticks.push(t);
          received.push(Date.now());
        }
      }
    },
  }).catch((e: any) => ({ error: String(e?.message || e) } as any));

  // ── ONE direct price read on the same session ─────────────────────────────
  const restAt = Date.now();
  let rest: any = null;
  try {
    rest = await fxSessionFetch(sessionId, `quote/${encodeURIComponent(broker)}`, { retries: 0, priority: true });
  } catch (e: any) {
    rest = { error: String(e?.message || e), status: e?.status ?? null };
  }

  return Response.json({
    ok: true,
    broker,
    session_reused: `${sessionId.slice(0, 5)}…${sessionId.slice(-4)}`,
    server_now: Date.now(),
    server_now_utc: new Date().toISOString(),
    offset_in_force_ms: getBrokerClockOffset(),
    offset_note: getBrokerClockNote(),
    cached_row_offset_ms: cacheRow?.clock_offset_ms ?? null,
    stream: {
      connected: (cycle as any)?.connected ?? null,
      messages: (cycle as any)?.messages ?? null,
      error: (cycle as any)?.error ?? (cycle as any)?.lastError ?? null,
      ticks,
      received,
    },
    rest: { at: restAt, payload: rest },
  });
}