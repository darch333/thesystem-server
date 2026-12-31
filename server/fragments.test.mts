// The interactive desk's saving side: every channel message kept, read, and linked to its signal.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import { entities as makeEntities } from "./store.ts";
import { assemble, readPiece, foldPieces, compose } from "../app/shared/signals/fragments.ts";
import { classifyDeskMessage } from "../app/shared/desk/classify.ts";

let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8")); const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8"));
for (const [, m] of Object.entries<any>(meta)) await pg.exec(`CREATE TABLE IF NOT EXISTS ${m.table} (id text PRIMARY KEY, created_date timestamptz NOT NULL DEFAULT now(), updated_date timestamptz NOT NULL DEFAULT now(), created_by text, created_by_id text, is_sample boolean NOT NULL DEFAULT false, data jsonb NOT NULL DEFAULT '{}'::jsonb)`);
const db: any = { query: (s: string, p?: any[]) => pg.query(s, p) };
const ents: any = makeEntities(db, meta, rls, { service: true } as any);
const svc = { entities: ents }; const rowsOf = (p: any) => (Array.isArray(p) ? p : p?.items || []);


const chat = "-100GLM"; let id = 100; let T = Date.parse("2026-12-31T13:40:00Z");
const send = async (text: string, extra: any = {}) => assemble(svc, { chatId: chat, messageId: String(++id), text, now: (T += 20_000), ...extra });
const ev = async () => rowsOf(await ents.SignalDraft.filter({ chat_id: chat }));

t("reads a price piece", JSON.stringify(readPiece("TP 1 3558")?.tps) === '{"tp1":3558}');
t("targets word with no price is not a piece", readPiece("TP 1 SMASHED") === null && readPiece("BE HIT") === null && readPiece("FULL TP INCOMING") === null);
t("entry zone piece", JSON.stringify(readPiece("@3570-3564")?.zone) === "[3564,3570]" && JSON.stringify(readPiece("ENTRY @3562-3559")?.zone) === "[3559,3562]");
t("stop piece, three ways", readPiece("SL 3572")?.sl === 3572 && readPiece("SL - 3572")?.sl === 3572 && readPiece("let's move SL to 3565 for a bit more room")?.sl === 3565);

// The signal as GLM posted it on the day: READY SIGNAL / SELL GOLD / @3570-3564 / SL 3572 / TP 1 3558 / TP 2 ...
let r: any = await send("READY SIGNAL"); t("ready signal alone: nothing yet", !r.composed, r);
r = await send("SELL GOLD"); t("direction alone: nothing yet", !r.composed, r);
r = await send("@3570-3564"); t("entry alone: nothing yet", !r.composed, r);
r = await send("SL 3572"); t("stop alone: nothing yet", !r.composed, r);
r = await send("TP 1 3558"); t("one target is not enough yet", !r.composed, r);
r = await send("TP 2 3555");
t("second target completes it", !!r.composed && r.composed === "3564 - 3570\nSell\nSL - 3572\nTP1 - 3558\nTP2 - 3555", r);
t("the composed text is a valid signal", (await import("../app/shared/signals/formats.ts")).parseBareGold(r.composed).ok);
const made = r.messageId;
await ents.SignalDraft.update((await ev())[0].id, { signal_id: "sigX" });
const sigX = await ents.Signal.create({ id: "sigX", telegram_message_id: chat + ":" + made, origin_chat_id: chat, pair: "XAUUSD", direction: "sell", entry_min: 3564, entry_max: 3570, stop_loss: 3572, tp1: 3558, tp2: 3555, status: "active" });
r = await send("TP 3 3550");
t("a later target joins the signal already made", !r.composed && /added tp3/.test(r.note), r);
t("and is saved on the signal", (await ents.Signal.get(sigX.id)).tp3 === 3550);
r = await send("TP 1 SMASHED"); t("an update message is not a piece and makes nothing new", !r.composed, r);
r = await send("READY SIGNAL"); t("ready signal starts a fresh draft", !r.composed && (await ev()).filter((d: any) => d.status === "open").length === 1, r);

// Targets first, entry next, stop given later as "move SL"
let r2: any = await send("TP 1 3557\nTP 2 3554\nTP 3 3550"); t("three targets in one post: no entry yet", !r2.composed, r2);
r2 = await send("ENTRY @3562-3559"); t("entry arrives: still no stop", !r2.composed, r2);
r2 = await send("let's move SL to 3565 for a bit more room");
t("side is worked out from the levels (targets below entry = sell)", !!r2.composed && /\nSell\n/.test(r2.composed) && /SL - 3565/.test(r2.composed), r2);

