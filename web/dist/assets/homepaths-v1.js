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
    play: 'M7 4l13 8-13 8z',
    trophy: 'M8 21h8M12 17v4M7 4h10v5a5 5 0 01-10 0zM17 5h3v2a3 3 0 01-3 3M7 5H4v2a3 3 0 003 3',
    grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
    video: 'M3 7h12v10H3zM15 11l6-3v8l-6-3',
    cap: 'M2 9l10-5 10 5-10 5zM6 11v5c3 2 9 2 12 0v-5',
    users: 'M16 20v-1a4 4 0 00-4-4H7a4 4 0 00-4 4v1M9.5 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM21 20v-1a4 4 0 00-3-3.9M16 4.1a3.5 3.5 0 010 6.8',
    gear: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19 12a7 7 0 00-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 00-2-1.2L14.2 3h-4l-.4 2.7a7 7 0 00-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 005 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 002 1.2l.4 2.7h4l.4-2.7a7 7 0 002-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z'
  };
  var TILES = [
    ['Chart', 'Live, one-tap', 'chart', ['dock', 'Scanners']],
    ['Trader Desk', 'Updates, actions', 'desk', ['desk']],
    ['Signals', "Today's board", 'signals', ['dock', 'Signals']],
    ['Scanners', 'Spot setups', 'scan', ['dock', 'Scanners']],
    ['Autocopier', 'Signal to position', 'copy', ['more', 'Autocopier']],
    ['Journal', 'Trade by trade', 'journal', ['dock', 'Journal']],
    ['News', 'Before it moves', 'news', ['more', 'News']],
    ['Stats', 'Your record', 'stats', ['more', 'Stats']],
    ['10x Challenge', 'Grow a small account', 'trophy', ['more', '10x Challenge']],
    ['More', 'Pro Live, Academy, Lounge', 'grid', ['view', 'more']]
  ];
  var MORE = [
    ['Pro Live', 'Live rooms and replays', 'video'],
    ['Academy', 'Lessons, in your own time', 'cap'],
    ['Lounge', 'Board, chat and results', 'users'],
    ['Settings', 'Account and look', 'gear']
  ];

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
          if (all[i].closest('.bk-dock,.hp-paths,.hp-morepanel')) continue;
          var t = txt(all[i]);
          if (t.indexOf(act[1]) === 0 && t.length < act[1].length + 90) return all[i];
        }
        return null;
      }, 25, function (t) { t.click(); });
    }
  }

  function openView(stack, view, title) {
    var bt = stack.querySelector(':scope > .hp-back .hp-backt'); if (bt) bt.textContent = title;
    stack.setAttribute('data-hp-view', view);
    window.scrollTo(0, 0);
    var mm = document.querySelector('main'); if (mm) mm.scrollTop = 0;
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
    h += '<div class="hp-strip"><div class="hp-cell"><b>STREAK</b><span data-k="streak">0 <i>days</i></span></div><div class="hp-cell" style="flex:1.3"><b>NEXT SESSION</b><span data-k="next">—</span></div><div class="hp-cell"><b>WIN RATE</b><span data-k="win">—</span></div></div>';
    w.innerHTML = h;
    var mp = document.createElement('div');
    mp.className = 'hp-morepanel';
    var mh = '<div class="hp-grid">';
    MORE.forEach(function (t, i) {
      mh += '<button type="button" class="hp-tile" data-m="' + i + '"><span class="hp-ico">' + svg(D[t[2]]) + '</span><span class="hp-txt"><span class="hp-name">' + t[0] + '</span><span class="hp-sub">' + t[1] + '</span></span></button>';
    });
    mp.innerHTML = mh + '</div>';
    mp.addEventListener('click', function (e) {
      var t = e.target.closest('button[data-m]'); if (!t) return;
      stack.removeAttribute('data-hp-view');
      go(['more', MORE[+t.getAttribute('data-m')][0]]);
    });
    w.addEventListener('click', function (e) {
      var t = e.target.closest('button'); if (!t) return;
      if (t.hasAttribute('data-howto')) { openView(stack, 'howto', 'How-to videos'); return; }
      if (t.hasAttribute('data-i')) {
        var act = TILES[+t.getAttribute('data-i')][3];
        if (act[0] === 'view') openView(stack, act[1], 'More'); else go(act);
      }
    });
    hdr.insertAdjacentElement('afterend', w);
    w.insertAdjacentElement('afterend', mp);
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
    var stk = section(stack, 'STREAK');
    if (stk && stk.getAttribute('data-hp') !== 'streak') stk.setAttribute('data-hp', 'streak');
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
