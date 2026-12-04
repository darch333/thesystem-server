import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getSharedQuotes } from "../../shared/fxrelayer/liveFeed.ts";

// The shared quote cache.
//
// Every client reads live prices from here: one server-side cache, held in the
// QuoteCache entity, refreshed from FXRelayer at most once per second per
// symbol (and every 30 seconds while a market is shut). Overlapping clients
// share one upstream read, so no member's board ever hits FXRelayer directly.
// Candle building and persistence stay with fxLiveFeed and its schedule.
//
// A price read NEVER answers 500. A slow bridge, a refused store read or a
// session that will not resolve all end in the same place: whatever quotes did
// land, or the last prices the server served, marked stale, with the real cause
// alongside them. A screen can then say "Delayed" and keep working — which is
// what a 500 used to take away from it.

export default async function (req: Request): Promise<Response> {
  const base44 = createClientFromRequest(req);
  let user = null;
  try {
    user = await base44.auth.me();
  } catch {
    user = null;
  }
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const symbols = Array.isArray(body?.symbols) && body.symbols.length ? body.symbols : undefined;

  try {
    const { quotes, error, reentry, stale } = await getSharedQuotes(base44, symbols);
    return Response.json({
      quotes,
      error: error ?? null,
      stale: Boolean(stale),
      reentry: reentry || null,
      server_time: Date.now(),
    });
  } catch (error: any) {
    // The real cause is logged, and the member is answered, not failed.
    const cause = String(error?.message || error).slice(0, 300);
    console.log(`[quoteCache] read failed: ${cause}`);
    return Response.json({
      quotes: {},
      error: cause,
      stale: true,
      reentry: null,
      server_time: Date.now(),
    });
  }
}