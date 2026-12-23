// @ts-check
'use strict';
/** @typedef {{id:string,rev:number,slot:string,version:string,previous:string|null,deleted:boolean,checkpoint?:Entries|null,mirror?:Entries|null,alternative?:Entries|null}} Head */
/** @typedef {string[][]} Entries */
const runtime=document.getElementById('runtime');
const journal=location.hash!=='#native';
const continuous=journal&&location.hash!=='#switch-only';
let detach=()=>{};
let writes=Promise.resolve();
let saveFailure='';
/** @param {Head} h @param {Entries} values Serialize snapshots for the live slot only. */
function record(h,values){
 writes=writes.then(async()=>{
  const live=await getHead(h.id);
  if(live&&!live.deleted&&live.rev===h.rev&&live.slot===h.slot&&!live.checkpoint){
   await commit({...live,mirror:values},h.rev);
  }
 }).catch(err=>{saveFailure=String(err);document.title='save-failed'});
}
/** Revoke the old writer before taking a freeze snapshot. */
async function freeze(){
 detach();runtime.replaceChildren();await writes;
 if(saveFailure)throw Error(saveFailure);
}
const db=new Promise((resolve,reject)=>{
 const open=indexedDB.open('m0',1);
 open.onupgradeneeded=()=>open.result.createObjectStore('heads',{keyPath:'id'});
 open.onerror=()=>reject(open.error);
 open.onsuccess=()=>resolve(open.result);
});
/** @param {string} id @returns {Promise<Head|undefined>} */
async function getHead(id){
 const conn=await db;
 return new Promise((resolve,reject)=>{
  const q=conn.transaction('heads').objectStore('heads').get(id);
  q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
 });
}
/** @param {Head} next @param {number} base Compare and advance only inside a committed transaction. */
async function commit(next,base){
 const conn=await db;
 return new Promise((resolve,reject)=>{
  const tx=conn.transaction('heads','readwrite',{durability:'strict'});
  const store=tx.objectStore('heads');
  const read=store.get(next.id);
  read.onsuccess=()=>{
   if((read.result?.rev??-1)!==base||read.result?.deleted){tx.abort();return}
   store.put(next);
  };
  tx.oncomplete=()=>resolve(next);
  tx.onabort=()=>reject(tx.error||Error('stale revision'));
 });
}
/** @param {string} slot */
const other=slot=>slot==='a'?'b':'a';
/** @param {string} id @param {string} slot @param {string} path @param {string} op
 * @param {Entries} [entries] @param {number} [timeout] @param {Head} [watch] @returns {Promise<Entries>} */
function frame(id,slot,path,op,entries=[],timeout=3500,watch){
 if(!/^(one|two)$/.test(id)||!/^[ab]$/.test(slot))throw Error('unknown origin');
 const origin='https://'+id+'-'+slot+'.preview.localhost:'+location.port;
 const token=crypto.randomUUID();
 const node=document.createElement('iframe');
 node.sandbox='allow-scripts allow-same-origin allow-forms';
 node.width='850';node.height='420';node.inert=true;
 const maintenance=path==='/maint';
 if(maintenance)node.hidden=true;
 return new Promise((resolve,reject)=>{
  /** @param {Error|null} error @param {Entries} [values] */
  function finish(error,values=[]){
   clearTimeout(timer);window.removeEventListener('message',receive);
   if(maintenance||error)node.remove();
   if(error)reject(error);else resolve(values);
  }
  /** @param {MessageEvent} event */
  function receive(event){
   if(event.source!==node.contentWindow||event.origin!==origin||event.data?.token!==token)return;
   const {type,value}=event.data;
   if(watch&&type==='observing'){
    clearTimeout(timer);
    detach=()=>{window.removeEventListener('message',receive);node.remove();detach=()=>{}};
    resolve([]);return;
   }
   if(watch&&type==='changed'&&Array.isArray(value)){record(watch,value);return}
   if(type==='error')return finish(Error(String(value).slice(0,150)));
   if(maintenance&&type==='ready')node.contentWindow?.postMessage({op,entries,token},origin);
   if(maintenance&&type==='snapshot'&&Array.isArray(value))finish(null,value);
   if(!maintenance&&type==='started')finish(null);
  }
  const timer=setTimeout(()=>finish(Error('startup timeout')),timeout);
  window.addEventListener('message',receive);
  node.src=origin+path+'#'+token;
  runtime.append(node);
 });
}
/** @param {string} id @param {string} slot */
const read=(id,slot)=>frame(id,slot,'/maint','read');
/** @param {string} id @param {string} slot @param {Entries} values */
async function replace(id,slot,values){
 const actual=await frame(id,slot,'/maint','replace',values);
 if(JSON.stringify(actual)!==JSON.stringify(values))throw Error('copy mismatch');
}
/** @param {Head} h @param {boolean} [interactive] */
async function mount(h,interactive=true){
 runtime.replaceChildren();
 await frame(h.id,h.slot,'/app/'+h.version,'start',[],h.version==='slow'?700:3500);
 runtime.firstElementChild.inert=!interactive;
}
let held='';
let busy=false;
/** @param {string} id Hold the writer lease until the document is torn down. */
async function lock(id){
 if(held)return held===id;
 return new Promise((resolve,reject)=>{
  navigator.locks.request('m0:'+id,{ifAvailable:true},async lease=>{
   if(!lease){resolve(false);return}
   held=id;resolve(true);
   await new Promise(()=>{});
  }).catch(reject);
 });
}
/** Restore the last verified snapshot only while the writer is frozen.
 * @param {Head} h @param {boolean} reuseFrame */
