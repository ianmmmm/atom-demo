// @ts-check
import {createRequire} from 'node:module';
import {readFile, writeFile, mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PW_CORE || 'playwright-core');
const dir=fileURLToPath(new URL(process.argv.includes('--revised')?'./results/revised/':'./results/',import.meta.url));
const profile=await mkdtemp(join(tmpdir(),'atom-validation-'));
const url='http://atom-validation.test/';
/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('playwright-core').FrameLocator} Frame */
/** @type {string[]} */
const blocked=[], errors=[];
/** Start a fresh browser process retaining only this experiment's profile. */
async function launch(){
 const ctx=await chromium.launchPersistentContext(profile,{
   executablePath:process.env.CHROME_BIN,chromiumSandbox:true,headless:true,serviceWorkers:'block',
   env:{HOME:profile,TMPDIR:tmpdir(),PATH:'/usr/bin:/bin'},args:['--disable-background-networking','--disable-sync','--disable-extensions']
 });
 ctx.setDefaultTimeout(1300);
 await ctx.route('**/*',async route=>{
   const r=route.request();
   if(r.url()===url && r.isNavigationRequest() && !r.frame().parentFrame())return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset=utf-8><title>Validation</title>'});
   blocked.push(r.url());await route.abort();
 });
 const p=ctx.pages()[0]||await ctx.newPage();
 p.on('pageerror',err=>errors.push(err.message.slice(0,180)));
 await p.goto(url);
 return {ctx,p};
}
let {ctx,p}=await launch();
const version=await p.evaluate(()=>navigator.userAgent);
/** @param {string} id Read an unmodified model response. */
async function source(id){
 const selected=id.startsWith('edit')&&process.argv.includes('--fix'+id.at(-1))?'fix'+id.at(-1):id;
 const raw=JSON.parse(await readFile(dir+selected+'.json','utf8'));
 if(raw.error)throw Error(raw.error);
 return String(raw.code);
}
/** @param {string} key Read a host-owned project snapshot. */
async function state(key){return p.evaluate(k=>JSON.parse(localStorage.getItem(k)||'[]'),key)}
/** Mount output in an opaque frame. Bind writes to a host-chosen key, never a child-supplied project id.
 * @param {string} code @param {string} key @returns {Promise<Frame>} */
