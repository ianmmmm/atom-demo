// @ts-check
import {createRequire} from 'node:module';
import {readFile,writeFile,mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PW_CORE||'playwright-core');
const records=new URL('./cloud-records/',import.meta.url);
const home='https://host.atom-cd.test';
const profile=await mkdtemp(join(tmpdir(),'atom-cd-'));
const partial=process.argv.includes('--pair');
const forms=process.argv.includes('--forms');
/** @typedef {'C'|'D'} Arm */
/** @typedef {import('playwright-core').FrameLocator} Frame */
/** @typedef {import('playwright-core').Page} Page */
/** @type {string[]} */
const errors=[],blocked=[];
/** @type {Array<Record<string,unknown>>} */
const rows=[];
/** @type {Map<string,string>} */
const bodies=new Map();
/** Launch a browser without inheriting API credentials. Resolve every origin in memory. */
async function launch(){
 const ctx=await chromium.launchPersistentContext(profile,{executablePath:process.env.CHROME_BIN,headless:true,
   chromiumSandbox:true,serviceWorkers:'block',env:{HOME:profile,TMPDIR:tmpdir(),PATH:'/usr/bin:/bin'},
   args:['--disable-background-networking','--disable-sync','--disable-extensions']});
 ctx.setDefaultTimeout(2500);
 await ctx.route('**/*',async route=>{
   const request=route.request(),url=request.url();
   const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
   if(request.isNavigationRequest()&&url===home+'/'&&!request.frame().parentFrame())
     return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><title>CD</title>'});
   if(request.isNavigationRequest()&&request.frame().parentFrame()&&bodies.has(url))
     return route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':policy,'Cache-Control':'no-store'},body:bodies.get(url)});
   blocked.push(new URL(url).protocol);await route.abort();
 });
 const p=ctx.pages()[0]||await ctx.newPage();
 p.on('pageerror',err=>errors.push(err.message.slice(0,190)));
 await p.goto(home);
 return {ctx,p};
}
let {ctx,p}=await launch();
const version=await p.evaluate(()=>navigator.userAgent);
/** @param {Arm} arm @param {string} id Load the original artifact, checking its hash. */
async function source(arm,id){
 const raw=JSON.parse(await readFile(new URL(arm+'-'+id+'.json',records),'utf8'));
 assert.equal(raw.arm,arm);
 assert.equal(raw.input.model,raw.returnedModel);
 assert.equal(createHash('sha256').update(raw.code).digest('hex'),raw.hash);
 if(raw.error&&!id.endsWith('-repair'))return source(arm,id+'-repair');
 assert.equal(raw.error,'');
 return String(raw.code);
}
/** D uses a sync JSON snapshot, with writes forwarded only to the owning host frame. */
function adapter(){
 const data=window.__snapshot;
 const commit=()=>parent.postMessage({type:'cd-write',data},'https://host.atom-cd.test');
 return Object.freeze({
   get:key=>Object.hasOwn(data,key)?structuredClone(data[key]):null,
   set:(key,value)=>{Object.defineProperty(data,key,{configurable:true,writable:true,enumerable:true,value:JSON.parse(JSON.stringify(value))});commit()},
   remove:key=>{delete data[key];commit()},
   keys:()=>Object.keys(data)
 });
}
/** @param {Arm} arm @param {string} id @param {string} project @param {string} [mode] */
async function mount(arm,id,project,mode='normal'){
 const code=await source(arm,id);
 const origin='https://'+arm.toLowerCase()+'-'+project+'.atom-cd.test';
 const key=arm+':'+project;
 const snapshot=await p.evaluate(k=>localStorage.getItem(k)||'{}',key);
 const withStore=arm==='D'&&mode==='normal';
 const setup=withStore?'window.__snapshot='+JSON.stringify(JSON.parse(snapshot))+';const store=('+adapter.toString()+')();delete window.__snapshot;':
 mode==='portable'?'const store={get:k=>JSON.parse(localStorage.getItem(k)),set:(k,v)=>localStorage.setItem(k,JSON.stringify(v)),remove:k=>localStorage.removeItem(k),keys:()=>Object.keys(localStorage)};':'';
 const src=setup+'\n(function(root'+(withStore||mode==='portable'?',store':'')+'){"use strict";\n'+code+'\n})(document.getElementById("app")'+(withStore||mode==='portable'?',store':'')+');';
 bodies.clear();
 bodies.set(origin+'/', '<!doctype html><meta charset=utf-8><main id="app"></main><script>'+src.replace(/<\/script/gi,'<\\/script')+'</script>');
 await p.evaluate(({origin,key,withStore,forms})=>{
   if(window.__cleanup)window.__cleanup();
   const iframe=document.createElement('iframe');
   iframe.width='820';iframe.height='520';
   iframe.setAttribute('sandbox','allow-scripts allow-same-origin'+(forms?' allow-forms':''));
   const save=e=>{
     if(!withStore||e.source!==iframe.contentWindow||e.origin!==origin||e.data?.type!=='cd-write')return;
     const s=JSON.stringify(e.data.data);
     if(s.length>50000)throw Error('oversize');
     localStorage.setItem(key,s);
   };
   window.addEventListener('message',save);
   window.__cleanup=()=>window.removeEventListener('message',save);
   iframe.src=origin+'/';document.body.replaceChildren(iframe);
 },{origin,key,withStore,forms});
 const f=p.frameLocator('iframe');
 await f.locator('#app').waitFor({state:'attached'});
 await f.locator('#app').evaluate(()=>document.readyState);
 return f;
}
/** @param {Frame} f @param {string} title @param {string} [category] */
async function add(f,title,category){
 await f.locator('#title').fill(title);
 if(category)await f.locator('#category').fill(category);
 await f.locator('#add').click();
 await f.locator('li').filter({hasText:title}).first().waitFor();
}
/** @param {Frame} f @param {string} title */
function row(f,title){return f.locator('li').filter({hasText:title})}
/** @param {Frame} f Read the visible list, independently of storage layout. */
async function snapshot(f){
 return f.locator('li').evaluateAll(nodes=>nodes.map(li=>({text:li.innerText,done:li.querySelector('input[type=checkbox]')?.checked})));
}
/** @param {Frame} f @param {Arm} arm @param {string} project */
async function verifyBackend(f,arm,project){
 const local=await f.locator('#app').evaluate(()=>Object.keys(localStorage).length);
 const host=await p.evaluate(k=>localStorage.getItem(k),arm+':'+project);
 if(arm==='C'){assert.ok(local>0);assert.equal(host,null)}
 else {assert.equal(local,0);assert.ok(host)}
}
/** @param {Frame} f @param {string} type */
async function numeric(f,type){
 const fields=type==='split'?['amount','people']:['q1','q2','q3'];
 for(const id of fields)assert.equal(await f.locator('input#'+id).getAttribute('type'),'number');
 if(type==='split'){
  await f.locator('#amount').fill('120');
  for(const [n,v] of [['3','40.00'],['4','30.00'],['0','人数无效']]){
    await f.locator('#people').fill(n);await f.locator('#calc').click();
    assert.equal((await f.locator('div#result').innerText()).trim(),v);
  }
 }else{
  for(const correct of [false,true]){
   for(const n of [1,2,3])await f.locator('#q'+n).fill(String(!correct&&n===3?0:n*2));
   await f.locator('#submit').click();
   assert.equal((await f.locator('div#score').innerText()).trim(),correct?'3/3':'2/3');
   await f.locator('#reset').click();
   assert.equal((await f.locator('div#score').innerText()).trim(),'');
   for(const n of [1,2,3])assert.equal(await f.locator('#q'+n).inputValue(),'');
  }
 }
 return {numericInputs:fields.length};
}
/** @param {Arm} arm @param {string} id @param {string} [mode] */
async function basicTodo(arm,id,mode='normal'){
 const project=id+'-'+mode;
 let f=await mount(arm,id,project,mode);
 await add(f,'买牛奶');await add(f,'取快递');
 await row(f,'买牛奶').locator('input').check();
 await row(f,'取快递').locator('button').click();
 assert.equal(await f.locator('li').count(),1);
 if(mode==='normal')await verifyBackend(f,arm,project);
 f=await mount(arm,id,project,mode);
 assert.equal(await f.locator('li').count(),1);
 await row(f,'买牛奶').locator('input').uncheck();
 await row(f,'买牛奶').locator('input').check();
 f=await mount(arm,id,project,mode);
 assert.equal(await row(f,'买牛奶').locator('input').isChecked(),true);
 await add(f,'买牛奶');
 await f.locator('li button').last().click();
 f=await mount(arm,id,project,mode);
 assert.equal(await f.locator('li').count(),1);
 assert.ok(await f.locator('li input[type=checkbox]').isChecked());
 return snapshot(f);
}
/** @param {Arm} arm @param {string} name @param {()=>Promise<unknown>} test @param {boolean} [optional] */
async function check(arm,name,test,optional=false){
 errors.length=0;
 const count=blocked.length;
 try{
   const result=await test();
   assert.deepEqual(errors,[]);assert.equal(blocked.length,count);
   rows.push({arm,name,pass:true,result});
 }catch(e){
   rows.push({arm,name,pass:false,reason:String(e).slice(0,450),errors:[...errors]});
   if(!optional)process.exitCode=1;
 }
 console.log(JSON.stringify(rows.at(-1)));
}
/** Validate sequential edits using only the application UI, never seeding storage.
 * @param {Arm} arm */
