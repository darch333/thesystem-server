import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
import { readOwnerAlert, sendOwnerAlert } from '../../shared/telegram/ownerAlert.ts';

// "A signal never shows late in silence."
//
// A desk that first shows a signal more than ten seconds after it was saved
// calls this once, with that signal's id. The time is measured on the server
// clock from the signal's own saved stamp — the caller's figure is never
// trusted. One record per signal: the first desk to notice writes the entry and
// sends the owner alert, every later desk is answered as a duplicate.
//
// The alert goes to the owner's personal Telegram chat only (the same rule
// as problem-report alerts: never a channel, group or member chat). The entry
// is written to SignalLag either way, which is what Admin Control lists.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const signalId = String(body?.signal_id || '');
    if (!signalId) return Response.json({ error: 'signal_id is required' }, { status: 400 });

    const svc = base44.asServiceRole;

    const already = await svc.entities.SignalLag
      .filter({ signal_id: signalId }, { limit: 1 })
      .catch(() => ({ items: [] }));
    if ((already?.items || []).length) return Response.json({ ok: true, duplicate: true });

    const sig = await svc.entities.Signal.get(signalId).catch(() => null);
    if (!sig) return Response.json({ ok: true, skipped: 'signal no longer exists' });

    const saved = Date.parse(sig.created_date || '');
    if (!Number.isFinite(saved)) return Response.json({ ok: true, skipped: 'no saved time' });
    const lag = Date.now() - saved;
    // Inside ten seconds is on time: nothing to report, nothing to log.
    if (lag < 10000) return Response.json({ ok: true, skipped: 'within ten seconds', lag_ms: lag });

    const token = secrets.get('TELEGRAM_BOT_TOKEN');
    const alert = await readOwnerAlert(svc);
    let delivered = false;
    let error = '';
    if (!token) error = 'TELEGRAM_BOT_TOKEN is not set';
    else if (!alert.chat) error = alert.refused || 'No personal owner alert chat is set';
    else {
      const text = [
        '<b>Signal reached the desk late</b>',
        `${sig.pair || 'Signal'} ${String(sig.direction || '').toUpperCase()}`.trim(),
        `Saved ${new Date(saved).toISOString().replace('T', ' ').slice(0, 19)} UTC`,
        `Shown ${(lag / 1000).toFixed(1)}s after it was saved`,
        `Signal id ${signalId}`,
      ].join('\n');
      const sent = await sendOwnerAlert(token, alert.chat, text);
      delivered = Boolean(sent?.ok);
      if (!delivered) error = String(sent?.description || 'send failed');
    }

    const row = await svc.entities.SignalLag.create({
      signal_id: signalId,
      pair: sig.pair || '',
      channel: sig.channel || '',
      board_day: sig.board_day || '',
      created_on_signal: sig.created_date || '',
      detected_at: new Date().toISOString(),
      lag_ms: Math.round(lag),
      delivered,
      error,
    }).catch((e: any) => ({ id: null, error: e?.message }));

    return Response.json({ ok: true, lag_ms: Math.round(lag), delivered, error, log_id: row?.id || null });
  } catch (e: any) {
    return Response.json({ error: e?.message || 'Could not record the late signal' }, { status: 500 });
  }
}