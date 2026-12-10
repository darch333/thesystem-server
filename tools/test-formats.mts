// Offline check of the strict gold format against his real post and some near-misses. No database, nothing is stored.
import { parseBareGold, parseLimitOrders } from "../app/shared/signals/formats.ts";
const good = `Party time

3758 - 3764

Sell

SL - 3768

TP1 - 3756
TP2 - 3754
TP3 - 3752
TP4 - 3750
TP5 - 3745

⚠️ This is not financial advice, just a personal trade idea that I’ll be taking. Trade at your own risk ⚠️

Rules:- after TP1 is called I always look to remove risk by utilising the below techniques….

I could set SL to entry for remaining layers

Or I could use trailing stop loss (experienced)

Or if I want to let it breathe, I can set my SL 30 pips from best entry.`;
const cases: [string, string, boolean][] = [
  ["his real post", good, true],
  ["no stop", "3758 - 3764\n\nSell\n\nTP1 - 3756", false],
  ["no target", "3758 - 3764\n\nSell\n\nSL - 3768", false],
  ["chatter", "TP1 hit, nice one, move SL to entry", false],
  ["sell with stop below entry", "3758 - 3764\nSell\nSL - 3750\nTP1 - 3756", false],
  ["his zone + Sell only (7:38)", "3763 - 3769\n\nSell", false],
  ["his zone + Sell only (7:52)", "3772 - 3778\n\nSell", false],
  ["first entry note", "3764.5 first entry", false],
  ["SL hit", "SL hit guys", false],
  ["running profit", "Below first entries\n\nRunning 35/40 pips profit\n\nLets start managing risk", false],
  ["team message", "TEAM MESSAGE 🚨\n\nWe have FOMC later this evening, the market will be weird today due to pre pricing and pre positioning.", false],
  ["a buy", "3758 - 3764\nBuy\nSL - 3750\nTP1 - 3770\nTP2 - 3775", true],
];
let bad = 0;
for (const [name, text, want] of cases) { const r = parseBareGold(text); const okk = r.ok === want; if (!okk) bad++; console.log(`${okk ? "OK  " : "FAIL"} ${name}: ${r.ok ? JSON.stringify(r.signal) : r.errors.join("; ")}`); }
const lim = `AP GOLD CLUB - LIMIT ORDERS
SET UP 2 📊 VIP 📱

👉 XAUUSD SELL LIMITS 3822

⭕ Stoploss: 3827
✅ Takeprofit 1: 3818
✅ Takeprofit 2: 3813
✅ Takeprofit 3: 3808
✅ Takeprofit 4: 3790

🛡 Trade management - once TP1 hits, set BE.
For educational and learning purposes only. Not financial advice.`;
const lc: [string, string, boolean][] = [
  ["limit post", lim, true],
  ["tiktok chatter", "https://vm.tiktok.com/ZGd4uCLuw/\n\nLike and comment pls guys ill chose a winner for a Christmas present", false],
  ["limit with no stop", "XAUUSD SELL LIMITS 3822\nTakeprofit 1: 3818", false],
  ["buy limit", "XAUUSD BUY LIMITS 3700\nStoploss: 3695\nTakeprofit 1: 3704", true],
  ["wrong side", "XAUUSD SELL LIMITS 3822\nStoploss: 3800\nTakeprofit 1: 3818", false],
];
for (const [name, text, want] of lc) { const r = parseLimitOrders(text); const okk = r.ok === want; if (!okk) bad++; console.log(`${okk ? "OK  " : "FAIL"} ${name}: ${r.ok ? JSON.stringify(r.signal) : r.errors.join("; ")}`); }
process.exit(bad ? 1 : 0);
