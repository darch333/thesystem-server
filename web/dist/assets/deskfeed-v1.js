/* Interactive desk. A small "Updates" button (bottom left) opens every message from the trading channels with
   one-tap buttons where a message asks for an action: Break even, Take partials, Close trade, Move stop.
   Every action reuses the app's own trade functions on the member's OWN open trades and needs a second tap to
   confirm. Remove the script tag in index.html to remove it. */
(function () {
  var APP = '6a74f2003f7b0b8c2e11b5c5', SEEN = 'sys:desk:seen', msgs = [], open = false, signedIn = false, hidden = false, busy = {}, timer = null;
  function tok() { try { return localStorage.getItem('base44_access_token') || localStorage.getItem('token') || ''; } catch (e) { return ''; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function call(fn, body) {
    return fetch('/api/apps/' + APP + '/functions/' + fn, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok() }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j.__status = r.status; return j; }); });
  }
  function seen() { try { return Number(localStorage.getItem(SEEN) || 0); } catch (e) { return 0; } }
  function unread() { var s = seen(); return msgs.filter(function (m) { return Date.parse(m.at) > s; }).length; }
  function css() {
    if (document.getElementById('sys-desk-css')) return;
    var s = document.createElement('style'); s.id = 'sys-desk-css';
    s.textContent = '#sys-dk{position:fixed;z-index:2147482000;left:12px;bottom:calc(100px + env(safe-area-inset-bottom));min-height:44px;padding:0 16px;border-radius:999px;border:1px solid #2a2a30;background:#141416;color:#f4f4f5;font:600 14px system-ui;cursor:pointer;box-shadow:0 8px 28px rgba(0,0,0,.4)}' +
      '#sys-dk i{font-style:normal;background:#fff;color:#0b0b0d;border-radius:999px;padding:1px 8px;margin-left:8px;font-size:12px}' +
      '#sys-dks{position:fixed;z-index:2147483100;left:0;right:0;bottom:0;top:12vh;background:#0f0f11;color:#f4f4f5;border:1px solid #2a2a30;border-radius:24px 24px 0 0;display:flex;flex-direction:column;font:14px/1.4 system-ui,-apple-system,sans-serif}' +
      '@media(min-width:768px){#sys-dks{left:auto;right:24px;top:auto;bottom:24px;width:420px;height:70vh;border-radius:24px}}' +
      '#sys-dks .h{display:flex;align-items:center;justify-content:space-between;padding:16px 18px 10px}#sys-dks .h b{font-size:16px}' +
      '#sys-dks .x{min-width:44px;min-height:44px;border:0;background:transparent;color:#b4b4bb;font-size:22px;cursor:pointer}' +
      '#sys-dks .l{overflow:auto;padding:0 12px calc(16px + env(safe-area-inset-bottom));-webkit-overflow-scrolling:touch}' +
      '#sys-dks .c{background:#141416;border:1px solid #2a2a30;border-radius:18px;padding:12px 14px;margin:0 0 10px}' +
      '#sys-dks .m{display:flex;gap:6px;flex-wrap:wrap;align-items:center;color:#8b8b94;font-size:12px;margin-bottom:6px}' +
      '#sys-dks .chip{border:1px solid #2a2a30;border-radius:999px;padding:1px 8px;color:#d4d4d8}' +
      '#sys-dks .t{white-space:pre-wrap;word-break:break-word}' +
      '#sys-dks .b{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}' +
      '#sys-dks .b button{min-height:44px;padding:0 16px;border-radius:999px;border:1px solid #2a2a30;background:transparent;color:#f4f4f5;font:600 14px system-ui;cursor:pointer}' +
      '#sys-dks .b button.go{background:#fff;color:#0b0b0d;border-color:#fff}#sys-dks .b button:disabled{opacity:.5}' +
      '#sys-dks .r{margin-top:8px;font-size:13px;color:#b4b4bb}#sys-dks .r.bad{color:#f0a0a0}#sys-dks .e{padding:28px 12px;text-align:center;color:#8b8b94}';
    document.head.appendChild(s);
  }
  function when(iso) { var d = new Date(iso); if (isNaN(d)) return ''; var t = d.toTimeString().slice(0, 5); return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + t; }
  var LABEL = { move_be: 'Break even', partials: 'Take partials (half)', close_all: 'Close trade', move_sl: 'Move stop' };
  function buttons(m) {
    var out = [];
    ['move_be', 'partials', 'move_sl', 'close_all'].forEach(function (k) {
      if (m.kinds.indexOf(k) < 0 || !m.signal) return;
      if (k === 'move_sl' && !m.price) return;
      out.push({ kind: k, label: k === 'move_sl' ? 'Move stop to ' + m.price : LABEL[k] });
    });
    return out;
  }
  function render() {
    var b = document.getElementById('sys-dk');
    if (!signedIn || hidden || !msgs.length) { if (b) b.remove(); var q = document.getElementById('sys-dks'); if (q && !msgs.length) q.remove(); return; }
    css();
    if (!b) { b = document.createElement('button'); b.id = 'sys-dk'; b.type = 'button'; b.onclick = toggle; document.body.appendChild(b); }
    var n = unread(); b.innerHTML = 'Updates' + (n ? '<i>' + n + '</i>' : '');
    b.style.display = open ? 'none' : '';
    var s = document.getElementById('sys-dks');
    if (!open) { if (s) s.remove(); return; }
    if (!s) { s = document.createElement('div'); s.id = 'sys-dks'; s.setAttribute('role', 'dialog'); document.body.appendChild(s); }
    var keep = s.querySelector('.l'), top = keep ? keep.scrollTop : 0;
    s.innerHTML = '<div class="h"><b>Desk updates</b><button class="x" type="button" aria-label="Close">×</button></div><div class="l">' + msgs.map(card).join('') + '</div>';
    s.querySelector('.x').onclick = toggle; s.querySelector('.l').scrollTop = top;
    Array.prototype.forEach.call(s.querySelectorAll('button[data-a]'), function (el) { el.onclick = function () { act(el.getAttribute('data-m'), el.getAttribute('data-a'), el); }; });
  }
  function card(m) {
    var chips = '';
    if (m.signal) chips += '<span class="chip">' + esc(m.signal.symbol) + ' ' + esc(m.signal.direction) + (m.link === 'recent' ? ' · latest signal' : '') + '</span>';
    m.kinds.forEach(function (k) { if (k === 'tp_hit') chips += '<span class="chip">' + (m.tps.length ? 'TP' + m.tps.join(' & ') + ' hit' : 'Target hit') + '</span>'; if (k === 'sl_hit') chips += '<span class="chip">Stop hit</span>'; });
    if (m.conditional) chips += '<span class="chip">if you hold</span>';
    var bs = buttons(m).map(function (x) { return '<button type="button" class="go" data-m="' + esc(m.id) + '" data-a="' + x.kind + '">' + esc(x.label) + '</button>'; }).join('');
    var st = busy[m.id];
    return '<div class="c"><div class="m"><span>' + esc(when(m.at)) + '</span>' + chips + '</div><div class="t">' + esc(m.text) + '</div>' +
      (bs ? '<div class="b">' + bs + '</div>' : '') + (st ? '<div class="r' + (st.bad ? ' bad' : '') + '">' + esc(st.msg) + '</div>' : '') + '</div>';
  }
  function toggle() { open = !open; if (open) { try { localStorage.setItem(SEEN, String(Date.now())); } catch (e) {} load(); } render(); }
  function dirOf(p) { var t = String(p.type == null ? '' : p.type).toLowerCase(); if (/sell/.test(t) || t === '1') return 'sell'; if (/buy/.test(t) || t === '0') return 'buy'; return ''; }
  function mine(m, list) {
    var sym = String(m.signal.symbol || '').toUpperCase();
    return list.filter(function (p) { var ps = String(p.symbol || '').toUpperCase(); return (ps === sym || ps.indexOf(sym) === 0 || sym.indexOf(ps) === 0) && dirOf(p) === m.signal.direction; });
  }
  function say(id, msg, bad) { busy[id] = { msg: msg, bad: !!bad }; render(); }
  function act(id, kind, el) {
    var m = msgs.filter(function (x) { return x.id === id; })[0]; if (!m || !m.signal) return;
    var armKey = id + ':' + kind;
    if (act.armed !== armKey) { act.armed = armKey; el.textContent = 'Tap again to confirm · ' + m.signal.symbol + ' ' + m.signal.direction; setTimeout(function () { if (act.armed === armKey) { act.armed = ''; render(); } }, 6000); return; }
    act.armed = ''; say(id, 'Working…');
    call('getFxRelayerPositions', {}).then(function (r) {
      if (r.__status === 402) { say(id, 'Subscribe to use the desk.', true); return; }
      if (!r.positions) { say(id, r.error || 'Could not read your open trades.', true); return; }
      var hit = mine(m, r.positions);
      if (!hit.length) { say(id, 'No open ' + m.signal.symbol + ' ' + m.signal.direction + ' trade on your account.', true); return; }
      var done = 0, fails = [], i = 0;
      (function next() {
        if (i >= hit.length) { say(id, fails.length ? (done ? 'Done on ' + done + ', but: ' : '') + fails[0] : 'Done on ' + done + ' trade' + (done > 1 ? 's' : '') + '.', !!fails.length && !done); return; }
        var p = hit[i++], body, fn;
        if (kind === 'move_be') { fn = 'setBreakeven'; body = { ticket: p.ticket }; }
        else if (kind === 'close_all') { fn = 'closeFxRelayerPosition'; body = { ticket: p.ticket }; }
        else if (kind === 'move_sl') { fn = 'setPositionStop'; body = { ticket: p.ticket, sl: m.price }; }
        else { var half = Math.floor(Number(p.volume) / 2 * 100 + 1e-9) / 100; if (!(half >= 0.01)) { fails.push('A trade is too small for partials.'); return next(); } fn = 'closeFxRelayerPosition'; body = { ticket: p.ticket, close_volume: half }; }
        call(fn, body).then(function (x) { if (x.error || (x.__status && x.__status >= 400)) fails.push(x.error || 'That did not go through.'); else done++; next(); }).catch(function () { fails.push('Connection problem.'); next(); });
      })();
    }).catch(function () { say(id, 'Connection problem.', true); });
  }
  function load() {
    if (!signedIn || hidden || !tok()) return;
    call('deskFeed', {}).then(function (r) {
      if (r.__status === 402 || r.__status === 401) { hidden = true; render(); return; }
      if (Array.isArray(r.messages)) { msgs = r.messages; render(); }
    }).catch(function () {});
  }
  function start(u) {
    if (!u || !u.id || signedIn) return; signedIn = true; setTimeout(load, 2500);
    timer = setInterval(function () { if (!document.hidden) load(); }, 30000);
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
