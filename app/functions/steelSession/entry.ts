import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { secrets } from 'base44:runtime';

// Steel cloud browser — provisions a live, interactive headful Chrome session,
// navigates it to the StarTrader referral URL via CDP, and returns the embeddable
// debugUrl (a WebRTC stream of the real browser). The frontend drops that URL
// into an iframe so members register on the real StarTrader without leaving OTM.
//
// Cloudflare strategy (free path):
//   1. solveCaptcha: true — Steel's in-session solver auto-handles Cloudflare
//      Turnstile ("verify you are human") without a paid residential proxy.
//   2. If the account lacks solver credits (Steel returns 403), fall back to a
//      plain headful session. The session is INTERACTIVE (debugConfig), so the
//      member can click through any remaining challenge themselves right in the
//      embedded iframe — they're driving the real browser.
//   3. Persistent shared profile keeps the cf_clearance cookie across sessions,
//      so after the first solve, subsequent members sail straight through.

const STEEL_API = 'https://api.steel.dev/v1';
const CONNECT_WS = 'wss://connect.steel.dev';


function steelHeaders() {
  const key = secrets.get('STEEL_API_KEY');
  if (!key) throw new Error('STEEL_API_KEY not set');
  return { 'Content-Type': 'application/json', 'steel-api-key': key };
}