// One-target signal released by the next non-price message
await send("READY SIGNAL"); await send("BUY GOLD"); await send("@3500-3496"); await send("SL 3490");
r = await send("TP 1 3510"); t("one target waits", !r.composed, r);
r = await send("TP 1 SMASHED");
t("next non-price post releases it", !!r.composed && r.flushed === true && /Buy/.test(r.composed) && /TP1 - 3510/.test(r.composed), r);

// Edited stop replaces the old one before the signal is made
await send("READY SIGNAL"); await send("SELL GOLD"); await send("@3570-3564");
const slId = String(id + 1); await send("SL 3562");
r = await send("TP 1 3558"); r = await send("TP 2 3555", {});
t("a wrong stop is refused, the draft waits", !r.composed && /stop is not above/.test(r.note || ""), r);
r = await send("SL 3572 (fixed)", { edited: true, messageId: slId });
t("editing the stop post fixes it and completes the signal", !!r.composed && /SL - 3572/.test(r.composed), r);
r = await send("SL 3580", { edited: true, messageId: slId });
t("an edit after the signal was made changes nothing", !r.composed && /not changed|not part/.test(r.note || ""), r);


// She sometimes posts the stop as a bare number and edits "SL" in afterwards; and trades other pairs now and then.
await send("READY SIGNAL"); await send("SELL GOLD"); await send("@3570-3564"); const bare = String(id + 1); let rr: any = await send("3572");
t("a bare number is not a piece", !rr.composed, rr);
await send("TP 1 3558"); rr = await send("TP 2 3552"); t("still waiting without a stop", !rr.composed && /no stop/.test(rr.note || ""), rr);
rr = await send("SL 3572", { edited: true, messageId: bare });
t("the edit that adds SL counts as the stop piece and completes the signal", !!rr.composed && /SL - 3572/.test(rr.composed) && rr.std === false, rr);
await send("READY SIGNAL"); await send("BUY EURUSD"); await send("@1.0850-1.0840"); await send("SL 1.0830"); await send("TP 1 1.0870");
rr = await send("TP 2 1.0890");
t("another pair is made as that pair", !!rr.composed && /^EURUSD/.test(rr.composed) && rr.std === true, rr);
t("gold stays the default pair", foldPieces({ "1": "SELL", "2": "@3570-3564" }).pair === "XAUUSD");

// the pieces already saved on the desk move into the trade's box once the signal exists
{
  const { linkDraft } = await import("../app/shared/signals/fragments.ts");
  const c2 = "-100LINK"; const mk = (i: number) => ents.DeskMessage.create({ key: `${c2}:${i}`, chat_id: c2, text: "piece " + i, kinds: ["chatter"], signal_id: "" });
  await mk(1); await mk(2); await mk(3);
  await ents.SignalDraft.create({ chat_id: c2, thread_id: "", status: "emitted", parts: { "1": "a", "2": "b" } });
  await linkDraft(svc, c2, "", "sigLINK");
  const rows = rowsOf(await ents.DeskMessage.filter({ chat_id: c2 }));
  t("the draft's pieces are linked to the signal", rows.filter((x: any) => x.signal_id === "sigLINK").length === 2 && rows.find((x: any) => x.key === `${c2}:3`).signal_id === "", rows.map((x: any) => x.key + ":" + x.signal_id));
}
// the day's other messages are not pieces
t("chatter is nothing", readPiece("GLM Forwarding") === null && readPiece("Make sure your SL is at BE") === null);

const { classifyDeskMessage: cl } = await import("../app/shared/desk/classify.ts");
t("CLOSE with an emoji is a close", cl("CLOSE ❌").kinds.includes("close_all"), cl("CLOSE ❌"));
t("if price goes past 3570 close is a standing instruction, not a close now", cl("If price goes past 3570 close").kinds.includes("close_if") && !cl("If price goes past 3570 close").kinds.includes("close_all") && cl("If price goes past 3570 close").price === 3570, cl("If price goes past 3570 close"));
t("take more entries", cl("take more entries").kinds.includes("add_entry") && cl("Add more entries here").kinds.includes("add_entry"));
t("partials and move stop still read", cl("take partials").kinds.includes("partials") && cl("move SL to 3560").kinds.includes("move_sl"));
t("chatter stays chatter", cl("good morning").kinds.join() === "chatter");
t("closing price words are not a close", !cl("the candle closed above").kinds.includes("close_all"));
console.log(bad ? `${bad} FAILED` : "all ok"); process.exit(bad ? 1 : 0);
