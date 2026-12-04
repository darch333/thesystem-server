import { createClientFromRequest } from "npm:@base44/sdk@0.8.52";
import { parseSignalMessage, storeSignal } from "../../shared/signalParser.ts";

// Admin import for legacy signals and Gold Buy/Sell Zone signals, including Hold targets.
// Dedupes on telegram_message_id. The Telegram webhook function calls the shared
// storeSignal directly; this endpoint remains for manual/testing ingestion.

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user || user.role !== "admin") return Response.json({ error: "Forbidden" }, { status: 403 });

    let body;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { raw_message, telegram_message_id, chat_id } = body || {};
    if (!raw_message) {
      return Response.json({ error: "raw_message is required" }, { status: 400 });
    }
    if (body.dry_run === true) return Response.json(parseSignalMessage(raw_message));
    if (!telegram_message_id) {
      return Response.json({ error: "telegram_message_id is required" }, { status: 400 });
    }

    const result = await storeSignal(base44, raw_message, telegram_message_id, chat_id);

    if (!result.ok) {
      return Response.json({ error: "Could not parse signal", details: result.errors }, { status: 422 });
    }
    return Response.json(result);
  } catch (error) {
    console.error("ingestSignal error:", error);
    return Response.json({ error: error.message }, { status: 500 });
  }
}