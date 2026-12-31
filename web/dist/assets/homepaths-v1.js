(function () {
  'use strict';
  var D = {
    chart: 'M3 17l5-6 4 3 8-9M3 21h18',
    desk: 'M4 5h16v6H4zM4 15h7v4H4zM15 15h5v4h-5z',
    signals: 'M12 12v.01M8.5 8.5a5 5 0 000 7M15.5 8.5a5 5 0 010 7M5.6 5.6a9 9 0 000 12.8M18.4 5.6a9 9 0 010 12.8',
    scan: 'M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-4.3-4.3',
    copy: 'M9 9h11v11H9zM5 15V5h10',
    journal: 'M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3zM5 17a3 3 0 013-3h11',
    news: 'M5 6h14v14H5zM5 10h14M9 3v4M15 3v4',
    stats: 'M5 20V10M12 20V4M19 20v-7',
    play: 'M7 4l13 8-13 8z'
  };
  var TILES = [
    ['Chart', 'Live, one-tap', 'chart', ['dock', 'Scanners']],
    ['Trader Desk', 'Updates, actions', 'desk', ['desk']],
    ['Signals', "Today's board", 'signals', ['dock', 'Signals']],
    ['Scanners', 'Spot setups', 'scan', ['dock', 'Scanners']],
    ['Autocopier', 'Signal to position', 'copy', ['more', 'Autocopier']],
    ['Journal', 'Trade by trade', 'journal', ['dock', 'Journal']],
    ['News', 'Before it moves', 'news', ['more', 'News']],
    ['Stats', 'Your record', 'stats', ['more', 'Stats']]
  ];
  var CHIPS = ['Academy', 'Lounge', 'Pro Live', '10x Challenge', 'Settings'];

  function txt(e) { return (e.textContent || '').replace(/\s+/g, ' ').trim(); }
  function svg(d, s) {
    return '<svg viewBox="0 0 24 24" width="' + (s || 20) + '" height="' + (s || 20) + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + d + '"/></svg>';
  }
  function findIn(root, label, exact) {
    var all = root.querySelectorAll('button,a,[role="button"],[role="tab"]');
    for (var i = 0; i < all.length; i++) {
      var t = txt(all[i]);
      if (t === label || (!exact && t.indexOf(label) === 0 && t.length < label.length + 90)) return all[i];
    }
    return null;
  }
  function dockBtn(label) {
    var dock = document.querySelector('.bk-dock');
    if (!dock) return null;
    var b = findIn(dock, label, true);
    if (!b && label === 'Journal') b = findIn(dock, 'Trade Journal', true);
    return b;
  }
  function poll(fn, tries, done) {
    var n = 0;
    (function step() {
      var r = fn();
      if (r) return done(r);
      if (++n < tries) setTimeout(step, 120);
    })();
  }
  function go(act) {
    var kind = act[0];
    if (kind === 'dock') { var b = dockBtn(act[1]); if (b) b.click(); return; }
    if (kind === 'desk') {
      var s = dockBtn('Signals'); if (s) s.click();
      poll(function () { return findIn(document.querySelector('main') || document.body, 'Desk', true); }, 20, function (d) { d.click(); });
      return;
    }
    if (kind === 'more') {
      var m = dockBtn('More'); if (m) m.click();
      poll(function () {
        var all = document.querySelectorAll('button,a,[role="button"]');
        for (var i = 0; i < all.length; i++) {
          if (all[i].closest('.bk-dock')) continue;
          var t = txt(all[i]);
          if (t.indexOf(act[1]) === 0 && t.length < act[1].length + 90) return all[i];
        }
        return null;
      }, 25, function (t) { t.click(); });
    }
  }

  function build(stack) {
    var hdr = stack.querySelector(':scope > header');
    if (!hdr) return;
    var w = document.createElement('div');
    w.className = 'hp-paths';
    var h = '<div class="hp-grid">';
    TILES.forEach(function (t, i) {
      h += '<button type="button" class="hp-tile" data-i="' + i + '"><span class="hp-ico">' + svg(D[t[2]]) + '</span><span class="hp-txt"><span class="hp-name">' + t[0] + '</span><span class="hp-sub">' + t[1] + '</span></span></button>';
    });
    h += '</div><button type="button" class="hp-tile hp-howto" data-howto="1"><span class="hp-ico">' + svg(D.play, 16) + '</span><span class="hp-txt"><span class="hp-name">How-to videos</span><span class="hp-sub">Three short walkthroughs</span></span></button>';
    h += '<div class="hp-more">';
    CHIPS.forEach(function (c, i) { h += '<button type="button" class="hp-chip" data-c="' + i + '">' + c + '</button>'; });
    h += '</div>';
    h += '<div class="hp-strip"><div class="hp-cell"><b>STREAK</b><span data-k="streak">0 <i>days</i></span></div><div class="hp-cell" style="flex:1.3"><b>NEXT SESSION</b><span data-k="next">—</span></div><div class="hp-cell"><b>WIN RATE</b><span data-k="win">—</span></div></div>';
    w.innerHTML = h;
    w.addEventListener('click', function (e) {
      var t = e.target.closest('button'); if (!t) return;
      if (t.hasAttribute('data-howto')) { stack.setAttribute('data-hp-view', 'howto'); window.scrollTo(0, 0); var mm = document.querySelector('main'); if (mm) mm.scrollTop = 0; return; }
      if (t.hasAttribute('data-i')) go(TILES[+t.getAttribute('data-i')][3]);
      else if (t.hasAttribute('data-c')) go(['more', CHIPS[+t.getAttribute('data-c')]]);
    });
    hdr.insertAdjacentElement('afterend', w);
    var back = document.createElement('div');
    back.className = 'hp-back';
    back.innerHTML = '<button type="button" class="hp-backbtn">← Home</button><span class="hp-backt">How-to videos</span>';
    back.querySelector('button').addEventListener('click', function () { stack.removeAttribute('data-hp-view'); });
    stack.insertBefore(back, stack.firstChild);
  }
  function setText(el, html) { if (el && el.innerHTML !== html) el.innerHTML = html; }
  function section(stack, label) {
    var ps = stack.querySelectorAll('.mem-eyebrow');
    for (var i = 0; i < ps.length; i++) if (txt(ps[i]).toUpperCase() === label) return ps[i].closest('section');
    return null;
  }
  function ensure() {
    if (!document.documentElement.hasAttribute('data-s2')) return;
    var stack = document.querySelector('.today-stack');
    if (!stack) return;
    if (!stack.querySelector(':scope > .hp-paths')) build(stack);
    var how = section(stack, 'HOW TO USE');
    if (how && how.getAttribute('data-hp') !== 'howto') how.setAttribute('data-hp', 'howto');
    var w = stack.querySelector(':scope > .hp-paths'); if (!w) return;
    var st = section(stack, 'STREAK');
    if (st) { var n = st.querySelector('.text-2xl'); setText(w.querySelector('[data-k="streak"]'), (n ? txt(n) : '0') + ' <i>days</i>'); }
    var ns = section(stack, 'NEXT SESSION');
    if (ns) {
      var li = ns.querySelector('li');
      if (li) {
        var nm = li.querySelector('.truncate'), tm = li.querySelector('span.block');
        setText(w.querySelector('[data-k="next"]'), (tm ? txt(tm) : '—') + ' <i>' + (nm ? txt(nm).replace(' open', '') : '') + '</i>');
      }
    }
    var ps = stack.querySelectorAll('p');
    for (var i = 0; i < ps.length; i++) {
      if (/^SIGNAL WIN RATE/i.test(txt(ps[i])) && ps[i].nextElementSibling) { setText(w.querySelector('[data-k="win"]'), txt(ps[i].nextElementSibling) || '—'); break; }
    }
  }
  var queued = false;
  function sched() { if (queued) return; queued = true; requestAnimationFrame(function () { queued = false; try { ensure(); } catch (e) {} }); }
  new MutationObserver(sched).observe(document.documentElement, { childList: true, subtree: true });
  setInterval(sched, 5000);
  sched();
})();
