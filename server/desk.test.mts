// The interactive desk's saving side: every channel message kept, read, and linked to its signal.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import { entities as makeEntities } from "./store.ts";
import { recordDeskMessage } from "../app/shared/desk/record.ts";
import { classifyDeskMessage } from "../app/shared/desk/classify.ts";

let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8")); const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8"));
for (const [, m] of Object.entries<any>(meta)) await pg.exec(`CREATE TABLE IF NOT EXISTS ${m.table} (id text PRIMARY KEY, created_date timestamptz NOT NULL DEFAULT now(), updated_date timestamptz NOT NULL DEFAULT now(), created_by text, created_by_id text, is_sample boolean NOT NULL DEFAULT false, data jsonb NOT NULL DEFAULT '{}'::jsonb)`);
const db: any = { query: (s: string, p?: any[]) => pg.query(s, p) };
const ents: any = makeEntities(db, meta, rls, { service: true } as any);
const svc = { entities: ents }; const rowsOf = (p: any) => (Array.isArray(p) ? p : p?.items || []);

const sig = await ents.Signal.create({ telegram_message_id: "-100:50", origin_chat_id: "-100", origin_thread_id: "7", pair: "XAUUSD", broker_symbol: "XAUUSD", direction: "buy", entry_min: 2000, entry_max: 2001, stop_loss: 1990, status: "active" });
const other = await ents.Signal.create({ telegram_message_id: "-200:9", origin_chat_id: "-200", pair: "EURUSD", direction: "sell", entry_min: 1, entry_max: 1, stop_loss: 1, status: "closed" });

let r: any = await recordDeskMessage(svc, { chatId: "-100", messageId: "51", threadId: "7", replyToMessageId: "50", text: "TP1 HIT +53 pips. Take partials, set BE" });
t("reply links exactly", r.stored && r.link === "reply", r);
let row = rowsOf(await ents.DeskMessage.filter({ key: "-100:51" }))[0];
t("kinds read and signal attached", row.signal_id === sig.id && row.kinds.includes("partials") && row.kinds.includes("move_be") && row.kinds.includes("tp_hit") && row.direction === "buy" && row.pair === "XAUUSD", row);

r = await recordDeskMessage(svc, { chatId: "-100", messageId: "52", threadId: "7", text: "Move SL to 2005" });
row = rowsOf(await ents.DeskMessage.filter({ key: "-100:52" }))[0];
t("no reply: linked to the recent signal in the same topic", r.link === "recent" && row.signal_id === sig.id && row.price === 2005, row);

r = await recordDeskMessage(svc, { chatId: "-100", messageId: "53", threadId: "9", text: "good morning team" });
row = rowsOf(await ents.DeskMessage.filter({ key: "-100:53" }))[0];
t("a different topic of the same chat is not linked", row.signal_id === "" && row.link === "", row);

r = await recordDeskMessage(svc, { chatId: "-200", messageId: "10", text: "hi" });
row = rowsOf(await ents.DeskMessage.filter({ key: "-200:10" }))[0];
t("a closed signal is never linked", row.signal_id === "" && row.kinds[0] === "chatter", row);

r = await recordDeskMessage(svc, { chatId: "-100", messageId: "51", text: "TP1 HIT again" });
t("a repeat delivery is ignored", r.stored === false && r.reason === "duplicate", r);
r = await recordDeskMessage(svc, { chatId: "-100", messageId: "60", text: "XAUUSD BUY 2000", isSignal: true });
row = rowsOf(await ents.DeskMessage.filter({ key: "-100:60" }))[0];
t("a signal post is stored as a signal (kept off the feed)", row.is_signal === true && row.signal_id === "", row);
t("classifier: close and wait", classifyDeskMessage("Close all now").kinds.includes("close_all") && classifyDeskMessage("wait for price to reach 2000").kinds.includes("wait"));

// ── alerts to the members who took the trade ──
const { notifyDeskUpdate, deskUpdateText, deskUpdateOwners } = await import("../app/shared/push/events.ts");
t("alert text: partials + break even", deskUpdateText(classifyDeskMessage("Take partials and set BE")) === "Trader says move your stop to break even · Trader says take partials", deskUpdateText(classifyDeskMessage("Take partials and set BE")));
t("alert text: tp hit with pips", deskUpdateText(classifyDeskMessage("TP1 HIT +53 pips")) === "TP1 hit · +53 pips", deskUpdateText(classifyDeskMessage("TP1 HIT +53 pips")));
t("alert text: chatter sends nothing", deskUpdateText(classifyDeskMessage("good morning")) === "");
t("alert text: conditional is marked", /if you are holding/.test(deskUpdateText(classifyDeskMessage("if you are holding set BE"))));
await ents.AutoCopyOrder.create({ owner_user_id: "u-took", signal_id: sig.id, pair: "XAUUSD", direction: "buy", status: "sent" });
await ents.AutoCopyOrder.create({ owner_user_id: "u-closed", signal_id: sig.id, pair: "XAUUSD", direction: "buy", status: "sent", closed_at: new Date().toISOString() });
await ents.AutoCopyOrder.create({ owner_user_id: "u-other", signal_id: other.id, pair: "EURUSD", direction: "sell", status: "sent" });
await ents.PushSubscription.create({ owner_user_id: "u-took", endpoint: "https://push.invalid/x", p256dh: "p", auth: "a", active: true });
t("only members who still hold THAT signal are chosen", JSON.stringify(await deskUpdateOwners(svc, String(sig.id))) === JSON.stringify(["u-took"]));
let a: any = await notifyDeskUpdate(svc, { signalId: String(sig.id), messageKey: "-100:70", instrument: "XAUUSD", direction: "buy", kinds: ["move_be"], conditional: false, at: Date.now() });
t("an update reaches the one holder", a?.ok && a.recipients === 1, a);
const led = rowsOf(await ents.RepairLog.filter({})).filter((x: any) => String(x.run_id).startsWith("push:evt:deskupdate:"));
t("one ledger line, for the holder only", led.length === 1 && String(led[0].run_id).includes("u-took"), led.map((x: any) => x.run_id));
a = await notifyDeskUpdate(svc, { signalId: String(sig.id), messageKey: "-100:70", instrument: "XAUUSD", direction: "buy", kinds: ["move_be"], at: Date.now() });
t("the same update is never sent twice", (rowsOf(await ents.RepairLog.filter({})).filter((x: any) => String(x.run_id).startsWith("push:evt:deskupdate:"))).length === 1);
a = await notifyDeskUpdate(svc, { signalId: String(sig.id), messageKey: "-100:71", instrument: "XAUUSD", direction: "buy", kinds: ["chatter"], at: Date.now() });
t("chatter sends nothing", a?.skipped === true, a);
await ents.NotificationSetting.create({ owner_user_id: "u-took", desk_updates: false });
a = await notifyDeskUpdate(svc, { signalId: String(sig.id), messageKey: "-100:72", instrument: "XAUUSD", direction: "buy", kinds: ["partials"], at: Date.now() });
t("a member who turned trader updates off gets none", rowsOf(await ents.RepairLog.filter({})).filter((x: any) => String(x.run_id).includes("-100:72")).length === 0, a);
console.log(bad ? `${bad} FAILED` : "all ok"); process.exit(bad ? 1 : 0);