async function steelFetch(path, init = {}) {
  const res = await fetch(`${STEEL_API}${path}`, {
    ...init,
    headers: { ...steelHeaders(), ...(init.headers || {}) },
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`Steel ${res.status}: ${body.error || body.message || text}`);
  return body;
}



// Minimal CDP-over-WebSocket client: navigates the session's page, waits for
// it to settle, then reads the page state so we can detect a Cloudflare
// "Just a moment…" interstitial (which renders as a blank/white frame in the
// embedded iframe) and tell the frontend to show a fallback hand-off.
function cdpNavigate(wsUrl, targetUrl, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { return reject(e); }
    let nextId = 1;
    const pending = new Map();
    const send = (method, params, sessionId) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { res, rej });
      const msg = { id, method, params: params || {} };
      if (sessionId) msg.sessionId = sessionId;
      ws.send(JSON.stringify(msg));
    });
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP timeout')); }, timeoutMs);
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message)); else p.res(msg.result);
      }
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP websocket error')); };
    ws.onclose = () => { clearTimeout(timer); };
    ws.onopen = async () => {
      try {
        const { targetInfos = [] } = await send('Target.getTargets');
        const page = targetInfos.find((t) => t.type === 'page');
        let sid;
        if (page) {
          const attached = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
          sid = attached.sessionId;
          await send('Page.enable', {}, sid);
          await send('Runtime.enable', {}, sid);
          await send('Page.navigate', { url: targetUrl }, sid);
        } else {
          const created = await send('Target.createTarget', { url: targetUrl });
          const attached = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
          sid = attached.sessionId;
          await send('Runtime.enable', {}, sid);
        }
        // Give the page a moment to load (or to surface the Cloudflare wall),
        // then read its state. Best-effort — never fatal to the response.
        let pageState = { cloudflare: false, title: '', url: targetUrl };
        try {
          await new Promise((r) => setTimeout(r, 6000));
          const evalRes = await send('Runtime.evaluate', {
            expression: `JSON.stringify({ u: location.href, t: document.title, b: document.body ? document.body.innerText.slice(0, 240) : '' })`,
            returnByValue: true,
          }, sid);
          const parsed = evalRes && evalRes.result && evalRes.result.value ? JSON.parse(evalRes.result.value) : {};
          const txt = `${parsed.t || ''} ${parsed.b || ''}`.toLowerCase();
          pageState = {
            cloudflare: txt.includes('just a moment') || txt.includes('performing security verification') || txt.includes('verify you are not a bot') || txt.includes('cf-chl'),
            title: parsed.t || '',
            url: parsed.u || targetUrl,
          };
        } catch {}
        clearTimeout(timer);
        try { ws.close(); } catch {}
        resolve({ navigated: true, pageState });
      } catch (e) {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        reject(e);
      }
    };
  });
}

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({})) || {};
    const action = body.action || 'create';

    if (action === 'release') {
      if (!body.sessionId) return Response.json({ error: 'sessionId required' }, { status: 400 });
      await steelFetch(`/sessions/${body.sessionId}/release`, { method: 'POST' });
      return Response.json({ released: true });
    }

    // Load the admin-managed onboarding config once — it carries the StarTrader
    // referral URL and the shared Steel profile id (so Cloudflare's clearance
    // cookie persists across sessions and members).
    let cfgRecord = null;
    try {
      const cfgs = await base44.asServiceRole.entities.OnboardingConfig.list();
      cfgRecord = cfgs && cfgs[0] ? cfgs[0] : null;
    } catch {}

    let url = body.url || (cfgRecord && cfgRecord.puprime_referral_url);
    if (!url) return Response.json({ error: 'No StarTrader referral URL configured' }, { status: 400 });

    const profileId = (cfgRecord && cfgRecord.steel_profile_id) || null;

    // Headful, interactive so the embedded viewer is a real, drivable browser.
    // On the first ever run there's no profile yet — pass persistProfile:true so
    // Steel creates one and returns its id, which we then save to config.
    const baseSession = {
      timeout: 600000,            // 10 min hard cap
      inactivityTimeout: 300000,  // release after 5 min idle
      headless: false,
      debugConfig: { interactive: true, systemCursor: true },
      ...(profileId ? { profileId, persistProfile: true } : { persistProfile: true }),
    };

    // Try the free Cloudflare-bypass path first: Steel's in-session CAPTCHA
    // solver auto-handles Turnstile without a paid residential proxy. If the
    // account lacks solver credits (403), fall back to a plain interactive
    // session — the member can still click through any challenge in the iframe.
    let session;
    let mode = 'plain';
    try {
      session = await steelFetch('/sessions', {
        method: 'POST',
        body: JSON.stringify({ ...baseSession, solveCaptcha: true }),
      });
      mode = 'solveCaptcha';
    } catch (e) {
      const msg = (e && e.message) || '';
      if (!/Steel 403/.test(msg)) throw e;
      session = await steelFetch('/sessions', {
        method: 'POST',
        body: JSON.stringify(baseSession),
      });
    }

    const sessionId = session.id;
    const debugUrl = session.debugUrl;
    if (!debugUrl) return Response.json({ error: 'Steel returned no debugUrl', session }, { status: 502 });

    // Navigate the cloud browser to the StarTrader referral page and read the
    // resulting page state so we can flag a Cloudflare wall to the frontend.
    const wsUrl = `${CONNECT_WS}?apiKey=${secrets.get('STEEL_API_KEY')}&sessionId=${sessionId}`;
    let navigated = false;
    let navError = null;
    let cloudflare = false;
    let pageTitle = '';
    try {
      const nav = await cdpNavigate(wsUrl, url, 26000);
      navigated = !!nav.navigated;
      if (nav.pageState) { cloudflare = nav.pageState.cloudflare; pageTitle = nav.pageState.title; }
    } catch (e) {
      navError = e.message || String(e);
    }

    // If this run created a new shared profile, persist its id to config so
    // every future session (this member and others) reuses the same clearance.
    const returnedProfileId = session.profileId || null;
    if (returnedProfileId && returnedProfileId !== profileId && cfgRecord && cfgRecord.id) {
      try {
        await base44.asServiceRole.entities.OnboardingConfig.update(cfgRecord.id, { steel_profile_id: returnedProfileId });
      } catch {}
    }

    return Response.json({
      sessionId,
      debugUrl,
      sessionViewerUrl: session.sessionViewerUrl,
      url,
      navigated,
      navError,
      cloudflare,
      pageTitle,
      mode,
      profileId: returnedProfileId || profileId,
    });
  } catch (error) {
    return Response.json({ error: error.message || 'Steel session failed' }, { status: 500 });
  }
}