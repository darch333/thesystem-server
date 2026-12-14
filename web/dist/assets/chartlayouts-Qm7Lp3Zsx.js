(function(){
var KEYS=['primecore:chart-layout','primecore:chart-colors','primecore:chart-fav-tools','primecore:chart-last','thesystem:chart-prefs'];
var MAX=20,list=null,panel=null;
function api(){return window.__PCB||null}
function load(cb){var b=api();if(!b){cb(null);return}
  if(list){cb(list);return}
  b.auth.me().then(function(u){list=Array.isArray(u&&u.chart_layouts)?u.chart_layouts:[];cb(list)}).catch(function(){cb(null)})}
function persist(next,cb){var b=api();if(!b){cb(false);return}
  b.auth.updateMe({chart_layouts:next}).then(function(){list=next;cb(true)}).catch(function(){cb(false)})}
function snap(){var d={};KEYS.forEach(function(k){try{var v=localStorage.getItem(k);if(v!=null)d[k]=v}catch(e){}});return d}
function apply(item){try{KEYS.forEach(function(k){localStorage.removeItem(k)});Object.keys(item.data||{}).forEach(function(k){if(KEYS.indexOf(k)>=0)localStorage.setItem(k,item.data[k])})}catch(e){}
  location.reload()}
var S='font:600 10px ui-sans-serif,system-ui,sans-serif;padding:3px 7px;border-radius:4px;border:1px solid rgba(150,160,180,.28);background:rgba(19,23,34,.9);color:#d1d4dc;cursor:pointer';
function el(t,css,txt){var e=document.createElement(t);if(css)e.style.cssText=css;if(txt!=null)e.textContent=txt;return e}
function stop(n){['pointerdown','mousedown','touchstart','click','dblclick','keydown','keyup','wheel'].forEach(function(ev){n.addEventListener(ev,function(e){e.stopPropagation()})})}
function render(box){
  if(!panel)return;panel.innerHTML='';
  var msg=el('div','font:500 10px ui-sans-serif,system-ui,sans-serif;color:#9aa0ad;margin-top:6px;min-height:12px','');
  var row=el('div','display:flex;gap:6px');
  var inp=el('input','flex:1;min-width:0;font:500 11px ui-sans-serif,system-ui,sans-serif;padding:4px 6px;border-radius:4px;border:1px solid rgba(150,160,180,.3);background:#0f1320;color:#e4e4e7');
  inp.placeholder='Name this layout';inp.maxLength=30;
  var save=el('button',S,'Save');save.type='button';
  row.appendChild(inp);row.appendChild(save);panel.appendChild(row);panel.appendChild(msg);
  var wrap=el('div','margin-top:6px;max-height:180px;overflow:auto');panel.appendChild(wrap);
  function draw(){wrap.innerHTML='';
    if(!list||!list.length){wrap.appendChild(el('div','font:500 10px ui-sans-serif,system-ui,sans-serif;color:#787b86','No saved layouts yet — your colours, favourite tools, symbol and timeframe are saved to your account.'));return}
    list.forEach(function(it){var r=el('div','display:flex;align-items:center;gap:6px;padding:3px 0');
      r.appendChild(el('div','flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:600 11px ui-sans-serif,system-ui,sans-serif;color:#e4e4e7',it.name));
      var l=el('button',S,'Load');l.type='button';l.onclick=function(){apply(it)};
      var d=el('button',S+';color:#fca5a5','✕');d.type='button';d.title='Delete';d.onclick=function(){persist(list.filter(function(x){return x.id!==it.id}),function(ok){msg.textContent=ok?'Deleted':'Could not delete — try again';draw()})};
      r.appendChild(l);r.appendChild(d);wrap.appendChild(r)})}
  draw();
  save.onclick=function(){var name=(inp.value||'').trim();if(!name){msg.textContent='Give it a name first';return}
    var next=(list||[]).filter(function(x){return x.name.toLowerCase()!==name.toLowerCase()});
    if(next.length>=MAX){msg.textContent='Up to '+MAX+' layouts — delete one first';return}
    next.push({id:String(Date.now()),name:name,at:new Date().toISOString(),data:snap()});
    save.disabled=true;persist(next,function(ok){save.disabled=false;msg.textContent=ok?'Saved "'+name+'"':'Could not save — try again';if(ok)inp.value='';draw()})};
  stop(panel)}
function toggle(box){
  if(panel){panel.remove();panel=null;return}
  panel=el('div','position:absolute;left:8px;top:58px;z-index:30;width:230px;padding:8px;border-radius:8px;border:1px solid rgba(150,160,180,.3);background:rgba(19,23,34,.97);pointer-events:auto');
  box.appendChild(panel);panel.appendChild(el('div','font:600 10px ui-sans-serif,system-ui,sans-serif;color:#9aa0ad','Loading…'));
  load(function(l){if(!panel)return;if(l===null){panel.innerHTML='';panel.appendChild(el('div','font:500 11px ui-sans-serif,system-ui,sans-serif;color:#fca5a5','Layouts are not available right now — reload the page and try again.'));return}render(box)})}
function scan(){var d=document.querySelector('.cp-opts');if(!d||d.querySelector('.cl-btn'))return;
  var b=el('button',S+';color:#d1d4dc','Layouts');b.type='button';b.className='cl-btn';
  stop(b);b.addEventListener('click',function(){toggle(d.parentElement)});d.appendChild(b)}
var t=null;new MutationObserver(function(){if(t)return;t=setTimeout(function(){t=null;scan()},400)}).observe(document.documentElement,{childList:true,subtree:true});
})();
