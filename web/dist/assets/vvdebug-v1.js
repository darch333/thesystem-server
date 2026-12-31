(function(){
  var el;
  function tick(){
    var f=document.querySelector('.st-frame-full');
    if(!f){ if(el){el.remove();el=null;} return; }
    if(!el){ el=document.createElement('div'); el.style.cssText='position:fixed;left:8px;right:8px;bottom:4px;z-index:99999;font:11px monospace;color:#0f0;background:rgba(0,0,0,.8);padding:4px;border-radius:6px;pointer-events:none;white-space:pre-wrap'; document.body.appendChild(el); }
    var v=window.visualViewport||{}, r=f.getBoundingClientRect(), d=document.documentElement;
    el.textContent='inner '+innerWidth+'x'+innerHeight+' client '+d.clientWidth+'x'+d.clientHeight+' screen '+screen.width+'x'+screen.height+'\nvv '+Math.round(v.width)+'x'+Math.round(v.height)+' sc '+(v.scale)+' off '+Math.round(v.offsetTop)+','+Math.round(v.offsetLeft)+'\nframe '+Math.round(r.top)+'-'+Math.round(r.bottom)+' w'+Math.round(r.width)+' sat '+getComputedStyle(f).paddingTop+' dpr '+devicePixelRatio;
  }
  setInterval(tick,700);
})();
