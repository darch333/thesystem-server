/* System 2 chart: the tab row (Chart, Scanners, Cross-market, Engine read, News, Signals) becomes one small "View" dropdown.
   The real tab buttons stay in the page (hidden by chartpro-v1.css once this has set up); picking an item presses the real tab.
   Only runs for System 2. Remove the script tag in index.html to put the tab row back. */
(function () {
  'use strict';
  var menu = null, openBtn = null;
  var CHEV = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  var ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19V9M10 19V5M16 19v-7M22 19H2"/></svg>';
  var CHECK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>';

  var NAMES = { EUR: 'Euro', USD: 'US Dollar', GBP: 'Pound', JPY: 'Yen', AUD: 'Australian Dollar', NZD: 'New Zealand Dollar', CAD: 'Canadian Dollar', CHF: 'Swiss Franc', XAU: 'Gold', XAG: 'Silver' };
  function nameFor(sym) {
    sym = String(sym || '').toUpperCase().replace(/[^A-Z]/g, '');
    if (/^(XAU|XAG)USD/.test(sym)) return NAMES[sym.slice(0, 3)] + ' / US Dollar';
    if (sym.length === 6 && NAMES[sym.slice(0, 3)] && NAMES[sym.slice(3)]) return NAMES[sym.slice(0, 3)] + ' / ' + NAMES[sym.slice(3)];
    var m = { US30: 'Dow Jones', US100: 'Nasdaq 100', NAS100: 'Nasdaq 100', SPX500: 'S&P 500', US500: 'S&P 500', GER40: 'DAX 40', UK100: 'FTSE 100', USOIL: 'Crude Oil', UKOIL: 'Brent Oil', BTCUSD: 'Bitcoin / US Dollar', ETHUSD: 'Ethereum / US Dollar' };
    return m[sym] || '';
  }
  function isS2() {
    var d = document.documentElement;
    return d.getAttribute('data-design') === 'bank' && d.hasAttribute('data-s2');
  }
  function tabsOf(list) { return Array.prototype.slice.call(list.querySelectorAll('[role="tab"], button')); }
  function activeOf(tabs) {
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].getAttribute('aria-selected') === 'true' || tabs[i].getAttribute('data-on') === 'true') return tabs[i];
    }
    return tabs[0];
  }
  function closeMenu() {
    if (menu && menu.parentNode) menu.parentNode.removeChild(menu);
    menu = null;
    if (openBtn) openBtn.setAttribute('aria-expanded', 'false');
  }
  function openMenu(btn, tabs) {
    closeMenu();
    openBtn = btn;
    btn.setAttribute('aria-expanded', 'true');
    var cur = activeOf(tabs);
    menu = document.createElement('div');
    menu.className = 'cn-menu';
    menu.setAttribute('role', 'menu');
    tabs.filter(function (t) { return (t.textContent || '').trim().toLowerCase() !== 'scanners'; }).forEach(function (t) {
      var on = t === cur;
      var it = document.createElement('button');
      it.type = 'button';
      it.className = 'cn-item' + (on ? ' cn-on' : '');
      it.setAttribute('role', 'menuitemradio');
      it.setAttribute('aria-checked', on ? 'true' : 'false');
      it.innerHTML = '<span></span>' + (on ? CHECK : '');
      it.firstChild.textContent = (t.textContent || '').trim();
      it.addEventListener('click', function (e) {
        e.stopPropagation();
        closeMenu();
        t.click();
        setTimeout(tick, 60);
      });
      menu.appendChild(it);
    });
    document.body.appendChild(menu);
    var r = btn.getBoundingClientRect();
    var w = Math.max(200, menu.offsetWidth);
    var left = Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8);
    menu.style.left = left + 'px';
    menu.style.top = (r.bottom + 6) + 'px';
  }
  document.addEventListener('click', function (e) {
    if (menu && !menu.contains(e.target) && !(openBtn && openBtn.contains(e.target))) closeMenu();
  }, true);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeMenu(); });
  window.addEventListener('resize', closeMenu);

  function tick() {
    try {
      var old = document.querySelector('.cn-btn');
      var list = isS2() ? document.querySelector('.studio-root .st-topbar [role="tablist"]') : null;
      if (!list) {
        if (old && old.parentNode) old.parentNode.removeChild(old);
        var tb = document.querySelector('.st-topbar.cn-ready');
        if (tb) tb.classList.remove('cn-ready');
        closeMenu();
        return;
      }
      var topbar = list.closest('.st-topbar');
      var symEl = topbar && topbar.querySelector('.st-symbol');
      if (symEl) { var first = symEl.firstElementChild, nm = first ? nameFor(first.textContent) : ''; if (nm) { if (symEl.getAttribute('data-name') !== nm) symEl.setAttribute('data-name', nm); } else if (symEl.hasAttribute('data-name')) symEl.removeAttribute('data-name'); }
      if (!topbar) return;
      var row = topbar.querySelector(':scope > .st-row');
      var strip = list.closest('.st-tabstrip');
      var host = row || (strip && strip.parentNode) || topbar;
      var before = row ? null : (strip && strip.parentNode === host ? strip : null);
      var tabs = tabsOf(list);
      if (!tabs.length) return;
      var btn = old;
      if (!btn || btn.parentNode !== host) {
        if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cn-btn';
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', 'false');
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          if (menu) { closeMenu(); return; }
          var l = document.querySelector('.studio-root .st-topbar [role="tablist"]');
          if (l) openMenu(btn, tabsOf(l));
        });
        host.insertBefore(btn, before);
      }
      var cur = activeOf(tabs);
      var label = (cur && cur.textContent || '').trim();
      var sig = label + '|' + tabs.length;
      if (btn.getAttribute('data-sig') !== sig) {
        btn.setAttribute('data-sig', sig);
        btn.innerHTML = ICON + '<span class="cn-label"></span>' + CHEV;
        btn.querySelector('.cn-label').textContent = label;
        btn.setAttribute('aria-label', 'View: ' + label + '. Change view');
      }
      topbar.classList.add('cn-ready');
    } catch (e) { /* never break the app */ }
  }

  var queued = false;
  function soon() {
    if (queued) return;
    queued = true;
    (window.requestAnimationFrame || setTimeout)(function () { queued = false; tick(); });
  }
  function start() {
    new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-selected', 'data-on', 'data-s2', 'data-design'] });
    tick();
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
