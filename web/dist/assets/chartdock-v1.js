/* System 2 chart: the open-positions panel under the chart.
   Shows the member's own open trades with live profit, how far each is between its stop and its target, and one-tap
   Break even and Close (each needs a second tap to confirm). It only reuses the app's own trade functions on the member's
   own account. Only for System 2 and only while the Chart view is showing. Remove the script tag in index.html to remove it. */
(function () {
  'use strict';
  var APP = '6a74f2003f7b0b8c2e11b5c5', KEY = 'sys:chartdock';
  var rows = [], state = 'idle', dock = null, armed = '', armTimer = 0, notice = '', pollTimer = 0, busy = {};
  function tok() { try { return localStorage.getItem('base44_access_token') || localStorage.getItem('token') || ''; } catch (e) { return ''; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function call(fn, body) {
    return fetch('/api/apps/' + APP + '/functions/' + fn, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok() }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j.__status = r.status; return j; }); });
  }
  function isS2() { var d = document.documentElement; return d.getAttribute('data-design') === 'bank' && d.hasAttribute('data-s2'); }
  function collapsed() {
    try { var v = localStorage.getItem(KEY); if (v === '1') return true; if (v === '0') return false; } catch (e) { /* ignore */ }
    return window.innerWidth < 768;
  }
  function setCollapsed(c) { try { localStorage.setItem(KEY, c ? '1' : '0'); } catch (e) { /* ignore */ } }
  function region() { return document.querySelector('.studio-root > .min-w-0.flex-1 > .relative.min-h-0'); }
  function onChartView() {
    var l = document.querySelector('.cn-btn .cn-label');
    return !l || /^chart$/i.test((l.textContent || '').trim());
  }
  function chartSymbol() { var e = document.querySelector('.studio-root .st-symbol span'); return e ? (e.textContent || '').trim().toUpperCase() : ''; }

  function css() {
    if (document.getElementById('cd-css')) return;
    var s = document.createElement('style'); s.id = 'cd-css';
    s.textContent =
      '#cd-dock{flex:none;margin:0 8px 8px 0;background:#141416;border:1px solid rgba(255,255,255,.09);border-radius:22px;color:#f2f2f5;font-family:var(--bk-font,"Space Grotesk",system-ui,sans-serif);box-shadow:inset 0 1px 0 rgba(255,255,255,.04),0 14px 40px rgba(0,0,0,.45);overflow:hidden}' +
      '@media(max-width:767px){#cd-dock{margin:0 6px 6px 6px;border-radius:20px}}' +
      '#cd-dock .hd{display:flex;align-items:center;gap:6px;min-height:46px;padding:0 8px 0 0;width:100%;box-sizing:border-box}' +
      '#cd-dock .tg{flex:1;display:flex;align-items:center;gap:10px;min-height:46px;padding:0 0 0 16px;cursor:pointer;background:transparent;border:0;color:inherit;font:inherit;text-align:left;min-width:0}' +
      '#cd-dock .mg{min-height:32px;padding:0 14px;border-radius:999px;border:1px solid rgba(255,255,255,.12);background:#1c1c20;color:#f2f2f5;font:600 12px var(--bk-font,system-ui);cursor:pointer;white-space:nowrap}' +
      'body:has(#cd-dock) button[class*="bg-[#11141b]"][class*="rounded-full"]{display:none!important}' +
      '#cd-dock .hd b{font-size:14px;font-weight:700;letter-spacing:-.01em}' +
      '#cd-dock .n{min-width:20px;height:20px;padding:0 7px;box-sizing:border-box;border-radius:999px;background:#f2f2f5;color:#0b0b0d;font-size:11.5px;font-weight:700;display:inline-flex;align-items:center;justify-content:center}' +
      '#cd-dock .sp{flex:1}' +
      '#cd-dock .pl{font-family:var(--bk-mono,"JetBrains Mono",monospace);font-weight:700;font-size:15px;letter-spacing:-.02em}' +
      '#cd-dock .up{color:#3dd68c}#cd-dock .dn{color:#f2646a}#cd-dock .mu{color:#9a9aa4}' +
      '#cd-dock .cv{width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;color:#9a9aa4;transition:transform .2s}' +
      '#cd-dock.col .cv{transform:rotate(180deg)}' +
      '#cd-dock .bd{max-height:132px;overflow:auto;border-top:1px solid rgba(255,255,255,.07);-webkit-overflow-scrolling:touch}' +
      '#cd-dock.col .bd{display:none}' +
      '#cd-dock .r{display:grid;grid-template-columns:78px 52px 1fr 1fr 1.6fr 104px auto;align-items:center;gap:14px;padding:10px 16px;border-bottom:1px solid rgba(255,255,255,.05)}' +
      '#cd-dock .r:last-child{border-bottom:0}' +
      '#cd-dock .sy{font-weight:700;font-size:13.5px}' +
      '#cd-dock .sy small{display:block;font-weight:500;font-size:10.5px;color:#9a9aa4;margin-top:2px}' +
      '#cd-dock .sd{height:22px;border-radius:999px;font-size:10.5px;font-weight:700;letter-spacing:.06em;display:flex;align-items:center;justify-content:center}' +
      '#cd-dock .sd.b{background:rgba(61,214,140,.14);color:#3dd68c}#cd-dock .sd.s{background:rgba(242,100,106,.14);color:#f2646a}' +
      '#cd-dock .px{font-family:var(--bk-mono,"JetBrains Mono",monospace);font-size:12px;line-height:1.35}' +
      '#cd-dock .px span{display:block;color:#9a9aa4;font-family:inherit;font-size:10px}' +
      '#cd-dock .bar{position:relative;height:5px;border-radius:3px;background:#26262b;margin-top:14px}' +
      '#cd-dock .bar i{position:absolute;top:0;height:5px;border-radius:3px}' +
      '#cd-dock .bar u{position:absolute;top:-3px;width:2px;height:11px;background:#9a9aa4}' +
      '#cd-dock .bar em{position:absolute;top:-2px;width:9px;height:9px;margin-left:-4px;border-radius:50%;background:#f2f2f5;box-shadow:0 0 0 2px #141416}' +
      '#cd-dock .bl{display:flex;justify-content:space-between;font-family:var(--bk-mono,"JetBrains Mono",monospace);font-size:9.5px;margin-bottom:-8px}' +
      '#cd-dock .pn{text-align:right;font-family:var(--bk-mono,"JetBrains Mono",monospace)}#cd-dock .pn b{display:block;font-size:14px;font-weight:700}#cd-dock .pn span{font-size:10.5px}' +
      '#cd-dock .ac{display:flex;gap:6px;justify-content:flex-end}' +
      '#cd-dock .ac button{min-height:34px;padding:0 12px;border-radius:999px;border:1px solid rgba(255,255,255,.12);background:#1c1c20;color:#f2f2f5;font:600 12px var(--bk-font,system-ui);cursor:pointer;white-space:nowrap}' +
      '#cd-dock .ac button.arm{background:#f2f2f5;color:#0b0b0d;border-color:#f2f2f5}#cd-dock .ac button:disabled{opacity:.5}' +
      '#cd-dock .em{padding:14px 16px;color:#9a9aa4;font-size:13px}' +
      '#cd-dock .nt{padding:8px 16px;font-size:12px;color:#d6d6dc;background:rgba(139,92,246,.12)}' +
      '@media(max-width:1100px) and (min-width:768px){#cd-dock .r{grid-template-columns:72px 48px 1fr 1.7fr 100px auto;gap:12px}#cd-dock .r .cu{display:none}}' +
      '#cd-dock .bl{white-space:nowrap;gap:8px}' +
      '@media(max-width:767px){#cd-dock .r{grid-template-columns:1fr auto;gap:8px 10px;padding:12px 14px}#cd-dock .r .sd{display:none}#cd-dock .r .px.e{display:none}#cd-dock .r .mid{grid-column:1/3}#cd-dock .r .ac{grid-column:1/3;justify-content:stretch}#cd-dock .r .ac button{flex:1;min-height:40px}#cd-dock{position:relative;overflow:visible}#cd-dock .bd{position:absolute;left:0;right:0;bottom:calc(100% + 6px);max-height:52vh;background:#141416;border:1px solid rgba(255,255,255,.12);border-radius:20px;box-shadow:0 -12px 40px rgba(0,0,0,.6);z-index:9}}';
    document.head.appendChild(s);
  }

  function num(v) { var n = Number(v); return isFinite(n) ? n : null; }
  function pipSize(sym, price) {
    if (/JPY/.test(sym)) return 0.01;
    if (price != null && price > 1000) return 0.1;
    if (price != null && price > 50) return 0.01;
    return 0.0001;
  }
  function fmt(v, ref) {
    if (v == null) return '–';
    var d = ref != null && ref > 500 ? 2 : (ref != null && ref > 20 ? 3 : 5);
    return v.toFixed(d);
  }
  function money(v) { return (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2); }
  function view(p) {
    var sym = String(p.symbol || '').toUpperCase(), sell = /sell|^1$/i.test(String(p.type));
    var o = num(p.open_price), c = num(p.current_price), sl = num(p.sl), tp = num(p.tp), pr = num(p.profit) || 0;
    var pip = pipSize(sym, o), pips = (o != null && c != null) ? (sell ? o - c : c - o) / pip : null;
    return { p: p, sym: sym, sell: sell, o: o, c: c, sl: sl && sl > 0 ? sl : null, tp: tp && tp > 0 ? tp : null, profit: pr, pips: pips };
  }
  function bar(v) {
    if (v.sl == null || v.tp == null || v.c == null || v.o == null) return '<div class="px mu" style="margin-top:6px">' + (v.sl == null && v.tp == null ? 'No stop or target set' : (v.sl == null ? 'No stop set' : 'No target set')) + '</div>';
    var lo = Math.min(v.sl, v.tp), hi = Math.max(v.sl, v.tp), span = hi - lo || 1;
    var pos = function (x) { return Math.max(0, Math.min(100, (x - lo) / span * 100)); };
    // stop always on the left, target on the right
    var P = function (x) { var q = pos(x); return v.sell ? 100 - q : q; };
    var e = P(v.o), c = P(v.c), a = Math.min(e, c), w = Math.abs(c - e), good = v.profit >= 0;
    return '<div class="bl"><span class="dn">SL ' + fmt(v.sl, v.o) + '</span><span class="up">TP ' + fmt(v.tp, v.o) + '</span></div>' +
      '<div class="bar"><i style="left:' + a + '%;width:' + w + '%;background:' + (good ? '#3dd68c' : '#f2646a') + '"></i><u style="left:' + e + '%"></u><em style="left:' + c + '%"></em></div>';
  }
  function actions(v) {
    var t = String(v.p.ticket), be = armed === 'be:' + t, cl = armed === 'cl:' + t, b = busy[t];
    return '<div class="ac"><button data-a="be" data-t="' + esc(t) + '"' + (b ? ' disabled' : '') + (be ? ' class="arm"' : '') + '>' + (be ? 'Tap to confirm' : 'Break even') + '</button>' +
      '<button data-a="cl" data-t="' + esc(t) + '"' + (b ? ' disabled' : '') + (cl ? ' class="arm"' : '') + '>' + (cl ? 'Tap to confirm' : 'Close') + '</button></div>';
  }
  function render() {
    if (!dock) return;
    var col = collapsed(), here = chartSymbol();
    dock.className = col ? 'col' : '';
    var vs = rows.map(view);
    vs.sort(function (a, b) { return (b.sym === here) - (a.sym === here); });
    var net = vs.reduce(function (s, v) { return s + v.profit; }, 0);
    var html = '<div class="hd"><button class="tg" type="button" aria-expanded="' + (!col) + '"><b>Open positions</b>' + (vs.length ? '<span class="n">' + vs.length + '</span>' : '') +
      '<span class="sp"></span>' + (vs.length ? '<span class="pl ' + (net >= 0 ? 'up' : 'dn') + '">' + money(net) + '</span>' : '<span class="mu" style="font-size:12px">None open</span>') +
      '<span class="cv"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg></span></button><button class="mg" type="button">Manage</button></div>';
    html += '<div class="bd">';
    if (notice) html += '<div class="nt">' + esc(notice) + '</div>';
    if (!vs.length) html += '<div class="em">' + (state === 'error' ? 'Could not read your open trades right now.' : 'No open trades. Trades you copy show up here live.') + '</div>';
    vs.forEach(function (v) {
      var tone = v.profit >= 0 ? 'up' : 'dn';
      html += '<div class="r"><div class="sy">' + esc(v.sym) + '<small>' + esc(String(v.p.volume || '')) + ' lots</small></div>' +
        '<div class="sd ' + (v.sell ? 's' : 'b') + '">' + (v.sell ? 'SELL' : 'BUY') + '</div>' +
        '<div class="px e">' + fmt(v.o, v.o) + '<span>Entry</span></div>' +
        '<div class="px e cu">' + fmt(v.c, v.o) + '<span>Current</span></div>' +
        '<div class="mid">' + bar(v) + '</div>' +
        '<div class="pn"><b class="' + tone + '">' + money(v.profit) + '</b>' + (v.pips != null ? '<span class="' + tone + '">' + (v.pips >= 0 ? '+' : '−') + Math.abs(v.pips).toFixed(1) + ' pips</span>' : '') + '</div>' +
        actions(v) + '</div>';
    });
    html += '</div>';
    dock.innerHTML = html;
  }

  function onClick(e) {
    var mg = e.target.closest && e.target.closest('.mg');
    if (mg) { var ob = document.querySelector('button[class*="bg-[#11141b]"][class*="rounded-full"]'); if (ob) ob.click(); return; }
    var hd = e.target.closest && e.target.closest('.tg');
    if (hd) { setCollapsed(!collapsed()); render(); return; }
    var b = e.target.closest && e.target.closest('button[data-a]');
    if (!b) return;
    var a = b.getAttribute('data-a'), t = b.getAttribute('data-t'), key = a + ':' + t;
    if (armed !== key) {
      armed = key; notice = ''; render();
      clearTimeout(armTimer); armTimer = setTimeout(function () { armed = ''; render(); }, 6000);
      return;
    }
    armed = ''; busy[t] = true; notice = (a === 'be' ? 'Moving stop to break even…' : 'Closing…'); render();
    call(a === 'be' ? 'setBreakeven' : 'closeFxRelayerPosition', { ticket: isNaN(Number(t)) ? t : Number(t) }).then(function (x) {
      delete busy[t];
      notice = (x.error || (x.__status && x.__status >= 400)) ? (x.error || 'That did not go through.') : (a === 'be' ? 'Stop moved to break even.' : 'Trade closed.');
      render(); load();
      setTimeout(function () { notice = ''; render(); }, 5000);
    }).catch(function () { delete busy[t]; notice = 'Connection problem.'; render(); });
  }

  function load() {
    if (!tok() || document.hidden) return;
    call('getFxRelayerPositions', {}).then(function (r) {
      if (r.__status === 402 || r.__status === 401) { rows = []; state = 'idle'; if (dock) dock.style.display = 'none'; return; }
      if (dock) dock.style.display = '';
      if (r.positions) { rows = r.positions; state = 'ok'; } else { state = 'error'; }
      render();
    }).catch(function () { state = 'error'; render(); });
  }

  function tick() {
    try {
      var reg = isS2() && onChartView() ? region() : null;
      if (!reg) { if (dock && dock.parentNode) dock.parentNode.removeChild(dock); return; }
      css();
      if (!dock) { dock = document.createElement('div'); dock.id = 'cd-dock'; dock.addEventListener('click', onClick); render(); }
      if (dock.parentNode !== reg.parentNode || dock.previousSibling !== reg) { reg.parentNode.insertBefore(dock, reg.nextSibling); window.dispatchEvent(new Event('resize')); load(); }
    } catch (e) { /* never break the app */ }
  }
  var q = false;
  function soon() { if (q) return; q = true; (window.requestAnimationFrame || setTimeout)(function () { q = false; tick(); }); }
  function start() {
    new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('resize', soon);
    pollTimer = setInterval(function () { if (dock && dock.parentNode) { load(); render(); } }, 6000);
    tick();
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
