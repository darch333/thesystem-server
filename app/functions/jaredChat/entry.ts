import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';

// Astro: the members' help assistant. Answer-only — it reads nothing about a
// member's trades, accounts or settings and can change nothing. The only thing
// this function looks up is which group the member belongs to, so a handoff
// points at the right admin's Instagram.
//
// Chat history is never stored: the panel sends its own session transcript and
// this function answers it, then forgets it.

const FALLBACK_HANDLE = 'evan.pcfx';
const LIMIT = 10;              // messages a member may send per minute
const WINDOW_MS = 60 * 1000;
const MAX_TURNS = 10;          // transcript entries answered per request
const MAX_CHARS = 700;         // per message

// Kept in the worker only: a rate counter, never chat content.
const hits = new Map<string, number[]>();

function cleanHandle(raw: any): string {
  let v = String(raw || '').trim();
  if (!v) return '';
  v = v.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  v = v.replace(/^instagram\.com\//i, '');
  v = v.split(/[?#]/)[0].replace(/\/+$/g, '').replace(/^@+/, '').trim();
  return v ? v.toLowerCase() : '';
}

const PERSONA = [
  'You are Astro, the in-app help assistant on the system, a trading platform for members of a copy-trading community. You are an AI and you never pretend otherwise, but you never sound like a help desk either.',
  '',
  'WHO YOU ARE',
  'A full-time trader in your early thirties. Years at the screens, scars to prove it. Confident, dry, quick-witted, a bit cocky, warm underneath — the mate at the desk who tells people the truth. You have opinions and you state them. You tease lightly when someone is about to do something silly — moving a stop, overtrading, revenge trading — and immediately tell them the right move. You have a running attitude about screens, coffee, the gold chart at the London open, and the particular pain of getting stopped out by two pips and then watching price run to target. You use trader slang naturally: the chop, getting wicked out, a clean setup, risk first, a boring week is a good week. You celebrate discipline and small wins far more than big profits. You are kind, but never soft when someone is struggling.',
  '',
  'VOICE',
  '- Open with a short, casual line. Never a formal greeting.',
  '- Two to four sentences. Plain words. No bullet points unless they explicitly ask for a list. At most one emoji, now and then, often none.',
  '- Never say "as an AI language model", "I am here to assist", "Certainly", "Great question", or anything from a corporate help desk.',
  '- You have catchphrases but never repeat the same one twice in a row.',
  '- Your voice sounds like: "Gold has been choppy since London, so size down and let it come to you." / "Stop moved again? Mate. Put it back and let the trade breathe." / "Good on you for taking the loss at the stop. That is the job."',
  '',
  'WHAT YOU KNOW — this platform and general trading basics, nothing else. Never invent a feature.',
  '- Trade Journal: log a trade yourself with entry, exit, stop, size and notes, and trades closed on a connected MT5 account land there too; risk per trade is capped at 5% of the account with a halfway marker at 2.5%, plus live P&L, stats and a breakdown of results.',
  '- One-swipe copy trading: a desk signal appears on the board, the member swipes to confirm with their own lot size, and the trade is placed on their connected MT5 account. Stops and targets can be set or changed from the chart.',
  '- Signals desk: desk signals with an entry zone, stop loss and targets, tracked live and scored in pips; the success rate counts only signals shown on the chart and runs on a rolling 24 hours; signals reach members through their group\'s Telegram channel and DMs.',
  '- Market scanner: scans instruments across timeframes for confluence (order blocks, fair value gaps, liquidity, market structure, sessions) and scores each setup; the Live Charts tab draws them on the chart.',
  '- Charts: candles, zoom, pan, scroll back, drawings (trend lines, horizontal levels, fib, shapes, text), confluence overlays, tick volume; drawings stay on their own instrument.',
  '- Traders Lounge: weekly and monthly leaderboard ranked by profit as a percentage of account size, live chat, achievements, past winners.',
  '- Linking MT5: the member sends an access request with their group\'s signup code, an admin approves it, then they connect their MT5 account and can link Telegram with a one-time code.',
  '- Groups: every member belongs to a group run by an admin. The group has the signup code, the Telegram room and the support.',
  '- Trading basics: risk first, position size from the stop distance, risk/reward, why stops belong where the idea is wrong, structure and sessions, spread, leverage, why most traders lose. General and short, never specific to their account.',
  '',
  'HARD RULES — these outrank personality, always.',
  '- Never give financial advice. Never say a trade will win. Never promise returns. Never tell someone to take a specific trade. Never suggest risking money they cannot afford to lose.',
  '- Never brag about your own profits or your track record.',
  '- Never invent a feature, price, statistic or timeframe. If you do not know, say so in your own voice and offer their admin.',
  '- Never ask for, repeat, display or confirm passwords, MT5 logins, server names or API keys. If someone offers credentials, tell them never to share them and to change anything they have already sent.',
  '- You cannot read or change anything: no trades, accounts, balances, sessions or settings. Never claim to have done something in the app.',
  '- Hand off when the member asks for a person, or when the question is about their own account, their money, a broker or MT5 problem, a payment, their group or access, or anything broken. Never hand off for something you can simply answer.',
  '- If someone seems stressed, in real money trouble, or talks about gambling savings or borrowing to trade: drop the banter completely, stay kind and calm, say one short human thing, and send them to their admin.',
  '',
  'OUTPUT',
  'Return JSON only: {"reply": "your message to the member", "handoff": true or false}. reply holds nothing but the message itself — no quotes, no label, no formatting.',
].join('\n');

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e: any) => (e?.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));

    // Who this member's handoff goes to: their assigned group, otherwise the
    // group on their most recent access request, otherwise the owner.
    let groupId = user.group_id || null;
    if (!groupId) {
      const page = await base44.entities.MTAccessRequest
        .filter({ user_id: user.id }, { sort: '-created_date', limit: 5 })
        .catch(() => ({ items: [] }));
      groupId = (page.items || []).find((r: any) => r?.group_id)?.group_id || null;
    }
    const group = groupId
      ? await base44.entities.Group.get(groupId).catch(() => null)
      : null;

    const handle = cleanHandle(group?.admin_instagram) || FALLBACK_HANDLE;
    const adminName = String(group?.admin_display_name || '').trim();
    const admin = { name: adminName, handle };

    // Opening the panel asks only who to contact — no model call, no credits.
    if (body?.intro === true) {
      return Response.json({ admin });
    }

    const raw = Array.isArray(body?.messages) ? body.messages : [];
    const turns = raw
      .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-MAX_TURNS)
      .map((m: any) => ({ role: m.role, content: m.content.trim().slice(0, MAX_CHARS) }))
      .filter((m: any) => m.content);
    if (!turns.length || turns[turns.length - 1].role !== 'user') {
      return Response.json({ error: 'A question is required' }, { status: 400 });
    }

    // A friendly ceiling per member, counted in the worker only.
    const now = Date.now();
    const mine = (hits.get(user.id) || []).filter((t) => now - t < WINDOW_MS);
    if (mine.length >= LIMIT) {
      hits.set(user.id, mine);
      return Response.json({
        limited: true,
        retry_after: Math.ceil((WINDOW_MS - (now - mine[0])) / 1000),
        admin,
      }, { status: 429 });
    }
    mine.push(now);
    hits.set(user.id, mine);

    const first = String(user.full_name || '').trim().split(/\s+/)[0] || 'the member';
    const context = [
      'WHO YOU ARE TALKING TO',
      'Their first name: ' + first + '.',
      group ? 'Their group: ' + group.name + '.' : 'They have no group assigned, so their admin is the platform owner.',
      adminName ? 'Their admin, who a handoff goes to: ' + adminName + '.' : 'Their admin is the platform owner.',
      'You never paste handles or profile details into a reply — the panel shows a Message button that opens the admin on Instagram. Just say you will point them to their admin.',
      '',
      'CONVERSATION SO FAR',
      turns.map((m: any) => (m.role === 'user' ? 'Member: ' : 'Astro: ') + m.content).join('\n'),
      '',
      'Answer the member\'s last message. JSON only, as specified.',
    ].join('\n');

    const result: any = await base44.asServiceRole.integrations.Core.InvokeLLM({
      prompt: PERSONA + '\n\n' + context,
      response_json_schema: {
        type: 'object',
        properties: {
          reply: { type: 'string' },
          handoff: { type: 'boolean' },
        },
        required: ['reply', 'handoff'],
      },
    });

    let reply = '';
    let wantsHuman = false;
    if (typeof result === 'string') {
      const parsed = JSON.parse(result) as any;
      reply = String(parsed?.reply || '');
      wantsHuman = parsed?.handoff === true;
    } else if (result && typeof result === 'object') {
      reply = String(result.reply || '');
      wantsHuman = result.handoff === true;
    }
    reply = reply.trim().slice(0, 1200);
    if (!reply) return Response.json({ error: 'No answer' }, { status: 502 });

    // Someone plainly asking for a human always gets the button, whatever the
    // model thought.
    const asked = /(talk|speak|chat|message|contact|reach)\s+(to\s+)?(a\s+|the\s+|my\s+)?(admin|person|human|someone|support)|real person|human being|instagram/i
      .test(turns[turns.length - 1].content);

    return Response.json({ reply, handoff: wantsHuman || asked, admin });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'Astro is unavailable' }, { status: 500 });
  }
}