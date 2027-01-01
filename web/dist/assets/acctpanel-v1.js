(function () {
  'use strict';
  // The MT5 accounts dropdown on the home bar: pin it full width under the bar so it is never clipped.
  function place(p) {
    var host = p.parentElement; if (!host) return;
    var hr = host.getBoundingClientRect();
    var vw = document.documentElement.clientWidth;
    p.classList.add('acct-panel-fix');
    p.style.position = 'fixed';
    p.style.width = 'auto';
    p.style.maxWidth = 'none';
    p.style.left = '12px'; p.style.right = '12px';
    p.style.top = Math.round(hr.bottom + 8) + 'px';
    // If an ancestor re-bases fixed positioning (transform/filter), correct by the measured offset.
    var r = p.getBoundingClientRect();
    var dx = r.left - 12, dy = r.top - Math.round(hr.bottom + 8);
    if (Math.abs(dx) > 1) p.style.left = (12 - dx) + 'px';
    if (Math.abs(dy) > 1) p.style.top = (Math.round(hr.bottom + 8) - dy) + 'px';
    if (Math.abs(dx) > 1) p.style.right = (12 + dx) + 'px';
  }
  function scan() {
    var ps = document.querySelectorAll('.mem-panel.absolute');
    for (var i = 0; i < ps.length; i++) {
      var p = ps[i];
      if (p.textContent.indexOf('Your MT5 accounts') === 0 || p.textContent.indexOf('Your MT5 accounts') > -1 && p.textContent.length < 600) {
        if (!p.__acct) { p.__acct = 1; }
        place(p);
      }
    }
  }
  var t = null;
  new MutationObserver(function () { clearTimeout(t); t = setTimeout(scan, 30); })
    .observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('resize', scan);
  window.addEventListener('orientationchange', scan);
})();