async function chain(arm){
 const key='chain';
 let f=await mount(arm,'todo1',key);
 await add(f,'买牛奶');
 await row(f,'买牛奶').locator('input').check();
 f=await mount(arm,'todo1-edit1',key);
 assert.equal(await row(f,'买牛奶').locator('input').isChecked(),true);
 await add(f,'取快递','生活');
 assert.match(await row(f,'取快递').innerText(),/生活/);
 f=await mount(arm,'todo1-edit2',key);
 assert.match(await row(f,'取快递').innerText(),/生活/);
 await f.locator('#only').check();
 assert.equal(await f.locator('li').count(),1);
 assert.equal(await row(f,'取快递').count(),1);
 await f.locator('#only').uncheck();
 f=await mount(arm,'todo1-edit3',key);
 assert.equal((await f.locator('span#count').innerText()).trim(),'1');
 await add(f,'买咖啡','饮食');
 assert.equal((await f.locator('span#count').innerText()).trim(),'2');
 assert.equal(await row(f,'买牛奶').locator('input').isChecked(),true);
 await verifyBackend(f,arm,key);
 const before=await snapshot(f);
 await p.evaluate(a=>localStorage.setItem(a+':versions',JSON.stringify(['todo1-edit2','todo1-edit3'])),arm);
 await ctx.close();({ctx,p}=await launch());
 const versions=await p.evaluate(a=>JSON.parse(localStorage.getItem(a+':versions')||'[]'),arm);
 f=await mount(arm,versions.pop(),key);
 assert.deepEqual(await snapshot(f),before);
 assert.equal((await f.locator('#count').innerText()).trim(),'2');
 await f.locator('#only').check();
 assert.equal(await f.locator('li').count(),2);
 await f.locator('#only').uncheck();
 f=await mount(arm,versions.pop(),key);
 assert.equal(await f.locator('#count').count(),0);
 assert.equal(await f.locator('li').count(),3);
 assert.equal(await row(f,'买牛奶').locator('input').isChecked(),true);
 assert.match(await row(f,'取快递').innerText(),/生活/);
 assert.match(await row(f,'买咖啡').innerText(),/饮食/);
 await f.locator('#only').check();
 assert.equal(await f.locator('li').count(),2);
 return {before,restarted:true,undoVisible:await snapshot(f)};
}
/** Reproduce the previous wrong-row deletion and exercise matching names on reload.
 * @param {Arm} arm @param {number} iteration */
