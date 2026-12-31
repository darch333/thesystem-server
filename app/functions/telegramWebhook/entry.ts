import { createClientFromRequest } from "npm:@base44/sdk@0.8.52";
import { secrets } from "base44:runtime";
import { storeSignal } from "../../shared/signalParser.ts";
import { tgSend } from "../../shared/telegram/send.ts";

// Telegram webhook receiver for The System's channel posts.
// Telegram POSTs an Update object here for every new channel post and group
// message. We verify the X-Telegram-Bot-Api-Secret-Token header (set via
// secret_token in setWebhook), process real channel posts and
// group/supergroup messages with text — including plain text posts inside
// forum topics — and feed them into the shared parser for both
// Pair/Type/Entry and Gold Buy/Sell Zone + SL. Hold take-profit labels are
// preserved by the same parse + dedupe + store pipeline. We always return
// 200 so Telegram doesn't retry; failures are logged.
//
// Forum topics: a plain text post inside a topic arrives as an ordinary
// supergroup message with is_topic_message / message_thread_id set and the
// text in message.text — the same field a normal group message uses — so it
// takes exactly the same path. A media post in a topic carries its text in
// caption, which is read as a fallback. A reply to a topic's creation
// (reply_to_message.forum_topic_created) still carries the member's text in
// message.text. None of these are filtered or treated differently.
//
// Every branch writes one structured log line ("telegramWebhook.branch …")
// recording the update type, chat id, chat type, forum flag, message thread
// id, whether the message is a forum-topic message, the first 80 characters
// of text and the branch's outcome (stored / skipped / rejected /
// not_parseable / error) with its reason.

// One structured log line per branch, so every delivery decision is
// traceable in the app's logs.
function branchLog(outcome, reason, extra = {}) {
  const line = {
    outcome,
    reason,
    update_type: extra.update_type ?? null,
    chat_id: extra.chat_id ?? null,
    chat_type: extra.chat_type ?? null,
    is_forum: extra.is_forum ?? null,
    message_thread_id: extra.message_thread_id ?? null,
    is_topic_message: extra.is_topic_message ?? null,
    reply_to_topic_creation: extra.reply_to_topic_creation ?? null,
    text_preview: extra.text_preview ?? null,
    ...(extra.errors ? { errors: extra.errors } : {}),
    ...(extra.signal_id ? { signal_id: extra.signal_id } : {}),
    ...(extra.duplicate ? { duplicate: true } : {}),
  };
  console.log("telegramWebhook.branch " + JSON.stringify(line));
}

// Topic info + text preview for a message or channel post. Forum-topic
// messages carry message_thread_id / is_topic_message; a reply to a topic's
// creation carries reply_to_message.forum_topic_created. The text of a
// normal or topic post lives in `text` (media posts use `caption`).
function summarise(m) {
  return {
    chat_id: m?.chat?.id != null ? String(m.chat.id) : null,
    chat_type: m?.chat?.type ?? null,
    is_forum: !!m?.chat?.is_forum,
    message_thread_id: m?.message_thread_id ?? null,
    is_topic_message: !!m?.is_topic_message,
    reply_to_topic_creation: !!m?.reply_to_message?.forum_topic_created,
    text_preview: String(m?.text ?? m?.caption ?? "").slice(0, 80),
  };
}

function updateType(update) {
  const keys = Object.keys(update || {}).filter((k) => k !== "update_id");
  return keys.length ? keys.join("+") : "unknown";
}

