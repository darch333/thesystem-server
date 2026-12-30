/* Asks signed-in members to turn on alerts. A browser only lets a page ask for permission after a tap,
   so this shows a card with a button; the button starts the app's own enablePush. Not shown on iPhone
   until the app is on the Home Screen, when alerts are blocked, when already on, or for 2 days after
   "Not now" (7 days after the third). Remove the script tag in index.html to remove it. */
(function () {
  var KEY = 'sys:notifyprompt', shown = false;
  function st() { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } }
  function save(o) { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) {} }
  function supported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
  function quiet() { var s = st(); var days = (s.n || 0) >= 3 ? 7 : 2; return s.t && Date.now() - s.t < days * 864e5; }
  function load() {
    var src = (document.querySelector('script[type=module][src*="/assets/index-"]') || {}).src;
    if (!src) return Promise.reject();
    return fetch(src).then(function (r) { return r.text(); }).then(function (t) {
      var m = t.match(/pushClient-[A-Za-z0-9_-]+\.js/); if (!m) throw 0;
      return import('/assets/' + m[0]);
    });
  }
  function css() {
    var s = document.createElement('style');
    s.textContent = '#sys-np{position:fixed;z-index:2147483000;left:12px;right:12px;bottom:calc(100px + env(safe-area-inset-bottom));max-width:380px;margin:0 auto;background:#141416;color:#f4f4f5;border:1px solid #2a2a30;border-radius:20px;padding:16px;box-shadow:0 12px 40px rgba(0,0,0,.45);font:14px/1.4 system-ui,-apple-system,sans-serif}' +
      '@media(min-width:768px){#sys-np{left:auto;right:24px;bottom:24px;margin:0;width:360px}}' +
      '#sys-np b{display:block;font-size:15px;margin-bottom:4px}#sys-np p{margin:0 0 12px;color:#b4b4bb}' +
      '#sys-np .r{display:flex;gap:8px}#sys-np button{flex:1;min-height:44px;border-radius:999px;border:1px solid #2a2a30;background:transparent;color:#f4f4f5;font:600 14px system-ui;cursor:pointer}' +
      '#sys-np button.go{background:#fff;color:#0b0b0d;border-color:#fff}#sys-np .e{margin:8px 0 0;color:#f0a0a0;font-size:13px}';
    document.head.appendChild(s);
  }
  function show(mod) {
    if (shown) return; shown = true; css();
    var d = document.createElement('div'); d.id = 'sys-np'; d.setAttribute('role', 'dialog');
    d.innerHTML = '<b>Turn on alerts</b><p>Get new signals, trade updates and connection problems on this device the moment they happen.</p>' +
      '<div class="r"><button type="button" class="no">Not now</button><button type="button" class="go">Turn on</button></div>';
    document.body.appendChild(d);
    d.querySelector('.no').onclick = function () { var s = st(); save({ t: Date.now(), n: (s.n || 0) + 1 }); d.remove(); };
    d.querySelector('.go').onclick = function () {
      var b = this; b.disabled = true; b.textContent = 'Turning on…';
      mod.enablePush().then(function (r) {
        if (r && r.ok) { d.innerHTML = '<b>Alerts are on</b><p style="margin:0">You will get them on this device.</p>'; setTimeout(function () { d.remove(); }, 2200); return; }
        b.disabled = false; b.textContent = 'Turn on';
        var e = d.querySelector('.e') || d.appendChild(document.createElement('p')); e.className = 'e'; e.textContent = (r && r.error) || 'Could not turn on alerts.';
      }).catch(function () { b.disabled = false; b.textContent = 'Turn on'; });
    };
  }
  function start() {
    if (shown || !supported() || quiet()) return;
    load().then(function (mod) {
      if (mod.deviceEnabledHere() || mod.pushSupport() !== 'ready') return;
      show(mod);
    }).catch(function () {});
  }
  function signedIn(u) { if (u && u.id) setTimeout(start, 6000); }
  var f = window.fetch; if (!f) return;
  window.fetch = function (input) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var p = f.apply(this, arguments);
    if (/\/entities\/User\/me(\?|$)/.test(url)) p.then(function (r) { r.clone().json().then(signedIn).catch(function () {}); }, function () {});
    return p;
  };
  try {
    var xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, url) {
      var self = this, u = String(url || '');
      if (/\/entities\/User\/me(\?|$)/.test(u)) this.addEventListener('load', function () { try { signedIn(JSON.parse(self.responseText)); } catch (e) {} });
      return xo.apply(this, arguments);
    };
  } catch (e) {}
})();