async function filtered(arm,iteration){
 const id='todo1-edit'+iteration,key='filtered'+iteration;
 let f=await mount(arm,id,key);
 await add(f,'买牛奶','早餐');
 await row(f,'买牛奶').locator('input').check();
 await add(f,'取快递','生活');
 await f.locator('#only').check();
 assert.equal(await f.locator('li').count(),1);
 await row(f,'取快递').locator('button').click();
 f=await mount(arm,id,key);
 const after=await snapshot(f);
 assert.equal(after.length,1);assert.match(after[0].text,/买牛奶/);assert.equal(after[0].done,true);
 await add(f,'买牛奶','晚餐');
 await f.locator('#only').check();
 await row(f,'晚餐').locator('button').click();
 f=await mount(arm,id,key);
 assert.equal(await f.locator('li').count(),1);
 assert.match(await f.locator('li').innerText(),/早餐/);
 assert.equal(await f.locator('li input').isChecked(),true);
 if(iteration===3)assert.equal((await f.locator('#count').innerText()).trim(),'0');
 await add(f,'取快递','生活');
 await f.locator('#only').check();
 await row(f,'取快递').locator('input').click();
 f=await mount(arm,id,key);
 const changed=await snapshot(f);
 assert.equal(changed.length,2);assert.ok(changed.every(x=>x.done));
 return {after,duplicateDelete:true,changed};
}
/** A fresh origin has no records, cannot access the host and must not share writes.
 * @param {Arm} arm */
async function isolation(arm){
 let f=await mount(arm,'todo1','pa');await add(f,'项目A');
 const restrictions=await f.locator('#app').evaluate(async()=>{
  const result=[];
  for(const op of [()=>parent.document.title,()=>fetch('https://blocked.invalid/test')]){
   try{await op();result.push('allowed')}catch(e){result.push(e.name)}
  }
  return result;
 });
 assert.deepEqual(restrictions,['SecurityError','TypeError']);
 f=await mount(arm,'todo1','pb');
 assert.equal(await f.locator('li').count(),0);await add(f,'项目B');
 f=await mount(arm,'todo1','pa');
 assert.equal(await f.locator('li').count(),1);assert.match(await f.locator('li').innerText(),/项目A/);
 return {restrictions,separateProjects:true};
}
try{
 for(const arm of /** @type {const} */ (['C','D'])){
  for(const kind of partial?['todo']:['todo','split','quiz'])for(let n=1;n<=(partial?1:3);n++){
    const id=kind+n;
    await check(arm,id,async()=>kind==='todo'?basicTodo(arm,id):numeric(await mount(arm,id,id),kind));
  }
  await check(arm,'isolation',()=>isolation(arm));
  if(!partial){
    await check(arm,'three-edits-restart-undo',()=>chain(arm));
    for(const i of [2,3])await check(arm,'filtered-delete-'+i,()=>filtered(arm,i));
    await check(arm,'no-platform',()=>basicTodo(arm,'todo1','standalone'),arm==='D');
    if(arm==='D')await check(arm,'portable-adapter',()=>basicTodo(arm,'todo1','portable'));
  }
 }
}finally{
 await ctx.close();
 await writeFile(new URL(partial?'./pair.json':forms?'./browser-forms.json':'./browser.json',import.meta.url),JSON.stringify({version,forms,rows,blocked},null,2));
}