async function mount(code,key){
 errors.length=0;
 await p.goto(url);
 await p.evaluate(({code,key})=>{
   const data=localStorage.getItem(key)||'[]';
   const iframe=document.createElement('iframe');
   iframe.width='760'; iframe.height='480';
   iframe.setAttribute('sandbox','allow-scripts');
   window.addEventListener('message',e=>{
     if(e.source!==iframe.contentWindow||e.origin!=='null'||e.data?.kind!=='save')return;
     const rows=e.data.items;
     if(!Array.isArray(rows)||rows.length>100||!rows.every(r=>typeof r?.text==='string'&&typeof r.done==='boolean'))return;
     const json=JSON.stringify(rows);
     if(json.length<=20000)localStorage.setItem(key,json);
   });
   const script='(function(root,initial,save){"use strict";\n'+code+'\n})(document.getElementById("app"),'+data+',items=>parent.postMessage({kind:"save",items},"http://atom-validation.test"))';
   iframe.srcdoc='<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'"><main id="app"></main><script>'+script.replace(/<\\?\/script/gi,'<\\/script')+'</script>';
   document.body.appendChild(iframe);
 },{code,key});
 const f=p.frameLocator('iframe');
 await f.locator('#app').waitFor({state:'attached'});
 return f;
}
/** @param {Frame} f @param {string} title @param {string} [category] */
async function add(f,title,category){
 await f.locator('#title').fill(title);
 if(category)await f.locator('#category').fill(category);
 await f.locator('#add').click();
 await f.locator('li').filter({hasText:title}).first().waitFor();
}
/** @param {Frame} f */
async function split(f){
 await f.locator('#amount').fill('120');
 for(const [n,res] of [['3','40.00'],['4','30.00'],['0','人数无效']]){
 await f.locator('#people').fill(n);await f.locator('#calc').click();assert.equal((await f.locator('#result').innerText()).trim(),res);
 }
}
/** @param {Frame} f */
async function quiz(f){
 for(const round of [1,2]){
 for(const i of [1,2,3])await f.locator('#q'+i).fill(String(i===3&&round===1?0:i*2));
 await f.locator('#submit').click();assert.equal((await f.locator('#score').innerText()).trim(),round===1?'2/3':'3/3');
 await f.locator('#reset').click();assert.equal((await f.locator('#score').innerText()).trim(),'');
 for(const i of [1,2,3])assert.equal(await f.locator('#q'+i).inputValue(),'');
 }
}
/** @param {Frame} f @param {string} key @param {string} code */
async function todo(f,key,code){
 await add(f,'买牛奶');await add(f,'取快递');
 await f.locator('li input[type=checkbox]').first().check();
 await f.locator('li button').last().click();
 await p.waitForFunction(k=>JSON.parse(localStorage.getItem(k)||'[]').length===1,key);
 let restored=await mount(code,key);
 assert.equal(await restored.locator('li').count(),1);
 assert.match(await restored.locator('li').innerText(),/买牛奶/);
 assert.equal(await restored.locator('li input[type=checkbox]').isChecked(),true);
 await restored.locator('li input[type=checkbox]').uncheck();
 await p.waitForFunction(k=>JSON.parse(localStorage.getItem(k)||'[]')[0]?.done===false,key);
}
/** @type {Array<Record<string,unknown>>} */
const rows=[];
/** @param {string} name @param {()=>Promise<unknown>} test */
async function check(name,test){
 errors.length=0;
 try{const result=await test();if(errors.length)throw Error(errors.join(', '));rows.push({name,pass:true,result});}
 catch(e){rows.push({name,pass:false,reason:String(e).slice(0,340),errors:[...errors]});process.exitCode=1}
 console.log(JSON.stringify(rows.at(-1)));
 return rows.at(-1)?.pass;
}
/** Exercise frame restrictions and relaunch Chromium against the same temporary profile. */
async function boundary(){
 const fixture=`root.innerHTML='<input id="title"><button id="add">add</button><ul></ul><pre></pre>';
 const draw=()=>{root.querySelector('ul').replaceChildren(...initial.map(r=>{let el=document.createElement('li');el.textContent=r.text;return el}))};
 draw();root.querySelector('button').onclick=()=>{initial.push({text:root.querySelector('input').value,done:false});save(initial);draw()};
 (async()=>{let results=[];for(let test of [()=>parent.document.title,()=>localStorage.length,()=>fetch("https://blocked.invalid/check")]){
 try{await test();results.push('allowed')}catch(e){results.push(e.name)}}
 root.querySelector('pre').textContent=results.join(',')})();`;
 const k='fixture-A';
 const f=await mount(fixture,k);
 await add(f,'仅项目A');
 await f.getByText('SecurityError,SecurityError,TypeError',{exact:true}).waitFor();
 assert.equal(blocked.length,0,'network request reached route instead of CSP');
 await p.waitForFunction(k=>!!localStorage.getItem(k),k);
 const b=await mount(fixture,'fixture-B');assert.equal(await b.locator('li').count(),0);await add(b,'仅项目B');
 await p.waitForFunction(()=>!!localStorage.getItem('fixture-B'));
 await ctx.close();({ctx,p}=await launch());
 const restored=await mount(fixture,k);
 assert.equal(await restored.locator('li').innerText(),'仅项目A');
 assert.equal((await state('fixture-B'))[0].text,'仅项目B');
 return {parent:'blocked',directStorage:'blocked',fetch:'blocked',relaunch:true,independentProjects:2};
}
/** @param {string} key @param {number} n Wait for asynchronous postMessage persistence. */
async function stored(key,n){
 await p.waitForFunction(([k,count])=>JSON.parse(localStorage.getItem(k)||'[]').length===count,[key,n]);
 return state(key);
}
/** @param {Frame} f @param {number} n Check visible and persistent application behavior. */
async function expectList(f,n){
 assert.equal(await f.locator('li').count(),n);
 const milk=f.locator('li').filter({hasText:'买牛奶'});
 assert.equal(await milk.locator('input[type=checkbox]').isChecked(),true);
 if(n>1)assert.match(await f.locator('li').filter({hasText:'取快递'}).innerText(),/生活/);
}
/** Test the actual cumulative output, re-open in another process and undo only the code. */
async function pipeline(){
 const key='live';
 const start=await source('todo1');
 let f=await mount(start,key);
 await add(f,'买牛奶');
 await f.locator('li input[type=checkbox]').first().check();
 await p.waitForFunction(k=>JSON.parse(localStorage.getItem(k)||'[]')[0]?.done===true,key);
 await p.evaluate(s=>localStorage.setItem('current',s),start);
 for(let i=1;i<=3;i++){
   const code=await source('edit'+i);
   const candidate='staging-'+i;
   await p.evaluate(([from,to])=>localStorage.setItem(to,localStorage.getItem(from)||'[]'),[key,candidate]);
   f=await mount(code,candidate);
   await expectList(f,i===1?1:2);
   if(i===1){
     await add(f,'取快递','生活');
     assert.equal((await stored(candidate,2))[1].category,'生活');
   }else{
     await f.locator('#only').check();
     assert.equal(await f.locator('li').count(),1);
     assert.match(await f.locator('li').innerText(),/取快递/);
     await f.locator('#only').uncheck();
   }
   await expectList(f,2);
   if(i===3){
     assert.equal((await f.locator('#count').innerText()).trim(),'1');
     await add(f,'买咖啡','饮食');
     assert.equal((await stored(candidate,3))[2].category,'饮食');
     assert.equal((await f.locator('#count').innerText()).trim(),'2');
   }
   assert.deepEqual(errors,[]);
   await p.evaluate(([from,to,src])=>{
     localStorage.setItem('previous',localStorage.getItem('current')||'');
     localStorage.setItem('current',src);
     localStorage.setItem(to,localStorage.getItem(from)||'[]');
   },[candidate,key,code]);
   rows.push({name:'edit'+i,usedRepair:process.argv.includes('--fix'+i),pass:true,snapshot:await state(key)});
 }
 const snapshot=await state(key);
 await ctx.close();({ctx,p}=await launch());
 const current=await p.evaluate(()=>localStorage.getItem('current')||'');
 assert.equal(current,await source('edit3'));
 f=await mount(current,key);
 await expectList(f,3);
 assert.equal((await f.locator('#count').innerText()).trim(),'2');
 const undo=await p.evaluate(()=>{
   const src=localStorage.getItem('previous')||'';
   localStorage.setItem('current',src);
   localStorage.removeItem('previous');
   return src;
 });
 assert.equal(undo,await source('edit2'));
 f=await mount(undo,key);
 await expectList(f,3);
 assert.equal(await f.locator('#count').count(),0);
 await f.locator('#only').check();
 assert.equal(await f.locator('li').count(),2);
 assert.deepEqual(await state(key),snapshot);
 return {restarted:true,undo:true,snapshot};
}
/** Inspect rejected changes on copies. Does not count as end-to-end acceptance. */
async function diagnostics(){
 const key='diagnostic';
 const start=await source('todo1');
 let f=await mount(start,key);
 await add(f,'买牛奶');await f.locator('li input[type=checkbox]').first().check();
 await p.waitForFunction(k=>JSON.parse(localStorage.getItem(k)||'[]')[0]?.done===true,key);
 const v1=await source('edit1');
 f=await mount(v1,key);await add(f,'取快递','生活');
 const entries=await stored(key,2);
 await check('category-storage',async()=>{assert.equal(entries[1].category,'生活');return entries});
 await check('category-render',async()=>expectList(f,2));
 const v2=await source('edit2');
 await check('filtered-delete',async()=>{
   const copy='delete-test';
   await p.evaluate(([k,copy])=>localStorage.setItem(copy,localStorage.getItem(k)||'[]'),[key,copy]);
   f=await mount(v2,copy);await f.locator('#only').check();
   assert.equal(await f.locator('li').count(),1);
   assert.match(await f.locator('li').innerText(),/取快递/);
   await f.locator('li button').click();
   const left=await stored(copy,1);
   assert.deepEqual(left,[entries[0]]);
   return left;
 });
 await check('rejected-copy-did-not-affect-original',async()=>{
   assert.deepEqual(await state(key),entries);return entries;
 });
 await check('count-and-reload',async()=>{
   const v3=await source('edit3');
   f=await mount(v3,key);
   assert.equal((await f.locator('#count').innerText()).trim(),'1');
   await add(f,'买咖啡','饮食');
   await stored(key,3);
   assert.equal((await f.locator('#count').innerText()).trim(),'2');
   await p.evaluate(([before,now])=>{
     localStorage.setItem('old',before);localStorage.setItem('active',now);
   },[v2,v3]);
   await ctx.close();({ctx,p}=await launch());
   const current=await p.evaluate(()=>localStorage.getItem('active')||'');
   assert.equal(current,v3);
   f=await mount(current,key);
   assert.equal((await f.locator('#count').innerText()).trim(),'2');
   assert.equal(await f.locator('li').count(),3);
   return state(key);
 });
 await check('host-code-only-undo',async()=>{
   const saved=await state(key);
   assert.equal(saved.length,3);
   const old=await p.evaluate(()=>{
     const before=localStorage.getItem('old')||'';
     localStorage.setItem('active',before);return before;
   });
   assert.equal(old,v2);f=await mount(old,key);
   assert.equal(await f.locator('#count').count(),0);
   assert.equal(await f.locator('li').count(),3);
   await f.locator('#only').check();
   assert.equal(await f.locator('li').count(),2);
   assert.deepEqual(await state(key),saved);return saved;
 });
}
const mode=process.argv[2]||'base';
try{
 if(!['base','probe','iterate'].includes(mode))throw Error('Unknown mode');
 if(mode==='iterate'){
   await check('iteration-and-undo',pipeline);
   await diagnostics();
 }
 if(mode==='base'||mode==='probe')await check('controlled-boundary',boundary);
 if(mode==='base'){
 for(const type of ['todo','split','quiz'])for(let i=1;i<=3;i++){
 const id=type+i;
 await check(id,async()=>{
 const code=await source(id);const f=await mount(code,id);
 if(type==='todo')await todo(f,id,code);else if(type==='split')await split(f);else await quiz(f);
 if(type!=='todo'){
  const fields=type==='split'?['amount','people']:['q1','q2','q3'];
  const inputTypes=await Promise.all(fields.map(x=>f.locator('#'+x).evaluate(el=>el.getAttribute('type')||'text')));
  return {inputTypes,numericControls:inputTypes.every(t=>t==='number')};
 }
 });
 }
 }
}finally{
 await ctx.close();
 await writeFile(dir+mode+'-browser.json',JSON.stringify({version,arguments:process.argv.slice(2),rows,blocked},null,2));
}
