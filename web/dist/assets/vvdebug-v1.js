(function(){
  function tick(){
    var f=document.querySelector('.st-frame-full');
    if(!f) return;
    var gap=Math.round(screen.height-innerHeight);
    if(innerWidth>=900||gap<20||gap>140) gap=0;
    var cur=f.style.getPropertyValue('--st-gap');
    if(cur!==(gap+'px')) f.style.setProperty('--st-gap',gap+'px');
    document.documentElement.style.setProperty('--st-gapg',gap+'px');
  }
  setInterval(tick,500);
  window.addEventListener('resize',tick);
})();
