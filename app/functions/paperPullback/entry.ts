import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { livePass, replayPass } from "../../shared/paper/run.ts";

// The XAU M5 pullback paper pass.
//
// It only ever reads stored gold candles and writes PaperPullback rows for this
// one strategy: nothing here publishes, places, copies, draws or notifies, and
// no scanner signal, setup, stat or existing record is touched.
//
// mode "run"    — decide at the last closed M5 bars and follow open paper
//                 signals (this is what the scanner cycle calls).
// mode "replay" — walk the stored history read-only; writes nothing at all.
// dryRun: true  — decide exactly as a live pass would, but write nothing.

export default async function (req: Request): Promise<Response> {
  const base44 = createClientFromRequest(req);
  const body = await req.json().catch(() => ({}));

  const user = await base44.auth.me().catch((e: any) => (e?.status === 401 ? null : Promise.reject(e)));
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

  try {
    if (body?.mode === 'replay') {
      const days = Math.min(Math.max(Number(body?.days) || 3, 1), 10);
      return Response.json(await replayPass(base44, days));
    }
    return Response.json(await livePass(base44, { write: body?.dryRun !== true }));
  } catch (error: any) {
    // A paper pass must never break the scanner cycle step that calls it.
    return Response.json({ ok: false, strategy: 'XAU M5 pullback', error: error.message });
  }
}