import { deskDayKey, archiveOlderBoardDays } from "./tracking/deskDay.ts";
import { resolveBrokerSymbol } from "./fxrelayer/symbolResolve.ts";
import { pulseBoard } from "./signals/pulse.ts";
import { notifyDeskSignal } from "./push/events.ts";
import { parseByFormat } from "./signals/formats.ts";
import { parseFlexible } from "./signals/flexible.ts";

// Shared parser for manual imports and authenticated Telegram deliveries.
// Accepts signals in any wording, order, capitalisation or layout: a single
// comma-joined sentence parses the same as the old "Pair: / Type: / Entry:"
// line format. Numbers may carry thousands separators ("80,330" or "80 330"),
// entries may be one price or a range ("to", dash or slash), and one or more
// numbered TPs are supported. The word "test" never blocks a parse — the
// desk decides nothing about the trade from it.

const num = (s) => {
  const n = parseFloat(String(s).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
};

// Instrument aliases → the platform's real instruments. First match wins,
// so the more specific patterns sit first.
const INSTRUMENT_ALIASES: [RegExp, string][] = [
  [/gold|xauusd|xau/i, "XAUUSD"],
  [/silver|xagusd|xag/i, "XAGUSD"],
  [/btc|bitcoin/i, "BTCUSD"],
  [/eth|ethereum/i, "ETHUSD"],
  [/nas100|nasdaq|us100|ustec|ndx/i, "NAS100"],
  [/us30|dow|dj30|dji/i, "US30"],
  [/ger40|dax|de40/i, "GER40"],
  [/sp500|us500|spx/i, "US500"],
  [/oil|wti|crude|brent/i, "OIL"],
];

const CURRENCIES = "eur|gbp|aud|nzd|usd|cad|chf|jpy";

function matchInstrument(text: string): string | null {
  for (const [re, sym] of INSTRUMENT_ALIASES) {
    if (re.test(text)) return sym;
  }
  const fx = text.match(new RegExp(`\\b(?:${CURRENCIES})(?:${CURRENCIES})\\b`, "i"));
  return fx ? fx[0].toUpperCase() : null;
}

// Normalise numbers so "80,330" and "80 330" both become 80330 before the
// numeric grammar runs. Only a digit group of exactly three digits merges
// (so 4-digit prices like 1.0850 stay apart), and the fold repeats to catch
// longer chains. Commas that separate whole numbers from following words
// ("250, TP2") are left alone.
function normaliseNumbers(text: string): string {
  let out = text;
  for (;;) {
    const next = out.replace(/(\d)[ ,](\d{3})(?![\d])/g, "$1$2");
    if (next === out) return out;
    out = next;
  }
}

const PRICE = "[0-9]+(?:\\.[0-9]+)?";

export function parseSignalMessage(raw) {
  const norm = normaliseNumbers(String(raw || ""));

  // Instrument + direction, read from anywhere in the message.
  const pair = matchInstrument(norm);
  const dirM = norm.match(/\b(buy|long|sell|short)\b/i);
  const direction = dirM ? (/^(buy|long)$/i.test(dirM[1]) ? "buy" : "sell") : null;

  // Order type: "sell limit" → Limit; "stop" only counts as an order type
  // right after buy/sell, so "stop loss" never misreads as one.
  let orderType = "Market";
  if (/\blimit\b/i.test(norm)) orderType = "Limit";
  else if (/\b(buy|sell)[\s-]*stop\b/i.test(norm)) orderType = "Stop";

  // Entry: single price or a range, after "entry", "entry zone",
  // "entry price" or a bare "zone". The two numbers of a range may be split by
  // nothing but a space ("Gold Sell Zone 4014 4020"), by a dash, a slash or the
  // word "to" — all four are the same range. Only one number is a single-price
  // entry, exactly as before.
  const entryM = norm.match(
    new RegExp(
      `(?:entry(?:\\s*zone|\\s*price|\\s*level)?|\\bzone)\\s*[:=\\-]?\\s*(${PRICE})` +
        `(?:(?:\\s*(?:-|–|—|to|\\/)\\s*|\\s+)(${PRICE}))?`,
      "i",
    ),
  );
  const entryParts = entryM
    ? [Number(entryM[1]), entryM[2] !== undefined ? Number(entryM[2]) : Number(entryM[1])]
    : [];
  const entryMin = entryParts.length ? Math.min(...entryParts) : null;
  const entryMax = entryParts.length ? Math.max(...entryParts) : null;

  // Stop loss: "stop loss", "SL" or "stop".
  const slM = norm.match(
    new RegExp(`(?:stop\\s*loss|\\bsl\\b|\\bstop\\b)\\s*[:=\\-]?\\s*(${PRICE})`, "i"),
  );
  const stopLoss = slM ? Number(slM[1]) : null;

  // TPs: "TP1:", "TP 1", "Take Profit 2", "Target 3", numbered 1..5. An
  // unnumbered "TP: / Take profit: / Target:" value becomes TP1. A "Hold"
  // value keeps its label instead of a price.
  const tp = {};
  const takeProfitLabels = {};
  const tpRe = new RegExp(
    `(?:take\\s*profits?|\\bt\\.?p\\.?\\s*#?|target)\\s*(\\d)\\s*[:=\\-]?\\s*(${PRICE})`,
    "gi",
  );
  const holdRe = new RegExp(
    `(?:take\\s*profits?|\\bt\\.?p\\.?\\s*#?|target)\\s*(\\d)\\s*[:=\\-]?\\s*(hold)\\b`,
    "gi",
  );
  let hm;
  while ((hm = holdRe.exec(norm))) {
    const i = Number(hm[1]);
    if (i >= 1 && i <= 5) takeProfitLabels[`tp${i}`] = "Hold";
  }
  let m;
  while ((m = tpRe.exec(norm))) {
    const i = Number(m[1]);
    if (i >= 1 && i <= 5 && tp[`tp${i}`] === undefined && !takeProfitLabels[`tp${i}`]) {
      tp[`tp${i}`] = Number(m[2]);
    }
  }
  if (!Object.keys(tp).length && !Object.keys(takeProfitLabels).length) {
    const un = norm.match(
      new RegExp(`(?:take\\s*profits?|tps?|targets?)\\s*[:=]\\s*(${PRICE})`, "i"),
    );
    if (un) tp.tp1 = Number(un[1]);
  }
  const tpCount = Object.keys(tp).length;

  const signal = {
    pair,
    direction,
    order_type: orderType,
    entry_min: entryMin,
    entry_max: entryMax,
    stop_loss: stopLoss,
    tp1: tp.tp1 ?? null,
    tp2: tp.tp2 ?? null,
    tp3: tp.tp3 ?? null,
    tp4: tp.tp4 ?? null,
    tp5: tp.tp5 ?? null,
    ...(Object.keys(takeProfitLabels).length ? { take_profit_labels: takeProfitLabels } : {}),
    status: "active",
  };

  // Validation: entry (or entry zone), stop loss and at least one take
  // profit, with the instrument and direction read from the message.
  const errors = [];
  if (!pair) errors.push("no instrument found in the message");
  if (!direction) errors.push("no direction (buy/sell) found in the message");
  if (entryMin === null) errors.push("no entry or entry zone found in the message");
  if (stopLoss === null) errors.push("no stop loss found in the message");
  if (tpCount === 0 && !Object.keys(takeProfitLabels).length) {
    errors.push("no take profit found in the message");
  }

  // "Looks like a signal": it carries entry, stop or TP components but
  // failed validation — enough that silently dropping it would lose a real
  // trade. Callers log these as rejected, never as ordinary chatter.
  const signalParts = [entryMin !== null, stopLoss !== null, tpCount > 0, !!pair, !!direction]
    .filter(Boolean).length;
  const looksLikeSignal = !ok(errors) && signalParts >= 2;

  return { ok: errors.length === 0, signal, errors, looks_like_signal: looksLikeSignal };
}

function ok(errors: string[]): boolean {
  return errors.length === 0;
}

// ---------------------------------------------------------------------------
// Duplicate protection
//
// One setup is posted once, however many chats forward it and however many
// times it is resent. The KEY is the instrument, the direction and the entry
// zone — two posts with the same key are the same setup. The FINGERPRINT adds
// the stop and the targets, so a resend of the same setup is a duplicate while
// a post that moves the stop or the targets is an edit of the signal that is
// already on the board. Nothing here ever makes a second signal for one setup.
// ---------------------------------------------------------------------------

// A resend of the same setup is only a duplicate inside this window; past it,
// the desk may genuinely post the same zone again.
export const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function signalKey(signal: any): string {
  const pair = String(signal?.pair || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const dir = String(signal?.direction || "").toLowerCase();
  const lo = Number(signal?.entry_min);
  const hi = Number(signal?.entry_max);
  return `${pair}|${dir}|${Number.isFinite(lo) ? lo : ""}|${Number.isFinite(hi) ? hi : ""}`;
}

export function signalFingerprint(signal: any): string {
  const sl = Number(signal?.stop_loss);
  const tps = [1, 2, 3, 4, 5]
    .map((n) => {
      const v = Number(signal?.[`tp${n}`]);
      return Number.isFinite(v) && v > 0 ? v : 0;
    })
    .join("/");
  return `${signalKey(signal)}|${Number.isFinite(sl) && sl > 0 ? sl : ""}|${tps}`;
}

// One line per post that did NOT become a new signal. Best effort: a log that
// cannot be written never blocks or changes the ingest itself.
async function logIngest(base44, entry) {
  try {
    await base44.asServiceRole.entities.SignalIngestLog.create({
      at: new Date().toISOString(),
      ...entry,
    });
  } catch (e) {
    console.warn("storeSignal: ingest log failed", e?.message);
  }
}

// Every row of this setup posted inside the window, oldest first.
async function sameSetup(base44, signal) {
  try {
    const page = await base44.asServiceRole.entities.Signal.filter(
      {
        pair: signal.pair,
        direction: signal.direction,
        entry_min: signal.entry_min,
        entry_max: signal.entry_max,
        created_date: { $gte: new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString() },
      },
      { sort: "created_date", limit: 20, fields: ["id", "created_date", "pair", "direction", "entry_min", "entry_max", "stop_loss", "tp1", "tp2", "tp3", "tp4", "tp5", "group_id", "channel", "origin_chat_id", "status", "peak_tp", "best_tp", "viewer_ids"] },
    );
    return page?.items || [];
  } catch {
    return [];
  }
}

// Shared store-or-skip logic used by both the manual ingestSignal function
// and the Telegram webhook. Dedupes on telegram_message_id, then creates.
// `base44` must be a service-role client (signals are broadcast content).
export async function storeSignal(base44, rawMessage, telegramMessageId, chatId, threadId, opts: { composed?: boolean } = {}) {
  // A channel can be marked with a strict post format (see signals/formats.ts):
  // there only a post that matches the format is taken, and nothing else is.
  let channelFormat = "";
  if (chatId !== undefined && chatId !== null && chatId !== "") {
    try {
      // A topic inside a group can carry its own format (Signals 2 is a topic
      // inside the PCFX group), set from the Telegram config; a whole channel
      // can carry one on its signal-channel row. The topic's wins.
      const tc = await base44.asServiceRole.entities.TelegramConfig.filter({ config_key: "main" }, { limit: 1 });
      const topicKey = threadId !== undefined && threadId !== null && threadId !== "" ? `${chatId}:${threadId}` : "";
      channelFormat = String((topicKey && tc.items?.[0]?.topic_formats?.[topicKey]) || "");
      if (!channelFormat && !topicKey) {
        const fr = await base44.asServiceRole.entities.SignalChannel.filter({ chat_id: String(chatId) }, { limit: 1 });
        channelFormat = String(fr.items?.[0]?.format || "");
      }
    } catch (e) {
      console.warn("storeSignal: channel format lookup failed", e?.message);
    }
  }
  // Reader order: the topic's exact format, then the normal reader, then the catch-all that takes ANY layout carrying
  // an entry, a stop loss and a take profit that make sense for the side.
  // A trader who posts one signal in many short messages (format "fragments"): the pieces are kept in a draft and a
  // normal bare-gold signal is only made once the draft is complete (see signals/fragments.ts).
  let flushed = false, fromFragments = false;
  if (channelFormat === "fragments" && opts.composed) { channelFormat = "bare_gold"; fromFragments = true; }
  else if (channelFormat === "fragments") {
    const { assemble } = await import("./signals/fragments.ts");
    const r: any = await assemble(base44.asServiceRole, { chatId: String(chatId), threadId, messageId: String(telegramMessageId), text: String(rawMessage || "") });
    if (!r.composed) return { ok: false, reason: "fragment_pending", errors: [r.note || "piece kept"], looks_like_signal: false };
    rawMessage = r.composed;
    telegramMessageId = r.messageId || telegramMessageId;
    flushed = !!r.flushed;
    channelFormat = r.std ? "" : "bare_gold";
    fromFragments = true;
  }
  const goldOnly = channelFormat === "bare_gold" || channelFormat === "limit_orders";
  let parsed: any = (channelFormat && parseByFormat(channelFormat, rawMessage)) || null;
  if (!parsed?.ok) {
    const std: any = parseSignalMessage(rawMessage);
    if (std.ok) parsed = std;
    else {
      const flex: any = parseFlexible(rawMessage, { defaultPair: goldOnly ? "XAUUSD" : null });
      parsed = flex.ok ? flex : (parsed || std);
    }
  }
  // Signals 2 and the limit-orders topic carry gold and nothing else: whatever the post names or omits, it is XAUUSD.
  // A single limit price gets the same small catch band the exact limit-orders reader gives it.
  if (goldOnly && parsed?.ok && parsed.signal) {
    parsed.signal.pair = "XAUUSD";
    if (channelFormat === "limit_orders") {
      parsed.signal.order_type = "Limit";
      const lo = Number(parsed.signal.entry_min), hi = Number(parsed.signal.entry_max);
      if (lo === hi) {
        if (parsed.signal.direction === "sell") parsed.signal.entry_max = lo + 0.5;
        else parsed.signal.entry_min = lo - 0.5;
      }
    }
  }
  const { ok, signal, errors, looks_like_signal } = parsed;
  if (!ok) {
    // A post in a strict-format topic, or one that looks like a signal, is never dropped silently: one line says why.
    if (channelFormat || looks_like_signal) {
      await logIngest(base44, {
        reason: "rejected",
        channel: chatId !== undefined && chatId !== null && chatId !== "" ? String(chatId) : "",
        incoming_message_id: String(telegramMessageId ?? ""),
        note: `${threadId !== undefined && threadId !== null && threadId !== "" ? `topic ${threadId} · ` : ""}${channelFormat || "normal"} format · ${(errors || []).join("; ")} · "${String(rawMessage || "").replace(/\s+/g, " ").slice(0, 80)}"`.slice(0, 400),
      });
    }
    return { ok: false, reason: "parse_failed", errors, looks_like_signal };
  }

  // Telegram numbers messages per chat, not globally: the second channel's
  // post #1 would otherwise collide with the first channel's #1 and be
  // dropped as a duplicate. Keying on chat + message keeps every channel.
  const key =
    chatId === undefined || chatId === null || chatId === ""
      ? String(telegramMessageId)
      : `${chatId}:${telegramMessageId}`;

  // Group scoping: every group posts its own signals in its own Telegram
  // channel. Matching the origin chat id against a group's signal channel
  // stamps the signal so fan-out reaches only that group's channel and that
  // group's members — never the other groups.
  let groupId = null;
  let partnerGroup: any = null;
  const originChatId = chatId === undefined || chatId === null || chatId === "" ? null : String(chatId);
  // The forum topic the post landed in, stored exactly as Telegram reported it.
  // It is what tells two desks inside one group apart, so it is recorded beside
  // the chat — never inferred from the pair, the time or the price.
  const originThreadId =
    threadId === undefined || threadId === null || threadId === "" ? null : String(threadId);
  if (originChatId) {
    try {
      const grp = await base44.asServiceRole.entities.Group.filter(
        { telegram_chat_id: originChatId },
        { limit: 1, fields: ["id", "name", "admin_user", "exclusive_signals", "partner_tag"] }
      );
      groupId = grp.items[0]?.id || null;
      if (grp.items[0]?.exclusive_signals === true) partnerGroup = grp.items[0];
    } catch (e) {
      console.warn("storeSignal: group lookup failed", e?.message);
    }
  }

  // Channel stamping: every Telegram signal chat is one signal channel, keyed
  // by chat id. The signal records the channel it came from so each group's
  // subscriptions can be checked server-side (board, swipe gate, fan-out). A
  // chat with no channel mapping stays unassigned — those signals are visible
  // to the owner only and fan out to nobody.
  let channel = "";
  if (originChatId) {
    try {
      const ch = await base44.asServiceRole.entities.SignalChannel.filter(
        { chat_id: originChatId },
        { limit: 1, fields: ["id"] }
      );
      if (ch.items.length > 0) channel = originChatId;
    } catch (e) {
      console.warn("storeSignal: channel lookup failed", e?.message);
    }
  }

  // Source stamping: the desk a signal belongs to is decided by the exact chat
  // AND topic it arrived in, from the topic the owner pinned once in Admin
  // Control → Signal sources. A topic that was never pinned stamps nothing, so
  // its signals simply carry no source and show no tag.
  let source = "";
  if (originChatId && originThreadId) {
    try {
      const row = await base44.asServiceRole.entities.SignalSource.filter(
        { key: `${originChatId}:${originThreadId}` },
        { limit: 1, fields: ["source"] }
      );
      source = row.items[0]?.source || "";
    } catch (e) {
      console.warn("storeSignal: source lookup failed", e?.message);
    }
  }

  // A partner's signals (a group marked "exclusive signals"): tagged with her name
  // and listed to her sign-up code's members, her, the owner and staff only.
  let viewerIds: string[] = [];
  if (partnerGroup) {
    try {
      const ids = new Set<string>(["6a74f2003f7b0b8c2e11b5c6"]);
      if (partnerGroup.admin_user) ids.add(String(partnerGroup.admin_user));
      const reqs = await base44.asServiceRole.entities.MTAccessRequest.filter(
        { group_id: partnerGroup.id, status: "approved" },
        { limit: 1000, fields: ["user_id"] }
      );
      for (const r of reqs.items || []) if (r.user_id) ids.add(String(r.user_id));
      const staff = await base44.asServiceRole.entities.User.filter({ role: "admin" }, { limit: 100, fields: ["id"] });
      for (const u of staff.items || []) ids.add(String(u.id));
      viewerIds = [...ids];
    } catch (e) {
      console.warn("storeSignal: partner viewers failed", e?.message);
      // Never publish a partner signal to everyone because a read failed.
      viewerIds = ["6a74f2003f7b0b8c2e11b5c6"];
    }
    source = `partner:${String(partnerGroup.partner_tag || partnerGroup.name || "Partner").slice(0, 24)}`;
  }

  const fingerprint = signalFingerprint(signal);
  const logFields = {
    pair: signal.pair,
    direction: signal.direction,
    entry_min: signal.entry_min,
    entry_max: signal.entry_max,
    fingerprint,
    incoming_message_id: key,
    channel: originChatId || "",
  };

  // The source message itself is already stored: the same Telegram post arriving
  // a second time (a webhook retry, a re-read) is ignored outright.
  const existing = await base44.asServiceRole.entities.Signal.filter(
    { telegram_message_id: key },
    { limit: 1, fields: ["id"] }
  );
  if (existing.items.length > 0) {
    await logIngest(base44, {
      ...logFields,
      reason: "duplicate_message",
      kept_signal_id: existing.items[0].id,
      note: "source message id already stored",
    });
    return { ok: true, duplicate: true, id: existing.items[0].id };
  }

  // The same setup, posted again from another chat or resent: nothing new is
  // stored and nothing is announced. The check-and-create below closes the
  // window where two copies arrive at the same instant.
  // A partner's signal is only a twin of her own earlier post, and ours only of ours:
  // the same levels posted in both places are two signals for two sets of clients.
  const twins = (await sameSetup(base44, signal)).filter((r: any) => {
    const theirs = Array.isArray(r?.viewer_ids) && r.viewer_ids.length > 0;
    return partnerGroup ? theirs && String(r?.origin_chat_id || "") === String(originChatId || "") : !theirs;
  });

  const twin = twins.find((r) => signalFingerprint(r) === fingerprint);
  if (twin) {
    // A copy that carries the group this one lacks hands its group over, so
    // the signal that stands still reaches the desk it was posted for.
    if (groupId && !twin.group_id) {
      try {
        await base44.asServiceRole.entities.Signal.update(twin.id, {
          ...(groupId ? { group_id: groupId } : {}),
          ...(originChatId ? { origin_chat_id: originChatId } : {}),
          ...(channel ? { channel } : {}),
        });
      } catch {}
    }
    await logIngest(base44, {
      ...logFields,
      reason: "duplicate_ignored",
      kept_signal_id: twin.id,
      note: "same instrument, direction, entry zone, stop and targets as a signal already posted inside 24 hours",
    });
    return { ok: true, duplicate: true, ignored: true, id: twin.id };
  }

  // The same setup with a moved stop or targets is an edit of the signal that
  // is already on the board, never a second signal.
  const edited = twins[0];
  if (edited) {
    // A signal that has already finished keeps the levels it finished on. An
    // edit that arrives afterwards can never rewrite a result, so a win or a
    // stop that has happened stays exactly as it happened.
    const settled = /^closed_|^(expired|cancelled|finished_unconfirmed)$/.test(String(edited.status || ""));
    if (settled) {
      await logIngest(base44, {
        ...logFields,
        reason: "edited",
        kept_signal_id: edited.id,
        note: "a finished signal keeps the levels it finished on — the later edit was not applied",
      });
      return { ok: true, duplicate: true, ignored: true, id: edited.id };
    }
    try {
      await base44.asServiceRole.entities.Signal.update(edited.id, {
        stop_loss: signal.stop_loss,
        tp1: signal.tp1,
        tp2: signal.tp2,
        tp3: signal.tp3,
        tp4: signal.tp4,
        tp5: signal.tp5,
        entry_min: signal.entry_min,
        entry_max: signal.entry_max,
      });
    } catch (e) {
      console.warn("storeSignal: level edit failed", e?.message);
    }
    await logIngest(base44, {
      ...logFields,
      reason: "edited",
      kept_signal_id: edited.id,
      note: "same entry zone with a changed stop or targets",
    });
    return { ok: true, edited: true, id: edited.id };
  }

  // Desk-day stamping and board rotation: the board holds the current desk day
  // until the first signal of a NEW desk day lands — then the older days are
  // archived (kept, never deleted). A signal posted before 06:00 desk time
  // carries the previous day's key, so it never flips the board on its own.
  const boardDay = deskDayKey(Date.now());
  const rotation = await archiveOlderBoardDays(base44.asServiceRole, boardDay);

  const created = await base44.asServiceRole.entities.Signal.create({
    telegram_message_id: key,
    ...(groupId ? { group_id: groupId } : {}),
    ...(originChatId ? { origin_chat_id: originChatId } : {}),
    ...(channel ? { channel } : {}),
    ...(originThreadId ? { origin_thread_id: originThreadId } : {}),
    ...(source ? { source } : {}),
    ...(viewerIds.length ? { viewer_ids: viewerIds } : {}),
    board_day: boardDay,
    archived: false,
    ...signal,
  });

  // Two copies arriving at the same instant both pass the check above, so the
  // row that was written settles it here: the earliest copy stands and the
  // later one removes itself. Whichever way the race falls, one setup ends up
  // as exactly one signal — and the loser is removed before it is announced,
  // so no desk, ledger or phone is ever told twice.
  const settled = await sameSetup(base44, signal);
  const mine = settled.find((r) => r.id === created.id);
  const order = (r) => `${String(r.created_date || "")}|${String(r.id)}`;
  const rival = mine
    ? settled.find(
        (r) => r.id !== created.id
          && signalFingerprint(r) === fingerprint
          && order(r) < order(mine),
      )
    : null;
  if (rival) {
    try {
      await base44.asServiceRole.entities.Signal.delete(created.id);
    } catch (e) {
      console.warn("storeSignal: duplicate cleanup failed", e?.message);
    }
    await logIngest(base44, {
      ...logFields,
      reason: "duplicate_ignored",
      kept_signal_id: rival.id,
      note: "arrived in the same instant as an earlier copy and was removed in its favour",
    });
    return { ok: true, duplicate: true, ignored: true, id: rival.id };
  }

  // Pre-resolve the pair to the broker's exact symbol at store time, so the
  // swipe path never has to look it up. Best effort: a signal stored while
  // the symbol list was unavailable resolves at swipe time instead.
  let brokerSymbol: string | null = null;
  try {
    const resolution = await resolveBrokerSymbol(base44.asServiceRole, String(signal.pair || ""));
    if (resolution.ok) brokerSymbol = resolution.brokerSymbol ?? null;
  } catch {}
  if (brokerSymbol) {
    try {
      await base44.asServiceRole.entities.Signal.update(created.id, { broker_symbol: brokerSymbol });
    } catch {}
  }

  // One tick on the shared board pulse the instant the signal is stored: every
  // open desk refreshes at once instead of waiting for its own poll. The
  // signal's own record is already saved, so a failed tick loses nothing.
  await pulseBoard(base44.asServiceRole, "created", created);

  // One push per new desk signal, to every member with that switch on. The
  // signal is already stored, so a phone that cannot be reached costs nothing:
  // this can never fail the ingest.
  await notifyDeskSignal(base44.asServiceRole, created).catch(() => null);

  if (fromFragments) {
    try { const { linkDraft } = await import("./signals/fragments.ts"); await linkDraft(base44.asServiceRole, String(chatId), threadId, String(created.id)); } catch {}
  }

  return { ok: true, id: created.id, archived_previous: rotation.archived, broker_symbol: brokerSymbol, signal: created, ...(flushed ? { flushed: true } : {}) };
}