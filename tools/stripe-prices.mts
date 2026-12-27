// Lists the active Stripe prices (id, amount, interval) so the right STRIPE_PRICE_ID can be copied. Never prints a key.
// Also reports whether the saved key is live or test and whether the saved price id exists. Usage: thesystem-run tools/stripe-prices.mts
const key = process.env.STRIPE_SECRET_KEY || "";
if (!key) { console.error("STRIPE_SECRET_KEY is not saved yet."); process.exit(1); }
console.log(`key type: ${key.startsWith("sk_live") ? "LIVE" : key.startsWith("rk_live") ? "LIVE (restricted)" : key.startsWith("sk_test") || key.startsWith("rk_test") ? "TEST" : "unknown"}, ${key.length} characters`);
const get = async (p: string) => { const r = await fetch(`https://api.stripe.com/v1${p}`, { headers: { Authorization: `Bearer ${key}` } }); return { status: r.status, j: await r.json().catch(() => ({})) as any }; };
const l = await get("/prices?active=true&limit=20");
if (l.status !== 200) { console.error(`Stripe said ${l.status}: ${l.j?.error?.message || "error"}`); process.exit(1); }
for (const p of l.j.data) console.log(`${p.id} | ${(p.unit_amount ?? 0) / 100} ${String(p.currency).toUpperCase()} | ${p.recurring ? "every " + p.recurring.interval : "one-off"} | tax ${p.tax_behavior} | ${p.nickname || ""}`);
const saved = process.env.STRIPE_PRICE_ID || "";
if (saved) { const s = await get(`/prices/${encodeURIComponent(saved)}`); console.log(`saved STRIPE_PRICE_ID (${saved.slice(0, 6)}…): ${s.status === 200 ? "OK, found in Stripe" : "NOT a valid price"}`); }
