import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';

// The AI's only job in the scanner.
//
// It writes a short plain-English note saying why a signal fired, using the
// context that was stored with the signal. It does not decide whether the
// signal is valid, it does not re-score it, and it cannot change a level: the
// prompt forbids it and the result is stored as text only.

const SYSTEM = [
  "You explain a trading signal that a rule-based scanner has already produced.",
  "Use only the facts given to you. Do not invent a price, a level, an indicator value or an event.",
  "Do not say whether the trade is good, bad, likely to win, or worth taking. You are not deciding anything.",
  "Do not restate or alter the entry, stop or target numbers as advice — you may mention them as the levels the scanner set.",
  "Write three or four plain sentences, in the present tense, addressed to the trader who will read it.",
  "No bullet points, no headings, no disclaimers, no emoji.",
].join(" ");

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));

    const user = await base44.auth.me().catch(() => null);
    if (user && user.role !== 'admin') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const id = body?.signal_id;
    if (!id) return Response.json({ error: 'signal_id is required' }, { status: 400 });

    const signal = await base44.asServiceRole.entities.TradeSignal.get(id);
    if (!signal) return Response.json({ error: 'Signal not found' }, { status: 404 });

    const ctx = signal.context || {};
    const facts = [
      `Instrument: ${signal.symbol} (${signal.name || signal.symbol})`,
      `Setup that fired: ${signal.setup_name} (${signal.setup_key})`,
      `Direction: ${signal.direction}`,
      `Entry: ${signal.entry_price}, stop: ${signal.invalidation}, target: ${signal.target_price}, reward to risk: ${signal.rr}`,
      `Trigger: ${signal.trigger_note}`,
      `Scanner score: ${signal.score} out of 100`,
      `4-hour bias: ${ctx.bias?.state ?? signal.trend_bias} — ${ctx.bias?.note ?? ''}`,
      `1-hour trend: ${ctx.trend?.state ?? signal.trend_filter} — ${ctx.trend?.note ?? ''}`,
      `Session: ${ctx.session?.label ?? signal.session}`,
      `Volatility regime: ${ctx.volatility?.regime ?? signal.volatility} (ATR ${ctx.volatility?.atr ?? 'n/a'} against a twenty-day average of ${ctx.volatility?.atr_average_20d ?? 'n/a'})`,
      `RSI 14 on the entry timeframe: ${ctx.entry?.rsi ?? 'n/a'}`,
      `Previous day high / low: ${ctx.levels?.prev_day_high ?? 'n/a'} / ${ctx.levels?.prev_day_low ?? 'n/a'}`,
      `Previous week high / low: ${ctx.levels?.prev_week_high ?? 'n/a'} / ${ctx.levels?.prev_week_low ?? 'n/a'}`,
      `Session high / low so far: ${ctx.levels?.session_high ?? 'n/a'} / ${ctx.levels?.session_low ?? 'n/a'}`,
      `High-impact news inside the window: ${ctx.news?.risk ? 'yes' : 'no'}`,
      `Conditions the scanner recorded: ${(signal.reasons || []).join('; ')}`,
    ].join('\n');

    const explanation = await base44.asServiceRole.integrations.Core.InvokeLLM({
      prompt: `${SYSTEM}\n\nHere is the stored context of the signal:\n\n${facts}\n\nWrite the explanation now.`,
    });

    const text = typeof explanation === 'string' ? explanation.trim() : String(explanation ?? '').trim();

    await base44.asServiceRole.entities.TradeSignal.update(id, {
      explanation: text,
      explanation_at: new Date().toISOString(),
    });

    return Response.json({ explanation: text });
  } catch (error: any) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}