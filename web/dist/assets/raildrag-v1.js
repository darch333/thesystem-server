(function(){
  var KEY='primecore:rail-pos', grip=null, pos=null, drag=null;
  try{ pos=JSON.parse(localStorage.getItem(KEY)||'null'); }catch(e){}
  function phone(){ return innerWidth<900; }
  function apply(rail){
    if(!pos) return;
    var w=rail.offsetWidth||44,h=rail.offsetHeight||300;
    var l=Math.max(0,Math.min(innerWidth-w,pos.l)), t=Math.max(40,Math.min(innerHeight-h-10,pos.t));
    rail.style.setProperty('left',l+'px','important');
    rail.style.setProperty('top',t+'px','important');
  }
  function place(rail){
    var r=rail.getBoundingClientRect();
    grip.style.left=(r.left+r.width/2-18)+'px';
    grip.style.top=(r.top-13)+'px';
  }
  function tick(){
    var rail=document.querySelector('.st-frame-full .st-rail');
    if(!rail||!phone()){ if(grip){grip.remove();grip=null;} return; }
    if(!grip){
      grip=document.createElement('div');
      grip.style.cssText='position:fixed;z-index:70;width:36px;height:18px;border-radius:9px;background:rgba(139,92,246,.9);touch-action:none;display:flex;align-items:center;justify-content:center;gap:3px;box-shadow:0 2px 8px rgba(0,0,0,.5)';
      grip.innerHTML='<i style="width:4px;height:4px;border-radius:50%;background:#fff"></i><i style="width:4px;height:4px;border-radius:50%;background:#fff"></i><i style="width:4px;height:4px;border-radius:50%;background:#fff"></i>';
      grip.addEventListener('pointerdown',function(e){
        var rr=document.querySelector('.st-frame-full .st-rail'); if(!rr) return;
        var b=rr.getBoundingClientRect();
        drag={dx:e.clientX-b.left,dy:e.clientY-b.top};
        grip.setPointerCapture(e.pointerId); e.preventDefault();
      });
      grip.addEventListener('pointermove',function(e){
        if(!drag) return;
        var rr=document.querySelector('.st-frame-full .st-rail'); if(!rr) return;
        pos={l:e.clientX-drag.dx,t:e.clientY-drag.dy};
        apply(rr); place(rr); e.preventDefault();
      });
      var end=function(){ if(drag&&pos){ try{localStorage.setItem(KEY,JSON.stringify(pos));}catch(e){} } drag=null; };
      grip.addEventListener('pointerup',end); grip.addEventListener('pointercancel',end);
      document.body.appendChild(grip);
    }
    if(!drag) apply(rail);
    place(rail);
  }
  setInterval(tick,250);
})();
