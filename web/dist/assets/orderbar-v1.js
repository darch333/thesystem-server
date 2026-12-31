/* Drag the chart order box anywhere on screen; remembers where you left it. */
(function(){
  var KEY="primecore:orderbar-pos",drag=null;
  function bar(){return document.querySelector(".cp-orderbar")}
  function phone(){return window.innerWidth<900}
  function place(b,x,y){
    var w=b.offsetWidth,h=b.offsetHeight;
    x=Math.max(4,Math.min(window.innerWidth-w-4,x));y=Math.max(4,Math.min(window.innerHeight-h-4,y));
    b.style.setProperty("left",x+"px","important");b.style.setProperty("top",y+"px","important");
    b.style.setProperty("bottom","auto","important");b.style.setProperty("transform","none","important");
    return{x:x,y:y};
  }
  function restore(){
    var b=bar();if(!b)return;
    if(phone()){["left","top","bottom","transform"].forEach(function(k){b.style.removeProperty(k)});b.__ob=0;return}
    if(b.__ob)return;b.__ob=1;
    try{var p=JSON.parse(localStorage.getItem(KEY)||"null");if(p)place(b,p.x,p.y)}catch(e){}
  }
  setInterval(restore,500);
  document.addEventListener("pointerdown",function(e){
    if(phone())return;
    var b=e.target&&e.target.closest&&e.target.closest(".cp-orderbar");if(!b)return;
    if(e.target.closest("input,button"))return;
    var r=b.getBoundingClientRect();drag={b:b,dx:e.clientX-r.left,dy:e.clientY-r.top};
    b.classList.add("cp-dragging");e.preventDefault();
  },true);
  document.addEventListener("pointermove",function(e){
    if(!drag)return;place(drag.b,e.clientX-drag.dx,e.clientY-drag.dy);e.preventDefault();
  },{passive:false});
  function end(){
    if(!drag)return;var b=drag.b;b.classList.remove("cp-dragging");
    var r=b.getBoundingClientRect();try{localStorage.setItem(KEY,JSON.stringify({x:r.left,y:r.top}))}catch(e){}
    drag=null;
  }
  document.addEventListener("pointerup",end);document.addEventListener("pointercancel",end);
  window.addEventListener("resize",function(){var b=bar();if(b&&b.style.left){var r=b.getBoundingClientRect();place(b,r.left,r.top)}});
})();
