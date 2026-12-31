/* Trader Desk tab. Adds a "Desk" pill to the Signals page pill row (Signals | Active Trades | Stats ...). Opening it
   shows, for every trade the trader has posted updates on: what the trader said (newest first), whether the member is
   in that trade, and one-tap actions (Break even, Take partials, Move stop, Close) on the member's OWN matching
   positions. Every action needs a second tap. A switch turns the push alert on and off for trader updates.
   Reads deskFeed + getFxRelayerPositions; acts through setBreakeven / closeFxRelayerPosition / setPositionStop.
   Remove the script tag in index.html to remove it. */
(function () {
  var APP = '6a74f2003f7b0b8c2e11b5c5', SEEN = 'sys:desktab:seen';
  var pick = (function () { try { return localStorage.getItem('sys:desktab:pick') || ''; } catch (e) { return ''; } })(), subPick = '', justOff = false, msgs = [], sigs = [], showAll = false, hiddenN = 0, subTot = {}, deskList = [], poss = [], posOk = false, on = false, hidden = false, signedIn = false, alerts = null, busy = {}, armed = '', expanded = {}, loaded = false, errorText = '';
  var feedTimer = null, posTimer = null; window.__dk = function () { return { signedIn: signedIn, hidden: hidden, row: !!rowEl() }; };

  function tok() { try { return localStorage.getItem('base44_access_token') || localStorage.getItem('token') || ''; } catch (e) { return ''; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function call(fn, body) {
    return fetch('/api/apps/' + APP + '/functions/' + fn, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok() }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j.__status = r.status; return j; }); });
  }
  function seen() { try { return Number(localStorage.getItem(SEEN) || 0); } catch (e) { return 0; } }
  function unread() { var s = seen(); return msgs.filter(function (m) { return m.signal && Date.parse(m.at) > s; }).length; }

  var CSS = '' +
    '[data-dk-hide]{display:none!important}' +
    '[data-dk-nsig]{display:none!important}' +
    '#dk-seg{position:relative;display:flex;width:100%;max-width:360px;margin-top:20px;padding:4px;border-radius:999px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.09)}' +
    '#dk-seg .th{position:absolute;top:4px;bottom:4px;left:4px;width:calc(50% - 4px);border-radius:999px;background:#f2f2f5;transition:transform .28s cubic-bezier(.3,.8,.3,1)}' +
    '#dk-seg.on .th{transform:translateX(100%)}' +
    '#dk-seg button{position:relative;z-index:1;flex:1;min-height:42px;border:0;background:transparent;color:#9a9aa4;font:600 14px "Space Grotesk",system-ui;cursor:pointer;border-radius:999px;transition:color .2s}' +
    '#dk-seg button.a{color:#0b0b0d}' +
    '#dk-seg i{position:absolute;top:2px;right:14px;min-width:18px;height:18px;border-radius:999px;background:#8b5cf6;color:#fff;font:700 11px/18px "Space Grotesk",system-ui;text-align:center;padding:0 5px;font-style:normal}' +
    '#dk-tab{animation:dkr .28s cubic-bezier(.3,.8,.3,1)}@keyframes dkr{from{opacity:0;transform:translateX(40px)}to{opacity:1;transform:none}}' +
    '[data-dk-left]{animation:dkl .28s cubic-bezier(.3,.8,.3,1)}@keyframes dkl{from{opacity:0;transform:translateX(-40px)}to{opacity:1;transform:none}}' +
    '#dk-tab .sub{position:relative;margin:0 0 14px;max-width:360px}' +
    '#dk-tab .sub select{appearance:none;-webkit-appearance:none;width:100%;min-height:46px;padding:0 44px 0 16px;border-radius:999px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.04);color:#f4f4f5;font:600 14px "Space Grotesk",system-ui}' +
    '#dk-tab .sub:after{content:"";position:absolute;right:18px;top:50%;width:8px;height:8px;border-right:2px solid #9a9aa4;border-bottom:2px solid #9a9aa4;transform:translateY(-70%) rotate(45deg);pointer-events:none}' +
    '#dk-tab .sub option{background:#17171c;color:#f4f4f5}' +
    '#dk-tab{margin-top:16px;color:#f4f4f5;font-family:"Space Grotesk",system-ui,sans-serif}' +
    '#dk-tab .hd{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}' +
    '#dk-tab .hd b{font-size:20px;letter-spacing:-.01em}' +
    '#dk-tab .live{display:inline-flex;align-items:center;gap:7px;font:500 12px "JetBrains Mono",monospace;color:#9a9aa4}' +
    '#dk-tab .live:before{content:"";width:7px;height:7px;border-radius:50%;background:#34d399;box-shadow:0 0 0 4px rgba(52,211,153,.15)}' +
    '#dk-tab .al{display:flex;align-items:center;gap:12px;justify-content:space-between;padding:12px 14px;border-radius:18px;background:rgba(139,92,246,.09);border:1px solid rgba(139,92,246,.28);margin-bottom:14px}' +
    '#dk-tab .al span{font-size:13px;line-height:1.35;color:#d9d9e0}#dk-tab .al span b{display:block;color:#fff;font-size:14px;margin-bottom:1px}' +
    '#dk-tab .sw{flex:none;position:relative;width:46px;height:28px;border-radius:999px;border:0;background:#2a2a31;cursor:pointer;transition:background .15s}' +
    '#dk-tab .sw:after{content:"";position:absolute;top:3px;left:3px;width:22px;height:22px;border-radius:50%;background:#fff;transition:transform .15s}' +
    '#dk-tab .sw[aria-checked=true]{background:#8b5cf6}#dk-tab .sw[aria-checked=true]:after{transform:translateX(18px)}' +
    '#dk-tab .grid{display:grid;gap:14px;grid-template-columns:1fr}' +
    '@media(min-width:900px){#dk-tab .grid{grid-template-columns:1fr 1fr}}' +
    '#dk-tab .tc{border-radius:22px;border:1px solid rgba(255,255,255,.09);background:linear-gradient(180deg,#141418,#101013);padding:16px;display:flex;flex-direction:column;gap:12px;min-width:0}' +
    '#dk-tab .tc.mine{border-color:rgba(139,92,246,.35)}' +
    '#dk-tab .top{display:flex;align-items:center;justify-content:space-between;gap:10px}' +
    '#dk-tab .sym{display:flex;align-items:center;gap:10px;min-width:0}' +
    '#dk-tab .sym b{font-size:18px;letter-spacing:-.01em}' +
    '#dk-tab .dir{font:700 11px "JetBrains Mono",monospace;letter-spacing:.06em;padding:4px 9px;border-radius:999px}' +
    '#dk-tab .dir.buy{background:rgba(52,211,153,.14);color:#34d399}#dk-tab .dir.sell{background:rgba(248,113,113,.14);color:#f87171}' +
    '#dk-tab .st{font:500 11px "JetBrains Mono",monospace;color:#9a9aa4;text-transform:uppercase;letter-spacing:.06em}' +
    '#dk-tab .you{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:14px;background:rgba(255,255,255,.04);font-size:13px;color:#b4b4bb}' +
    '#dk-tab .you b{color:#fff;font-weight:600}#dk-tab .you .pl{font:600 14px "JetBrains Mono",monospace}' +
    '#dk-tab .pl.up{color:#34d399}#dk-tab .pl.dn{color:#f87171}' +
    '#dk-tab .dir.lim{background:rgba(251,191,36,.14);color:#fbbf24;margin-left:6px}#dk-tab .lv{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 12px}#dk-tab .lv span{padding:6px 10px;border-radius:12px;background:rgba(255,255,255,.05);font:600 12px "JetBrains Mono",monospace;color:#f4f4f5}#dk-tab .lv i{display:block;font-style:normal;font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:#8b8b94;margin-bottom:2px}#dk-tab .you.ln{margin-bottom:0;color:#fbbf24}' +
    '#dk-tab .acts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}' +
    '#dk-tab .acts button{min-height:46px;border-radius:14px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.04);color:#f4f4f5;font:600 13px "Space Grotesk",system-ui;cursor:pointer;padding:0 10px;position:relative}' +
    '#dk-tab .acts button.sug{border-color:#8b5cf6;background:rgba(139,92,246,.16)}' +
    '#dk-tab .acts button.arm{background:#f2f2f5;color:#0b0b0d;border-color:#f2f2f5}' +
    '#dk-tab .acts button.danger.arm{background:#f87171;border-color:#f87171;color:#0b0b0d}' +
    '#dk-tab .acts button:disabled{opacity:.38;cursor:default}' +
    '#dk-tab .acts button small{display:block;font:500 10px "JetBrains Mono",monospace;color:#c4b5fd;margin-top:1px}' +
    '#dk-tab .acts button.arm small{color:inherit}' +
    '#dk-tab .res{font-size:13px;color:#b4b4bb}#dk-tab .res.bad{color:#f0a0a0}' +
    '#dk-tab .tl{display:flex;flex-direction:column;gap:0;margin-top:2px}' +
    '#dk-tab .ev{display:grid;grid-template-columns:14px 1fr;gap:10px;padding:0 0 12px}' +
    '#dk-tab .ev:last-child{padding-bottom:0}' +
    '#dk-tab .ev .dot{position:relative}' +
    '#dk-tab .ev .dot:before{content:"";position:absolute;left:3px;top:5px;width:8px;height:8px;border-radius:50%;background:#52525b}' +
    '#dk-tab .ev .dot:after{content:"";position:absolute;left:6.5px;top:16px;bottom:-12px;width:1px;background:rgba(255,255,255,.1)}' +
    '#dk-tab .ev:last-child .dot:after{display:none}' +
    '#dk-tab .ev.k-tp .dot:before{background:#34d399}#dk-tab .ev.k-sl .dot:before{background:#f87171}#dk-tab .ev.k-act .dot:before{background:#8b5cf6}' +
    '#dk-tab .ev .w{font:500 11px "JetBrains Mono",monospace;color:#8b8b94;margin-bottom:3px;display:flex;gap:6px;flex-wrap:wrap;align-items:center}' +
    '#dk-tab .ev .t{font-size:14px;line-height:1.4;white-space:pre-wrap;word-break:break-word;color:#e4e4e7}' +
    '#dk-tab .chip{border-radius:999px;padding:1px 8px;font:600 10px "JetBrains Mono",monospace;letter-spacing:.03em;background:rgba(255,255,255,.07);color:#d4d4d8}' +
    '#dk-tab .chip.g{background:rgba(52,211,153,.14);color:#34d399}#dk-tab .chip.r{background:rgba(248,113,113,.14);color:#f87171}#dk-tab .chip.v{background:rgba(139,92,246,.2);color:#c4b5fd}' +
    '#dk-tab .more{align-self:flex-start;background:none;border:0;color:#c4b5fd;font:600 13px "Space Grotesk",system-ui;cursor:pointer;padding:6px 0;min-height:36px}' +
    '#dk-tab h4{margin:22px 0 10px;font:600 12px "JetBrains Mono",monospace;letter-spacing:.1em;text-transform:uppercase;color:#8b8b94}' +
    '#dk-tab .chat{border-radius:16px;border:1px solid rgba(255,255,255,.07);padding:10px 12px;margin-bottom:8px;font-size:13px;color:#b4b4bb}' +
    '#dk-tab .chat time{display:block;font:500 11px "JetBrains Mono",monospace;color:#71717a;margin-bottom:2px}' +
    '#dk-tab .cm{margin:0 0 14px;padding:8px 10px;border-radius:16px;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.07)}#dk-tab .cmh{font:600 10px "JetBrains Mono",monospace;letter-spacing:.1em;text-transform:uppercase;color:#8b8b94;margin:0 2px 6px}#dk-tab .cm .chat{margin:0;padding:4px 4px;border:0;border-top:1px solid rgba(255,255,255,.05);border-radius:0;font-size:12px;line-height:1.35;display:flex;gap:8px}#dk-tab .cm .chat:first-of-type{border-top:0}#dk-tab .cm .chat time{display:inline;margin:0;flex:none}' +
    '#dk-tab .empty{padding:44px 18px;text-align:center;border-radius:22px;border:1px dashed rgba(255,255,255,.14);color:#9a9aa4;font-size:14px;line-height:1.5}' +
    '#dk-tab .empty b{display:block;color:#f4f4f5;font-size:16px;margin-bottom:4px}' +
    '#dk-tab .tabs{display:flex;gap:8px;overflow-x:auto;padding:2px 0 14px;-webkit-overflow-scrolling:touch;scrollbar-width:none}#dk-tab .tabs::-webkit-scrollbar{display:none}' +
    '#dk-tab .tb{flex:none;display:flex;align-items:center;gap:9px;min-height:48px;padding:0 16px 0 8px;border-radius:999px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.03);color:#b4b4bb;font:600 14px "Space Grotesk",system-ui;cursor:pointer}' +
    '#dk-tab .tb.on{background:#f2f2f5;color:#0b0b0d;border-color:#f2f2f5}' +
    '#dk-tab .tb em{font-style:normal;min-width:20px;height:20px;border-radius:999px;background:#8b5cf6;color:#fff;font:700 11px/20px "JetBrains Mono",monospace;text-align:center;padding:0 6px}' +
    '#dk-tab .lg{flex:none;width:32px;height:32px;border-radius:50%;overflow:hidden;display:grid;place-items:center;font:700 13px "Space Grotesk",system-ui;color:#fff;background:#3f3f46;border:1px solid rgba(255,255,255,.14)}' +
    '#dk-tab .lg img{width:100%;height:100%;object-fit:cover;display:block}' +
    '#dk-tab .lg.sm{width:22px;height:22px;font-size:10px}' +
    '#dk-tab .dh{display:flex;align-items:center;gap:12px;margin:2px 0 14px}#dk-tab .dh b{font-size:22px;letter-spacing:-.02em}#dk-tab .dh span{display:block;color:#9a9aa4;font-size:13px}' +
    '#dk-tab .hero{padding:20px;border-radius:26px;background:radial-gradient(120% 90% at 0% 0%,rgba(139,92,246,.22),transparent 60%),linear-gradient(180deg,#17171c,#101013)}' +
    '#dk-tab .big{display:flex;align-items:flex-end;justify-content:space-between;gap:12px}' +
    '#dk-tab .big .n{font:700 34px/1 "JetBrains Mono",monospace;letter-spacing:-.03em}' +
    '#dk-tab .big .l{font:500 11px "JetBrains Mono",monospace;color:#9a9aa4;text-transform:uppercase;letter-spacing:.08em;margin-bottom:6px}' +
    '#dk-tab .bar{position:relative;height:8px;border-radius:99px;background:linear-gradient(90deg,rgba(248,113,113,.35),rgba(255,255,255,.08) 50%,rgba(52,211,153,.35))}' +
    '#dk-tab .bar i{position:absolute;top:50%;width:16px;height:16px;border-radius:50%;background:#fff;border:3px solid #8b5cf6;transform:translate(-50%,-50%);box-shadow:0 0 0 5px rgba(139,92,246,.25)}' +
    '#dk-tab .bl{display:flex;justify-content:space-between;font:500 11px "JetBrains Mono",monospace;color:#8b8b94;margin-top:7px}' +
    '#dk-tab .live2{display:inline-flex;align-items:center;gap:6px;font:600 11px "JetBrains Mono",monospace;color:#34d399;letter-spacing:.08em}' +
    '#dk-tab .live2:before{content:"";width:7px;height:7px;border-radius:50%;background:#34d399;animation:dkp 1.6s infinite}@keyframes dkp{0%{box-shadow:0 0 0 0 rgba(52,211,153,.55)}100%{box-shadow:0 0 0 9px rgba(52,211,153,0)}}' +
    '#dk-tab .ev .t{background:rgba(255,255,255,.05);border-radius:4px 16px 16px 16px;padding:10px 13px}' +
    '#dk-tab .ev:first-child .t{background:rgba(139,92,246,.14);border:1px solid rgba(139,92,246,.35)}' +
    '#dk-tab .calm{padding:46px 18px;text-align:center;border-radius:26px;border:1px dashed rgba(255,255,255,.14);color:#9a9aa4;font-size:14px;line-height:1.5}' +
    '#dk-tab .calm .lg{margin:0 auto 12px;width:56px;height:56px;font-size:22px}#dk-tab .calm b{display:block;color:#f4f4f5;font-size:17px;margin-bottom:4px}' +
    '@media(min-width:900px){#dk-tab .grid.h{grid-template-columns:1fr 1fr;align-items:stretch;grid-auto-rows:auto}#dk-tab .grid.h .hero,#dk-tab .grid.h .tc:only-child{grid-column:1/-1}#dk-tab .grid.h .tc{display:flex;flex-direction:column;height:100%}}' +
    '#dk-tab .acts button:last-child:nth-child(odd){grid-column:1/-1}#dk-tab .tc .acts{margin-bottom:14px}' +
    '@media(max-width:480px){#dk-tab .acts button{font-size:12.5px}}';

  function css() {
    if (document.getElementById('dk-css')) return;
    var s = document.createElement('style'); s.id = 'dk-css'; s.textContent = CSS; document.head.appendChild(s);
  }

  function when(iso) {
    var d = new Date(iso); if (isNaN(d)) return '';
    var t = d.toTimeString().slice(0, 5);
    return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + t;
  }
  function dirOf(p) { var t = String(p.type == null ? '' : p.type).toLowerCase(); if (/sell/.test(t) || t === '1') return 'sell'; if (/buy/.test(t) || t === '0') return 'buy'; return ''; }
  function mineFor(sig) {
    var sym = String(sig.symbol || '').toUpperCase();
    return poss.filter(function (p) { var ps = String(p.symbol || '').toUpperCase(); return ps && sym && (ps === sym || ps.indexOf(sym) === 0 || sym.indexOf(ps) === 0) && dirOf(p) === sig.direction; });
  }
  function money(n) { n = Number(n) || 0; return (n >= 0 ? '+' : '−') + '$' + Math.abs(n).toFixed(2); }

  var HUES = ['#8b5cf6', '#0ea5e9', '#f59e0b', '#10b981', '#ec4899', '#ef4444'];
  function slug(n) { return String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }
  function badge(name, sm, logo) {
    var k = slug(name), h = 0; for (var i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) % 997;
    var ini = esc(String(name || '?').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 2).toUpperCase());
    var a = logo ? '/assets/traders/' + esc(logo) + '.jpg' : '/assets/traders/' + esc(k) + '.png';
    var b = '/assets/traders/' + esc(k) + '.png';
    return '<span class="lg' + (sm ? ' sm' : '') + '" style="background:' + HUES[h % HUES.length] + '"><img src="' + a + '" alt="" onerror="if(!this.dataset.t){this.dataset.t=1;this.src=\'' + b + '\'}else{this.remove()}">' + ini + '</span>';
  }
  function dkey(m) { return 'n:' + slug(m.trader || m.name || 'Desk'); }
  function desks() {
    var map = {}, order = [];
    function add(name, logo) { var k = dkey({ name: name }); if (!map[k]) { map[k] = { key: k, name: name, logo: logo, n: 0 }; order.push(k); } return map[k]; }
    msgs.forEach(function (m) { var d = add(m.trader || 'Channel', m.logo); if (m.signal) d.n++; });
    deskList.forEach(function (d) { add(d.name, d.logo); });
    return order.map(function (k) { return map[k]; });
  }
  function bar(p) {
    var open = Number(p.open_price), cur = Number(p.current_price), sl = Number(p.sl), tp = Number(p.tp);
    if (!(open && cur && sl && tp)) return '';
    var lo = Math.min(sl, tp), hi = Math.max(sl, tp), pos = Math.max(2, Math.min(98, (cur - lo) / (hi - lo) * 100));
    var a = dirOf(p) === 'sell' ? [tp, sl] : [sl, tp];
    return '<div><div class="bar"><i style="left:' + pos + '%"></i></div><div class="bl"><span>Stop ' + esc(a[0]) + '</span><span>Now ' + esc(cur) + '</span><span>Target ' + esc(a[1]) + '</span></div></div>';
  }

  // group the signal-linked messages by signal, newest signal activity first
  function groups() {
    var map = {}, order = [];
    msgs.forEach(function (m) {
      if (!m.signal || dkey(m) !== cur() || (subPick && (m.sub || 'Signals') !== subPick)) return;
      var id = m.signal.id;
      if (!map[id]) { map[id] = { sig: m.signal, list: [], sub: m.sub || 'Signals' }; order.push(id); }
      map[id].list.push(m);
    });
    var byId = {};
    sigs.forEach(function (x) {
      byId[x.id] = x;
      if (dkey(x) !== cur() || (subPick && (x.sub || 'Signals') !== subPick)) return;
      if (!map[x.id]) { map[x.id] = { sig: { id: x.id, pair: x.pair, symbol: x.symbol, direction: x.direction, status: x.status }, list: [], sub: x.sub || 'Signals' }; order.push(x.id); }
    });
    var out = order.map(function (id) { var g = map[id]; g.info = byId[id] || null; g.list.sort(function (a, b) { return Date.parse(b.at) - Date.parse(a.at); }); g.last = g.list.length ? Date.parse(g.list[0].at) : (g.info ? Date.parse(g.info.at) : 0); g.hold = mineFor(g.sig); return g; });
    out.sort(function (a, b) { return (b.hold.length ? 1 : 0) - (a.hold.length ? 1 : 0) || b.last - a.last; });
    // each topic shows its active trades (or the one you are in); if none is active, only the newest. "Show earlier trades" reveals the rest.
    var live = function (g) { return g.hold.length > 0 || !/^(closed|stopped|expired|cancel|tp\d?_hit)/i.test(String((g.info && g.info.status) || g.sig.status || '')); };
    var seen = {}; var res;
    res = out.filter(function (g) {
      var k = g.sub;
      if (showAll) return true;
      if (live(g)) { seen[k] = 1; return true; }
      return false;
    }).concat(showAll ? [] : out.filter(function (g) { return !live(g); }).filter(function (g) { if (seen[g.sub]) return false; seen[g.sub] = 1; return true; }));
    hiddenN = out.length - res.length; subTot = {}; out.forEach(function (g) { subTot[g.sub] = (subTot[g.sub] || 0) + 1; });
    return res;
  }
  function suggested(g) {
    var s = {};
    g.list.slice(0, 3).forEach(function (m) { (m.kinds || []).forEach(function (k) { s[k] = m; }); });
    return s;
  }
  function subsOf() {
    var k = cur(), set = {};
    msgs.forEach(function (m) { if (dkey(m) === k && m.signal) set[m.sub || 'Signals'] = 1; });
    deskList.forEach(function (d) { if (dkey({ name: d.name }) === k) set[d.sub || 'Signals'] = 1; });
    return Object.keys(set).sort(function (a, b) { return a.localeCompare(b, undefined, { numeric: true }); });
  }
  function cur() { var d = desks(); if (!d.length) return ''; return d.filter(function (x) { return x.key === pick; }).length ? pick : d[0].key; }
  function eventHTML(m) {
    var ks = m.kinds || [], cls = '', chips = '';
    if (ks.indexOf('sl_hit') >= 0) { cls = 'k-sl'; chips += '<span class="chip r">Stop hit</span>'; }
    if (ks.indexOf('be_hit') >= 0) { cls = 'k-sl'; chips += '<span class="chip r">Break even hit</span>'; }
    if (ks.indexOf('tp_hit') >= 0) { cls = cls || 'k-tp'; chips += '<span class="chip g">' + (m.tps && m.tps.length ? 'TP' + m.tps.join(' & ') + ' hit' : 'Target hit') + (m.pips ? ' · ' + (m.pips > 0 ? '+' : '') + m.pips + ' pips' : '') + '</span>'; }
    if (ks.indexOf('partials') >= 0) { cls = cls || 'k-act'; chips += '<span class="chip v">Take partials</span>'; }
    if (ks.indexOf('move_be') >= 0) { cls = cls || 'k-act'; chips += '<span class="chip v">Break even</span>'; }
    if (ks.indexOf('move_sl') >= 0) { cls = cls || 'k-act'; chips += '<span class="chip v">Stop to ' + esc(m.price) + '</span>'; }
    if (ks.indexOf('close_if') >= 0) { cls = cls || 'k-act'; chips += '<span class="chip v">Close if price passes ' + esc(m.price) + '</span>'; }
    if (ks.indexOf('add_entry') >= 0) { cls = cls || 'k-act'; chips += '<span class="chip v">More entries</span>'; }
    if (ks.indexOf('close_all') >= 0) { cls = cls || 'k-act'; chips += '<span class="chip v">Close</span>'; }
    if (m.conditional) chips += '<span class="chip">if you hold</span>';
    return '<div class="ev ' + cls + '"><span class="dot"></span><div><div class="w"><span>' + esc(when(m.at)) + '</span>' + chips + '</div><div class="t">' + esc(m.text) + '</div></div></div>';
  }
  function btn(g, kind, label, sub, danger) {
    var key = g.sig.id + ':' + kind, isArm = armed === key, s = suggested(g), sug = !!s[kind];
    var holding = g.hold.length > 0, txt = isArm ? 'Tap again to confirm' : label;
    return '<button type="button" data-a="' + kind + '" data-s="' + esc(g.sig.id) + '"' + (holding ? '' : ' disabled') + ' class="' + (isArm ? 'arm ' : '') + (sug && !isArm ? 'sug ' : '') + (danger ? 'danger' : '') + '">' + esc(txt) + (sub && !isArm ? '<small>' + esc(sub) + '</small>' : isArm ? '<small>' + esc(g.sig.symbol) + ' ' + esc(g.sig.direction.toUpperCase()) + '</small>' : '') + '</button>';
  }
  function card(g, hero) {
    var s = g.sig, h = g.hold, pl = h.reduce(function (a, p) { return a + (Number(p.profit) || 0); }, 0), lots = h.reduce(function (a, p) { return a + (Number(p.volume) || 0); }, 0);
    var sg = suggested(g), stopMsg = sg.move_sl, st = busy[s.id];
    var you = h.length
      ? '<div class="you"><span>You\'re in · <b>' + lots.toFixed(2) + ' lots</b></span><span class="pl ' + (pl >= 0 ? 'up' : 'dn') + '">' + money(pl) + '</span></div>'
      : '<div class="you"><span>' + (posOk ? 'You\'re not in this trade' : 'Checking your trades…') + '</span></div>';
    var shown = expanded[s.id] ? g.list : g.list.slice(0, 3);
    var more = g.list.length > 3 ? '<button type="button" class="more" data-more="' + esc(s.id) + '">' + (expanded[s.id] ? 'Show less' : 'Show ' + (g.list.length - 3) + ' earlier') + '</button>' : '';
    var heroTop = hero && h.length ? '<div class="big"><div><div class="l">Your profit · live</div><div class="n pl ' + (pl >= 0 ? 'up' : 'dn') + '">' + money(pl) + '</div></div><span class="live2">LIVE</span></div>' + bar(h[0]) : '';
    if (heroTop) you = '';
    var inf = g.info, lim = inf && inf.limit, lp = '', note = '';
    if (inf) {
      var px = inf.direction === 'sell' ? Math.min(Number(inf.entry_min), Number(inf.entry_max)) : Math.max(Number(inf.entry_min), Number(inf.entry_max));
      lp = '<div class="lv"><span><i>' + (lim ? 'Limit' : 'Entry') + '</i>' + esc(lim && isFinite(px) ? px : (inf.entry_min === inf.entry_max ? inf.entry_min : inf.entry_min + ' – ' + inf.entry_max)) + '</span><span><i>Stop</i>' + esc(inf.sl) + '</span>' + (inf.tps || []).map(function (t, i) { return '<span><i>TP' + (i + 1) + '</i>' + esc(t) + '</span>'; }).join('') + '</div>';
      if (lim && !h.length) {
        var closedSt = /^(closed|stopped|expired|cancel)/i.test(String(inf.status || ''));
        note = '<div class="you ln"><span>' + (closedSt ? 'This limit order is finished' : inf.set ? 'Your limit order is set · waiting for price to reach ' + esc(px) : inf.entry_hit ? 'Price reached the limit · you were not in it' : 'Limit order · waiting for price to reach ' + esc(px) + (posOk ? ' · you have not set it' : '')) + '</span></div>';
      }
    }
    if (note) you = note;
    var tag = lim ? '<span class="dir lim">LIMIT</span>' : '';
    return '<div class="tc' + (h.length ? ' mine' : '') + (hero ? ' hero' : '') + '"><div class="top"><div class="sym"><b>' + esc(s.symbol) + '</b><span class="dir ' + esc(s.direction) + '">' + esc(String(s.direction).toUpperCase()) + '</span>' + tag + '</div><span class="st">' + esc(String(s.status || '').replace(/_/g, ' ')) + '</span></div>' + lp + heroTop + you +
      (lim && !h.length ? '' : '<div class="acts">' + btn(g, 'move_be', 'Break even', sg.move_be ? 'Trader asked' : '') + btn(g, 'partials', 'Take partials', sg.partials ? 'Trader asked · half' : 'Closes half') +
      (stopMsg && stopMsg.price ? btn(g, 'move_sl', 'Move stop', 'To ' + stopMsg.price) : '') + btn(g, 'close_all', 'Close trade', sg.close_all ? 'Trader asked' : '', true) + '</div>') +
      (st ? '<div class="res' + (st.bad ? ' bad' : '') + '">' + esc(st.msg) + '</div>' : '') +
      '<div class="tl">' + shown.map(eventHTML).join('') + '</div>' + more + '</div>';
  }

  function panel() {
    var ds = desks(), key = cur(), dcur = ds.filter(function (d) { return d.key === key; })[0] || {}, name = key, hs = groups(), loose = msgs.filter(function (m) { var sb = m.sub || 'Signals'; return !m.signal && dkey(m) === name && (!subPick || sb === subPick) && subsOf().indexOf(sb) >= 0; }).slice(0, 6);
    var al = alerts === null ? '' :
      '<div class="al"><span><b>Alert me on trader updates</b>A push each time a trader says partials, break even, move stop or close on a trade you are in.</span><button type="button" class="sw" role="switch" aria-label="Alert me on trader updates" aria-checked="' + (alerts ? 'true' : 'false') + '" data-al></button></div>';
    var tabs = ds.length > 1 ? '<div class="tabs">' + ds.map(function (d) { return '<button type="button" class="tb' + (d.key === key ? ' on' : '') + '" data-d="' + esc(d.key) + '">' + badge(d.name, true, d.logo) + esc(d.name) + (d.n ? '<em>' + d.n + '</em>' : '') + '</button>'; }).join('') + '</div>' : '';
    var head = key ? '<div class="dh">' + badge(dcur.name, false, dcur.logo) + '<div><b>' + esc(dcur.name) + '</b><span>' + (hs.length ? (hs.length + hiddenN) + ' trade' + ((hs.length + hiddenN) > 1 ? 's' : '') + ' today' : 'Waiting for the trader') + '</span></div></div>' : '';
    var subs = subsOf(), dd = subs.length > 1 ? '<div class="sub"><select data-sub aria-label="Channel topic"><option value="">All topics</option>' + subs.map(function (x) { return '<option value="' + esc(x) + '"' + (x === subPick ? ' selected' : '') + '>' + esc(x) + '</option>'; }).join('') + '</select></div>' : '';
    var bodyHtml = '';
    if (hs.length) {
      if (!subPick && subs.length > 1) {
        subs.forEach(function (sb) { var part = hs.filter(function (g) { return g.sub === sb; }); if (part.length) bodyHtml += '<h4>' + esc(sb) + (subTot[sb] > 1 ? ' · ' + subTot[sb] + ' today' : '') + '</h4><div class="grid h">' + part.map(function (g) { return card(g, g === hs[0]); }).join('') + '</div>'; });
      } else bodyHtml = '<div class="grid h">' + hs.map(function (g, i) { return card(g, i === 0); }).join('') + '</div>';
    }
    var body = hs.length ? bodyHtml :
      '<div class="calm">' + (key ? badge(dcur.name, false, dcur.logo) : '') + '<b>' + (loaded ? (key ? 'Waiting for ' + esc(dcur.name) : 'No trade updates yet') : 'Loading the desk…') + '</b>' + (loaded ? 'When the trader posts an update on a trade (partials, break even, a new stop, close) it shows up here with one-tap buttons.' : errorText) + '</div>';
    var chat = loose.length ? '<div class="cm"><div class="cmh">Latest from the channel</div>' + loose.slice(0, 3).map(function (m) { return '<div class="chat"><time>' + esc(when(m.at)) + '</time>' + esc(m.text) + '</div>'; }).join('') + '</div>' : '';
    var allBtn = (hiddenN > 0 || showAll) && key ? '<button type="button" class="more" data-all="1" style="margin:6px 0 0">' + (showAll ? 'Hide earlier trades' : 'Show ' + hiddenN + ' earlier trade' + (hiddenN > 1 ? 's' : '')) + '</button>' : '';
    return al + tabs + head + dd + chat + body + allBtn;
  }

  // ── mounting ────────────────────────────────────────────────────────────
  function rowEl() {
    var b = Array.prototype.filter.call(document.querySelectorAll('button'), function (e) { return e.textContent.trim() === 'Active Trades' && !e.closest('[data-s2-nav]'); })[0];
    if (!b) return null;
    var row = b.parentElement;
    var sig = Array.prototype.filter.call(row.children, function (e) { return e.textContent.trim() === 'Signals'; })[0];
    return sig ? row : null;
  }
  function pill(row) {
    var seg = document.getElementById('dk-seg');
    if (!seg) {
      seg = document.createElement('div'); seg.id = 'dk-seg';
      seg.innerHTML = '<span class="th"></span><button type="button" data-sg="s">Signals</button><button type="button" data-sg="d">Desk</button>';
      row.parentNode.insertBefore(seg, row);
      seg.addEventListener('click', function (e) {
        var b = e.target.closest('button'); if (!b) return;
        if (b.getAttribute('data-sg') === 'd') toggle(true);
        else { if (on) toggle(false); var ns = Array.prototype.filter.call(row.children, function (x) { return x.textContent.trim() === 'Signals' && x.tagName === 'BUTTON'; })[0]; if (ns) ns.click(); }
      });
      row.addEventListener('click', function (e) { if (on && !e.target.closest('#dk-seg')) toggle(false); }, true);
    } else if (seg.nextElementSibling !== row) row.parentNode.insertBefore(seg, row);
    Array.prototype.forEach.call(row.children, function (x) { if (x.tagName === 'BUTTON' && x.textContent.trim() === 'Signals') x.setAttribute('data-dk-nsig', ''); });
    seg.classList.toggle('on', on);
    var n = on ? 0 : unread(), btns = seg.querySelectorAll('button');
    btns[0].className = on ? '' : 'a'; btns[1].className = on ? 'a' : '';
    btns[1].innerHTML = 'Desk' + (n ? '<i>' + n + '</i>' : '');
    row.classList.add('dk-row'); row.classList.toggle('dk-on', on);
    return seg;
  }
  function apply() {
    css();
    var row = rowEl(), tab = document.getElementById('dk-tab');
    if (!row || !signedIn || hidden) { if (tab) tab.remove(); var p0 = document.getElementById('dk-seg'); if (p0 && (!row || hidden)) p0.remove(); return; }
    pill(row);
    if (!on) {
      if (tab) tab.remove();
      Array.prototype.forEach.call(document.querySelectorAll('[data-dk-hide]'), function (e) { e.removeAttribute('data-dk-hide'); if (justOff) { e.setAttribute('data-dk-left', ''); setTimeout(function () { e.removeAttribute('data-dk-left'); }, 320); } });
      justOff = false;
      return;
    }
    // hide everything that follows the pill row, show the desk in its place
    var sib = row.nextElementSibling;
    while (sib) { if (sib.id !== 'dk-tab') sib.setAttribute('data-dk-hide', ''); sib = sib.nextElementSibling; }
    if (!tab) { tab = document.createElement('div'); tab.id = 'dk-tab'; row.parentNode.insertBefore(tab, row.nextSibling); tab.addEventListener('click', onClick); tab.addEventListener('change', function (e) { if (e.target && e.target.hasAttribute('data-sub')) { subPick = e.target.value; render(); } }); }
    else if (tab.previousElementSibling !== row) row.parentNode.insertBefore(tab, row.nextSibling);
    var scroller = window.scrollY, html = panel();
    if (tab.__html !== html) { tab.innerHTML = html; tab.__html = html; if (window.scrollY !== scroller) window.scrollTo(0, scroller); }
  }
  var raf = 0;
  function schedule() { if (raf) return; raf = requestAnimationFrame(function () { raf = 0; try { apply(); } catch (e) { window.__dkErr = String(e && e.stack || e); } }); }

  function toggle(v) {
    if (on && !v) justOff = true;
    on = v; armed = ''; subPick = '';
    if (on) { try { localStorage.setItem(SEEN, String(Date.now())); } catch (e) {} loadFeed(); loadPos(); loadAlerts(); }
    schedule();
  }

  function onClick(e) {
    var el = e.target.closest('button'); if (!el) return;
    if (el.hasAttribute('data-d')) { pick = el.getAttribute('data-d'); try { localStorage.setItem('sys:desktab:pick', pick); } catch (x) {} render(); return; }
    if (el.hasAttribute('data-al')) { setAlerts(!alerts); return; }
    if (el.hasAttribute('data-all')) { showAll = !showAll; render(); return; }
    if (el.hasAttribute('data-more')) { var id = el.getAttribute('data-more'); expanded[id] = !expanded[id]; render(); return; }
    var a = el.getAttribute('data-a'), sid = el.getAttribute('data-s');
    if (a && sid) act(sid, a);
  }
  function render() { var t = document.getElementById('dk-tab'); if (t) t.__html = ''; schedule(); }
  function say(id, msg, bad) { busy[id] = { msg: msg, bad: !!bad }; render(); }

  function act(sid, kind) {
    var g = groups().filter(function (x) { return x.sig.id === sid; })[0]; if (!g || !g.hold.length) return;
    var key = sid + ':' + kind;
    if (armed !== key) { armed = key; delete busy[sid]; render(); setTimeout(function () { if (armed === key) { armed = ''; render(); } }, 6000); return; }
    armed = ''; say(sid, 'Working…');
    var price = suggested(g).move_sl && suggested(g).move_sl.price;
    call('getFxRelayerPositions', {}).then(function (r) {
      if (r.__status === 402) { say(sid, 'Subscribe to use the desk.', true); return; }
      if (!r.positions) { say(sid, r.error || 'Could not read your open trades.', true); return; }
      poss = r.positions; posOk = true;
      var hit = mineFor(g.sig);
      if (!hit.length) { say(sid, 'No open ' + g.sig.symbol + ' ' + g.sig.direction.toUpperCase() + ' trade on your account.', true); return; }
      var done = 0, fails = [], i = 0;
      (function next() {
        if (i >= hit.length) { say(sid, fails.length ? (done ? 'Done on ' + done + ', but: ' : '') + fails[0] : 'Done on ' + done + ' trade' + (done > 1 ? 's' : '') + '.', !!fails.length && !done); loadPos(); return; }
        var p = hit[i++], body, fn;
        if (kind === 'move_be') { fn = 'setBreakeven'; body = { ticket: p.ticket }; }
        else if (kind === 'close_all') { fn = 'closeFxRelayerPosition'; body = { ticket: p.ticket }; }
        else if (kind === 'move_sl') { fn = 'setPositionStop'; body = { ticket: p.ticket, sl: price }; }
        else { var half = Math.floor(Number(p.volume) / 2 * 100 + 1e-9) / 100; if (!(half >= 0.01)) { fails.push('A trade is too small for partials.'); return next(); } fn = 'closeFxRelayerPosition'; body = { ticket: p.ticket, close_volume: half }; }
        call(fn, body).then(function (x) { if (x.error || (x.__status && x.__status >= 400)) fails.push(x.error || 'That did not go through.'); else done++; next(); }).catch(function () { fails.push('Connection problem.'); next(); });
      })();
    }).catch(function () { say(sid, 'Connection problem.', true); });
  }

  function loadFeed() {
    if (!signedIn || hidden || !tok()) return;
    call('deskFeed', {}).then(function (r) {
      if (r.__status === 402 || r.__status === 401) { hidden = true; schedule(); return; }
      if (Array.isArray(r.messages)) { msgs = r.messages; deskList = r.desks || []; sigs = r.signals || []; loaded = true; schedule(); }
      else if (!loaded) { errorText = 'Could not load the desk. Pull to refresh.'; schedule(); }
    }).catch(function () { if (!loaded) { errorText = 'Connection problem.'; schedule(); } });
  }
  function loadPos() {
    if (!signedIn || hidden || !tok()) return;
    call('getFxRelayerPositions', {}).then(function (r) { if (r.positions) { poss = r.positions; posOk = true; schedule(); } }).catch(function () {});
  }
  function loadAlerts() {
    call('pushNotify', { action: 'prefs' }).then(function (r) { if (r && r.prefs) { alerts = r.prefs.desk_updates !== false; schedule(); } }).catch(function () {});
  }
  function setAlerts(v) {
    alerts = v; render();
    call('pushNotify', { action: 'setPrefs', prefs: { desk_updates: v } }).then(function (r) { if (r && r.prefs) { alerts = r.prefs.desk_updates !== false; render(); } }).catch(function () {});
  }

  function start(u) {
    if (!u || !u.id || signedIn) return; signedIn = true;
    setTimeout(loadFeed, 2000);
    feedTimer = setInterval(function () { if (!document.hidden) loadFeed(); }, 30000);
    posTimer = setInterval(function () { if (on && !document.hidden) loadPos(); }, 8000);
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    schedule();
    try { if (/[?&]desk=1/.test(location.search)) { var t0 = setInterval(function () { if (rowEl()) { clearInterval(t0); toggle(true); } }, 400); setTimeout(function () { clearInterval(t0); }, 10000); } } catch (e) {}
  }
  var f = window.fetch; if (!f) return;
  window.fetch = function (input) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var p = f.apply(this, arguments);
    if (/\/entities\/User\/me(\?|$)/.test(url)) p.then(function (r) { r.clone().json().then(start).catch(function () {}); }, function () {});
    return p;
  };
  try {
    var xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, url) {
      var self = this, u = String(url || '');
      if (/\/entities\/User\/me(\?|$)/.test(u)) this.addEventListener('load', function () { try { start(JSON.parse(self.responseText)); } catch (e) {} });
      return xo.apply(this, arguments);
    };
  } catch (e) {}
})();
