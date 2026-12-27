(function(){
var K='thesystem:chart-prefs';
window.__CP=function(){try{return JSON.parse(localStorage.getItem(K)||'{}')||{}}catch(e){return{}}};
function save(p){try{localStorage.setItem(K,JSON.stringify(p))}catch(e){}}
function repaint(box){try{var w=box.clientWidth;box.style.width=(w-1)+'px';requestAnimationFrame(function(){box.style.width='';window.dispatchEvent(new Event('resize'))})}catch(e){}}
function build(box){
  var d=document.createElement('div');d.className='cp-opts';
  d.style.cssText='position:absolute;left:8px;top:30px;z-index:20;display:flex;gap:6px;pointer-events:auto';
  function btn(label,key,onVal){var b=document.createElement('button');b.type='button';
    function paint(){var p=window.__CP();var on=key==='grid'?p.grid!==false:p.mark===true;b.textContent=label+' '+(on?'on':'off');b.style.cssText='font:600 10px ui-sans-serif,system-ui,sans-serif;letter-spacing:.02em;padding:3px 7px;border-radius:4px;border:1px solid rgba(150,160,180,.28);background:rgba(19,23,34,.82);color:'+(on?'#d1d4dc':'#787b86')+';cursor:pointer'}
    paint();
    ['pointerdown','mousedown','touchstart','click','dblclick'].forEach(function(ev){b.addEventListener(ev,function(e){e.stopPropagation()})});
    b.addEventListener('click',function(){var p=window.__CP();if(key==='grid')p.grid=(p.grid===false);else p.mark=!(p.mark===true);save(p);paint();repaint(box)});
    d.appendChild(b)}
  btn('Grid','grid');btn('Name','mark');
  box.appendChild(d)}
function scan(){var c=document.querySelector('canvas.pointer-events-none.absolute.inset-0');if(!c)return;var box=c.parentElement;if(!box||box.querySelector('.cp-opts'))return;if(box.clientWidth<500)return;build(box)}
var t=null;new MutationObserver(function(){if(t)return;t=setTimeout(function(){t=null;scan()},300)}).observe(document.documentElement,{childList:true,subtree:true});
})();