export default async function(req) {
  try {
    // 1. Verify the shared secret header so forged requests are rejected.
    const expectedSecret = secrets.get("TELEGRAM_WEBHOOK_SECRET");
    if (!expectedSecret) {
      console.error("telegramWebhook: TELEGRAM_WEBHOOK_SECRET not configured");
      return Response.json({ ok: false, error: "Webhook not configured" }, { status: 500 });
    }
    const headerSecret = req.headers.get("x-telegram-bot-api-secret-token");
    if (!headerSecret || headerSecret !== expectedSecret) {
      branchLog("rejected", "invalid_or_missing_secret_token");
      return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    // 2. Parse the Telegram Update.
    let update;
    try {
      update = await req.json();
    } catch {
      branchLog("skipped", "invalid_json_body");
      return Response.json({ ok: true }, { status: 200 });
    }
    const kind = updateType(update);
    const anyBody = update?.channel_post || update?.message || null;
    const anyCtx = anyBody ? summarise(anyBody) : {};

    // 2b. Private messages: the member connect flow. A member taps
    // "Connect Telegram" in Personal Settings, gets a deep link
    // (https://t.me/<bot>?start=CODE), and Telegram delivers that /start
    // command here. We match the one-time code back to the member, store
    // their chat id, and confirm in the bot chat.
    const privateMsg = update?.message?.chat?.type === "private" ? update.message : null;
    if (privateMsg) {
      if (privateMsg?.text) {
        const base44 = createClientFromRequest(req);
        const svc = base44.asServiceRole;
        const token = secrets.get("TELEGRAM_BOT_TOKEN");
        const startMatch = privateMsg.text.match(/^\/start(?:\s+([A-Za-z0-9]+))?/);
        const code = startMatch?.[1] ? startMatch[1].toUpperCase() : null;
        if (code) {
          // User entity: only the plain list form is available — fetch and match here.
          const allUsers = await svc.entities.User.list();
          const matches = (Array.isArray(allUsers) ? allUsers : allUsers.items || [])
            .filter((u) => (u.telegram_link_code || "").toUpperCase() === code);
          if (matches.length === 1) {
            await svc.entities.User.update(matches[0].id, {
              telegram_chat_id: String(privateMsg.chat.id),
              telegram_username: privateMsg.chat.username ? `@${privateMsg.chat.username}` : privateMsg.chat.first_name || "",
              telegram_link_code: null,
            });
            branchLog("stored", "member_telegram_linked", { update_type: kind, ...summarise(privateMsg) });
            if (token) {
              await tgSend(token, String(privateMsg.chat.id), "✅ You're connected. Live desk signals will now be sent to this chat.");
            }
          } else {
            branchLog("skipped", "connect_code_not_recognised", { update_type: kind, ...summarise(privateMsg) });
            if (token) {
              await tgSend(token, String(privateMsg.chat.id), "That connect code was not recognised (or was already used). Open The System → Personal Settings and generate a new Telegram link.");
            }
          }
        } else {
          branchLog("skipped", "private_message", { update_type: kind, ...summarise(privateMsg) });
        }
      } else {
        branchLog("skipped", "private_message_without_text", { update_type: kind, ...summarise(privateMsg) });
      }
      return Response.json({ ok: true, skipped: "private_message" }, { status: 200 });
    }

    // 3. Process channel posts (true Telegram channels) and group/supergroup
    // messages (where the bot is an admin) — including plain text posts
    // inside forum topics, which arrive as ordinary supergroup messages with
    // is_topic_message / message_thread_id set and the text in message.text.
    // Private DMs and edits are ignored. The shared parser rejects
    // non-signal text, so group chat noise is skipped.
    // An edited post in a channel that sends its signals in pieces replaces that piece in its draft.
    const editedPost = update?.edited_channel_post || (update?.edited_message && (update.edited_message.chat?.type === "supergroup" || update.edited_message.chat?.type === "group") ? update.edited_message : null);
    if (editedPost && typeof (editedPost.text ?? editedPost.caption) === "string") {
      try {
        const svcE = createClientFromRequest(req).asServiceRole;
        const tcE = await svcE.entities.TelegramConfig.filter({ config_key: "main" }, { limit: 1 });
        const tidE = editedPost.message_thread_id != null ? String(editedPost.message_thread_id) : "";
        const fmtE = String((tidE && tcE.items?.[0]?.topic_formats?.[`${editedPost.chat.id}:${tidE}`]) || (!tidE ? (await svcE.entities.SignalChannel.filter({ chat_id: String(editedPost.chat.id) }, { limit: 1 })).items?.[0]?.format : "") || "");
        if (fmtE === "fragments") {
          const { assemble } = await import("../../shared/signals/fragments.ts");
          const r: any = await assemble(svcE, { chatId: String(editedPost.chat.id), threadId: editedPost.message_thread_id, messageId: String(editedPost.message_id), text: String(editedPost.text ?? editedPost.caption), edited: true });
          if (r.composed) await storeSignal(createClientFromRequest(req), r.composed, String(r.messageId), editedPost.chat.id, editedPost.message_thread_id, { composed: true });
          return Response.json({ ok: true, edit: r.composed ? "signal_made" : (r.note || "kept") }, { status: 200 });
        }
      } catch (e: any) { console.warn("telegramWebhook: edited post check failed", e?.message); }
    }
    const post = update?.channel_post || (update?.message?.chat?.type === "supergroup" || update?.message?.chat?.type === "group" ? update.message : null);
    if (!post) {
      branchLog("skipped", "not_a_channel_or_group_post", { update_type: kind, ...anyCtx });
      return Response.json({ ok: true, skipped: "not_a_channel_or_group_post" }, { status: 200 });
    }

    // Record every chat we can see so the admin can point the signal
    // broadcast at the right channel from Personal Settings.
    try {
      const svc = createClientFromRequest(req).asServiceRole;
      const cfgItems = await svc.entities.TelegramConfig.filter({ config_key: "main" }, { limit: 1 });
      const cfg = cfgItems.items[0] || (await svc.entities.TelegramConfig.create({ config_key: "main", channel_enabled: true, dm_enabled: true, seen_chats: {} }));
      const seen = cfg.seen_chats || {};
      const cid = String(post.chat?.id ?? "");
      if (cid && !seen[cid]) {
        seen[cid] = { title: post.chat?.title || post.chat?.username || "chat", type: post.chat?.type };
        await svc.entities.TelegramConfig.update(cfg.id, { seen_chats: seen });
      }
      // Topic names: Telegram carries a topic's name on the topic-creation message, which every post inside the
      // topic replies to, and on a rename. Remembered per chat:topic so reports can say "Signals 2", not 7026.
      const tid = post.message_thread_id != null ? String(post.message_thread_id) : "";
      const tname = post.forum_topic_created?.name || post.forum_topic_edited?.name || post.reply_to_message?.forum_topic_created?.name || "";
      console.log("telegramWebhook.topic", JSON.stringify({ cid, tid, tname, has_reply: !!post.reply_to_message, reply_keys: Object.keys(post.reply_to_message || {}), ftc: post.reply_to_message?.forum_topic_created ?? null }));
      if (cid && tid && tname) {
        const names = cfg.topic_names || {};
        if (names[`${cid}:${tid}`] !== tname) {
          names[`${cid}:${tid}`] = tname;
          await svc.entities.TelegramConfig.update(cfg.id, { topic_names: names });
          console.log("telegramWebhook.topic saved", `${cid}:${tid}`, tname);
        }
      }
    } catch (e) {
      console.warn("telegramWebhook: chat capture failed", e?.message);
    }

    // Forum-topic and media posts: a text post keeps its text in message.text
    // (entities live in a separate field and never change that); a media post
    // in a topic carries its text in caption. Both parse the same.
    const text = typeof post.text === "string" && post.text.length ? post.text : post.caption;
    const messageId = post.message_id;
    if (!text || messageId === undefined || messageId === null) {
      branchLog("skipped", "no_text", { update_type: kind, ...summarise(post) });
      console.warn("telegramWebhook: channel post without text, skipping", { messageId });
      return Response.json({ ok: true, skipped: "no_text" }, { status: 200 });
    }

    // Interactive desk: keep every message and what it asks for, whatever happens next. Best effort only: the
    // signal pipeline below never waits on it and is never changed by it.
    const deskPost = {
      chatId: String(post.chat?.id ?? ""),
      messageId: String(messageId),
      threadId: post.message_thread_id ?? null,
      replyToMessageId: post.reply_to_message?.message_id ?? null,
      text,
      at: post.date ? post.date * 1000 : Date.now(),
    };
    const deskRecord = async (isSignal: boolean) => {
      try {
        const { recordDeskMessage } = await import("../../shared/desk/record.ts");
        await recordDeskMessage(createClientFromRequest(req).asServiceRole, { ...deskPost, isSignal });
      } catch (e) {
        console.warn("telegramWebhook: desk record failed", e?.message);
      }
    };

    // 3b. A REPLY that closes an engine trade. Same intake, same chat, same
    // message id — there is no second listener. The reply is resolved to exactly
    // one signal through the message it answers; if it does not resolve, nothing
    // happens and the outcome is logged as "close message not matched". Any
    // message that is not a close reply falls straight through to the normal
    // signal pipeline below, unchanged.
    let closeResult: any = null;
    try {
      const { handleChannelClose } = await import("../../shared/autoexec/channelClose.ts");
      closeResult = await handleChannelClose({
        svc: createClientFromRequest(req).asServiceRole,
        chatId: String(post.chat?.id ?? ""),
        messageId: String(messageId),
        replyToMessageId: post.reply_to_message?.message_id ?? null,
        text,
      });
    } catch (e) {
      console.warn("telegramWebhook: channel close check failed", e?.message);
      closeResult = null;
    }
    if (closeResult?.isClose) {
      await deskRecord(false);
      const matched = Boolean(closeResult.matched);
      branchLog(matched ? "stored" : "skipped", matched ? "channel_close" : "close message not matched", {
        update_type: kind,
        ...summarise(post),
        ...(closeResult.signal_id ? { signal_id: closeResult.signal_id } : {}),
      });
      console.log("telegramWebhook: channel close", JSON.stringify(closeResult));
      return Response.json({ ok: true, close: closeResult }, { status: 200 });
    }

    // 4. Feed into the shared ingest pipeline (parse + dedupe + store).
    // The chat id is part of the dedupe key so posts from every channel the
    // bot belongs to are ingested, not just the first channel's.
    const base44 = createClientFromRequest(req);
    const result = await storeSignal(base44, text, String(messageId), post.chat?.id, post.message_thread_id);

    await deskRecord(!!result.ok && !result.duplicate && !(result as any).flushed);

    if (!result.ok) {
      // Rejected: log the reason loudly so nothing that looked like a signal
      // is silently dropped; ordinary chatter is acknowledged as noise.
      const outcome = result.looks_like_signal ? "rejected" : "not_parseable";
      branchLog(outcome, result.reason, { update_type: kind, ...summarise(post), errors: result.errors });
      if (result.looks_like_signal) {
        console.warn("telegramWebhook: REJECTED message that looked like a signal", { messageId, errors: result.errors });
      } else {
        console.log("telegramWebhook: message not a parseable signal", { messageId, errors: result.errors });
      }
      return Response.json({ ok: true, skipped: "not_a_signal", errors: result.errors }, { status: 200 });
    }

    branchLog(result.duplicate ? "skipped" : "stored", result.duplicate ? "duplicate_message" : "signal_created", {
      update_type: kind,
      ...summarise(post),
      signal_id: result.id,
      duplicate: !!result.duplicate,
    });
    console.log("telegramWebhook: signal stored", {
      messageId,
      id: result.id,
      duplicate: !!result.duplicate,
    });
    // Telegram requires 200 to consider delivery successful.
    return Response.json({ ok: true, id: result.id, duplicate: !!result.duplicate }, { status: 200 });
  } catch (error) {
    branchLog("error", error?.message || "unknown_error");
    console.error("telegramWebhook error:", error);
    // Return 200 even on error so Telegram doesn't hammer the webhook with retries.
    return Response.json({ ok: true, error: error.message }, { status: 200 });
  }
}