// @ts-check
'use strict';
/* DESK is supplied by the test HTTPS server. */
const token=location.hash.slice(1);
/** @param {string} type @param {unknown} [value] Send only to the configured parent. */
function report(type,value){parent.postMessage({token,type,value},DESK)}
/** Read application keys from the clean maintenance document. */
function snapshot(){
 return Object.keys(localStorage).sort().map(k=>[k,localStorage.getItem(k)]);
}
if(location.pathname==='/maint'){
 window.addEventListener('message',e=>{
  if(e.origin!==DESK||e.source!==parent||e.data?.token!==token)return;
  const {op,entries}=e.data;
  try{
   if(op==='observe'){
    window.addEventListener('storage',event=>{
     if(event.storageArea===localStorage)report('changed',snapshot());
    });
    report('observing');
    return;
   }
   if(op==='replace'){
    if(!Array.isArray(entries)||!entries.every(t=>Array.isArray(t)&&t.length===2&&t.every(x=>typeof x==='string')))throw Error('invalid copy');
    localStorage.clear();
    for(const [k,v] of entries)localStorage.setItem(k,v);
   }else if(op!=='read')throw Error('invalid operation');
   report('snapshot',snapshot());
  }catch(err){report('error',String(err))}
 },{once:true});
 report('ready');
}
/** @param {(root:HTMLElement)=>void} app Mount an unmodified cloud function body. */
function boot(app){
 const root=document.getElementById('app');
 if(!root)throw Error('No root');
 window.addEventListener('error',e=>report('error',e.message));
 window.addEventListener('unhandledrejection',e=>report('error',String(e.reason)));
 try{
  app(root);
  setTimeout(()=>report(root.childElementCount||root.textContent?'started':'error','mount'),80);
 }catch(err){report('error',String(err))}
}