async function activate(h,reuseFrame=false){
 const expected=h.checkpoint||(continuous?h.mirror:null);
 if(expected){
  const actual=await read(h.id,h.slot);
  if(JSON.stringify(actual)!==JSON.stringify(expected)){
   if(!h.checkpoint){
    h=await commit({...h,alternative:actual},h.rev);
    document.title='recovered-review-copy';
   }
   runtime.replaceChildren();
   await replace(h.id,h.slot,expected);
   reuseFrame=false;
  }
 }
 if(!reuseFrame)await mount(h,false);
 if(expected){
  if(JSON.stringify(await read(h.id,h.slot))!==JSON.stringify(expected)){
   runtime.replaceChildren();
   throw Error('recovery mismatch');
  }
  if(h.checkpoint)h=await commit({...h,checkpoint:null,...(continuous?{mirror:expected}:{})},h.rev);
 }
 if(continuous)await frame(h.id,h.slot,'/maint','observe',[],3500,h);
 runtime.firstElementChild.inert=false;
 return h;
}
/** @param {string} id Resume only the committed slot, discard incomplete copies. */
async function resume(id){
 if(!await lock(id))return 'locked';
 let h=await getHead(id);
 if(!h)h=await commit({id,version:'v1',slot:'a',rev:0,previous:null,deleted:false},-1);
 if(h.deleted){
   runtime.replaceChildren();
   await replace(id,'a',[]);await replace(id,'b',[]);
   return 'deleted';
 }
 const active=await activate(h);
 await replace(id,other(h.slot),[]);
 return active;
}
/** @param {string} id @param {string} version @param {number} base @param {string} [cut]
 * Keep the candidate inert until its slot and version have committed together. */
async function change(id,version,base,cut=''){
 if(id!==held||busy)throw Error('not the active writer');
 busy=true;
 try{
  await writes;
  const h=await getHead(id);
  if(!h||h.deleted||h.rev!==base)throw Error('stale revision');
  const undo=version==='undo';
  const nextVersion=undo?h.previous:version;
  if(!nextVersion)throw Error('nothing to undo');
  const next={...h,rev:h.rev+1,slot:other(h.slot),version:nextVersion,previous:undo?null:h.version};
  await freeze();
  try{
   const data=await read(id,h.slot);
   if(journal){
    await commit({...h,checkpoint:data},h.rev);
    next.checkpoint=data;
   }
   await replace(id,next.slot,data);
   await mount(next,false);
   const check=await read(id,next.slot);
   if(JSON.stringify(check)!==JSON.stringify(data))throw Error('startup wrote data');
   if(cut==='before')return {cut,head:h};
   if(cut==='conflict')await commit({...h,rev:h.rev+1},h.rev);
   await commit(next,h.rev);
  }catch(error){
   runtime.replaceChildren();
   const known=await getHead(id);
   if(known&&!known.deleted){
    await replace(id,other(known.slot),[]);
    await activate(known);
   }
   throw error;
  }
  if(cut==='after')return {cut,head:next};
  const active=await activate(next,true);
  await replace(id,h.slot,[]);
  return active;
 }finally{busy=false}
}
/** @param {string} id @param {boolean} interrupt Leave a tombstone so late results cannot restore the project. */
async function discard(id,interrupt){
 if(held!==id||busy)throw Error('not the active writer');
 const h=await getHead(id);
 if(!h)throw Error('unknown project');
 await freeze();
 await commit({...h,deleted:true,checkpoint:null,mirror:null,alternative:null,previous:null,rev:h.rev+1},h.rev);
 if(!interrupt)return resume(id);
 return 'pending';
}
window.m0={resume,getHead,change,read,discard};
