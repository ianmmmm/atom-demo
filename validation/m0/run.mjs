// @ts-check
import {serve} from './site.mjs';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PW_CORE||join(homedir(),'.npm/_npx/c61c9351a0dbcfa7/node_modules/playwright-core'));
const binary=process.env.CHROME_BIN||join(homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell');
const profile=await mkdtemp(join(tmpdir(),'atom-m0-'));
const site=await serve();
const originalMode=process.argv.includes('--native');
const url='https://desk.localhost:'+site.port+'/'+(originalMode?'#native':process.argv.includes('--switch-only')?'#switch-only':'');
/** @typedef {import('playwright-core').Page} Page */
/** @typedef {{id:string,slot:string,version:string,rev:number,previous:string|null,deleted:boolean}} Head */
/** @typedef {string[][]} Entries */
/** @type {import('node:child_process').ChildProcess} */
let child;
/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Page} */
let page;
const evidence={started:new Date().toISOString(),browser:'',hashes:site.hashes,results:[],interrupts:[],transport:{}};
const output=new URL(originalMode?'./native-control.json':process.argv.includes('--handoff')?'./handoff.json':'./results.json',import.meta.url);
/** Start only an isolated child browser with a randomly allocated debugging port. */
async function start(){
 child=spawn(binary,['--user-data-dir='+profile,'--remote-debugging-port=0','--remote-debugging-address=127.0.0.1',
  '--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync','--no-proxy-server',
  '--host-resolver-rules=MAP desk.localhost 127.0.0.1, MAP *.preview.localhost 127.0.0.1, MAP sink.localhost 127.0.0.1, MAP * ~NOTFOUND',
  '--ignore-certificate-errors-spki-list='+site.pin,'about:blank'],{env:{HOME:profile,PATH:'/usr/bin:/bin',TMPDIR:tmpdir()},stdio:['ignore','ignore','pipe']});
 const ws=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('browser start timeout')),15000);
  child.once('error',reject);
  child.once('exit',(code,signal)=>{clearTimeout(timer);reject(Error('browser closed '+code+' '+signal))});
  child.stderr.on('data',chunk=>{
   const match=String(chunk).match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/);
   if(match){clearTimeout(timer);resolve(match[1])}
  });
 });
 browser=await chromium.connectOverCDP(ws);
 evidence.browser=browser.version();
 const context=browser.contexts()[0];
 context.setDefaultTimeout(6500);
 page=await context.newPage();
 page.on('pageerror',err=>console.error('desk page error:',err.message.slice(0,100)));
 await page.goto(url);
 assert.equal(await page.evaluate(()=>window.isSecureContext&&Boolean(window.m0)),true);
}
/** Stop only the browser created by this test. No process lookup or shared profile. */
async function stop(hard=false){
 if(!child||child.exitCode!==null||child.signalCode!==null)return;
 const current=child;
 const exit=once(current,'exit');
 const timeout=setTimeout(()=>current.kill('SIGKILL'),4000);
 try{
  if(hard)assert.ok(current.kill('SIGKILL'));
  else if(browser?.isConnected()){
   const control=await browser.newBrowserCDPSession();
   await control.send('Browser.close');
  }
  else current.kill('SIGTERM');
  const [code,signal]=await exit;
  if(hard)assert.equal(signal,'SIGKILL');
  else assert.equal(code,0);
  evidence.interrupts.push({hard,code,signal});
 }finally{clearTimeout(timeout)}
}
/** @param {string} id @param {Page} [p] @returns {Promise<Head|string>} */
const resume=(id,p=page)=>p.evaluate(id=>window.m0.resume(id),id);
/** @param {string} id @returns {Promise<Head>} */
const head=id=>page.evaluate(id=>window.m0.getHead(id),id);
/** @param {string} id @param {string} slot @returns {Promise<Entries>} */
const read=(id,slot)=>page.evaluate(([id,s])=>window.m0.read(id,s),[id,slot]);
/** @param {string} version @param {number} rev @param {string} [cut] */
const change=(version,rev,cut='')=>page.evaluate(({version,rev,cut})=>window.m0.change('one',version,rev,cut),{version,rev,cut});
/** @param {Entries} values */
const hash=values=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
/** @param {Entries} expected Wait for the host's durable write acknowledgement. */
async function acknowledged(expected){
 await page.waitForFunction(async snapshot=>{
  const h=await window.m0.getHead('one');
  return JSON.stringify(h.mirror)===JSON.stringify(snapshot);
 },expected,{timeout:3000});
}
/** @param {Page} [p] */
const app=(p=page)=>p.frameLocator('#runtime iframe:not([hidden])');
/** @param {string} title @param {string} category @param {Page} [p] */
async function add(title,category,p=page){
 const f=app(p);
 await f.locator('#title').fill(title);
 if(category)await f.locator('#category').fill(category);
 await f.locator('#add').click();
 await f.locator('li').filter({hasText:title}).first().waitFor();
}
/** @param {string} name @param {()=>Promise<unknown>} test */
async function step(name,test){
 const start=performance.now();
 try{
  const result=await test();
  const entry={name,passed:true,ms:Math.round(performance.now()-start),result};
  evidence.results.push(entry);console.log(JSON.stringify(entry));
 }catch(e){
  evidence.results.push({name,passed:false,error:String(e).slice(0,800)});
  throw e;
 }
}
/** @param {number} n @param {boolean} count */
async function checkUI(n,count){
 const f=app();
 assert.equal(await f.locator('li').count(),n);
 assert.equal(await f.locator('li').filter({hasText:'买牛奶'}).locator('input').isChecked(),true);
 assert.match(await f.locator('li').filter({hasText:'取快递'}).innerText(),/生活/);
 assert.equal(await f.locator('#count').count(),Number(count));
 if(count)assert.equal(await f.locator('#count').innerText(),String(n-1));
 if(n===3)assert.match(await f.locator('li').filter({hasText:'买咖啡'}).innerText(),/饮食/);
}
/** @param {string} cut @param {number} rev @param {Entries} original */
async function crash(cut,rev,original){
 const mark=await change('v2',rev,cut);
 await stop(true);
 assert.equal(mark.cut,cut);
 await start();
 const saved=await head('one');
 assert.deepEqual(saved,originalMode?mark.head:{...mark.head,checkpoint:original});
 const active=await read('one',saved.slot);
 const backup=await read('one',saved.slot==='a'?'b':'a');
 if(originalMode)assert.deepEqual(active,original);
 else assert.deepEqual(saved.checkpoint,original);
 await resume('one');
 const recovered=await read('one',saved.slot);
 assert.deepEqual(recovered,original);
 assert.ok(!(await head('one')).checkpoint);
 await checkUI(JSON.parse(original[0][1]).length,cut==='after');
 assert.deepEqual(await read('one',saved.slot==='a'?'b':'a'),[]);
 return {cut,version:saved.version,rev:saved.rev,slot:saved.slot,rawMatch:hash(active)===hash(original),recoveredHash:hash(recovered),expectedHash:hash(original),otherKeysAtRestart:backup.length,otherCleared:true};
}
/** Run ordered M0 scenarios. Abort on the first violated data invariant. */
async function suite(){
 await start();
 await resume('one');
 await add('买牛奶','早餐');
 await app().locator('li input').first().check();
 await add('取快递','生活');
 const initial=await read('one','a');
 assert.equal(JSON.parse(initial.find(([k])=>k==='todos')[1]).length,2);
 await checkUI(2,false);
 const second=await page.context().newPage();await second.goto(url);
 await resume('two',second);await add('项目二','独立',second);
 const other=await read('two','a');
 await step('same-key-project-isolation',async()=>{
  assert.equal(initial[0][0],other[0][0]);assert.notEqual(hash(initial),hash(other));
  assert.deepEqual(await read('one','a'),initial);
  assert.equal(await app(second).locator('li').count(),1);
  return {key:initial[0][0],one:hash(initial),two:hash(other)};
 });
 await step('writer-lock',async()=>{
  const tab=await page.context().newPage();await tab.goto(url);
  try{assert.equal(await resume('one',tab),'locked')}finally{await tab.close()}
  return 'locked';
 });
 await step('normal-restart',async()=>{
  await stop();await start();
  assert.deepEqual(await read('one','a'),initial);
  assert.deepEqual(await read('two','a'),other);
  await resume('one');await checkUI(2,false);
  return {one:hash(initial),two:hash(other)};
 });
 for(const [id,reason] of [['clear-error','fixture-after-clear'],['clear-silent','startup wrote data'],['slow','startup timeout']]){
  await step(id,async()=>{
   await assert.rejects(change(id,0),new RegExp(reason));
   assert.deepEqual(await read('one','a'),initial);assert.deepEqual(await read('one','b'),[]);
   assert.equal((await head('one')).rev,0);
   await checkUI(2,false);
   return {rejected:reason,currentHash:hash(initial)};
  });
 }
 await step('stale-during-commit',async()=>{
  await assert.rejects(change('v2',0,'conflict'),/stale revision/);
  const h=await head('one');assert.equal(h.rev,1);assert.equal(h.version,'v1');
  assert.deepEqual(await read('one','a'),initial);
  return h;
 });
 if(!originalMode){
  await step('crash-before-fresh',async()=>{
   await add('买咖啡','饮食');
   const fresh=await read('one','a');
   const recovered=await crash('before',1,fresh);
   await app().locator('li').filter({hasText:'买咖啡'}).locator('button').click();
   assert.deepEqual(await read('one','a'),initial);
   return recovered;
  });
 }
 await step('crash-before',()=>crash('before',1,initial));
 if(process.argv.includes('--handoff')){
  await step('crash-after-handoff',async()=>{
   const v=await change('v2',1);
   await stop(true);await start();
   assert.equal((await head('one')).rev,v.rev);
   const raw=await read('one','b');
   await resume('one');
   assert.deepEqual(await read('one','b'),initial);
   await checkUI(2,true);
   return {rawMatch:hash(raw)===hash(initial),expected:hash(initial),preservedAlternative:!!(await head('one')).alternative};
  });
  await step('crash-after-add-ack',async()=>{
   await add('买咖啡','饮食');
   const latest=await read('one','b');await acknowledged(latest);
   await stop(true);await start();await resume('one');
   assert.deepEqual(await read('one','b'),latest);
   await checkUI(3,true);
   return {records:3,hash:hash(latest)};
  });
  await step('crash-after-delete-ack',async()=>{
   await app().locator('li').filter({hasText:'买咖啡'}).locator('button').click();
   await acknowledged(initial);
   await stop(true);await start();await resume('one');
   assert.deepEqual(await read('one','b'),initial);
   await checkUI(2,true);
   return {records:2,hash:hash(initial)};
  });
  return;
 }
 await step('crash-after',()=>crash('after',1,initial));
 await step('undo-current-data',async()=>{
   await add('买咖啡','饮食');await checkUI(3,true);
   const latest=await read('one','b');
   const h=await change('undo',2);
   assert.equal(h.previous,null);assert.equal(h.version,'v1');
   await checkUI(3,false);
   assert.deepEqual(await read('one','a'),latest);assert.deepEqual(await read('one','b'),[]);
   await assert.rejects(change('undo',3),/nothing to undo/);
   await stop();await start();await resume('one');await checkUI(3,false);
   assert.deepEqual(await read('one','a'),latest);
   return {h,keys:latest.length,records:3,hash:hash(latest)};
 });
 await step('security-probes',async()=>{
   const probe=await app().locator('#app').evaluate(async (el,port)=>{
    const sink='https://sink.localhost:'+port+'/test';
    const result=[];
    for(const op of [()=>parent.document.title,()=>fetch(sink)]){
     try{await op();result.push('allowed')}catch(e){result.push(e.name)}
    }
    const form=document.createElement('form');form.action=sink;el.appendChild(form);form.submit();
    location.assign(sink);
    return result;
   },site.port);
   await new Promise(resolve=>setTimeout(resolve,300));
   assert.deepEqual(probe,['SecurityError','TypeError']);assert.equal(site.stats.sink,0);
   assert.equal(page.url(),url);
   return {probe,localSinkHits:site.stats.sink};
 });
 await step('form-event',async()=>{
   await change('form',3);
   const f=app();
   await f.locator('#title').fill('表单新增');await f.locator('#add').click();
   assert.equal(await f.locator('li').count(),4);
   return {count:4};
 });
 await step('deletion-recovery',async()=>{
   assert.equal(await page.evaluate(()=>window.m0.discard('one',true)),'pending');
   await stop(true);await start();
   assert.equal(await resume('one'),'deleted');
   assert.deepEqual(await read('one','a'),[]);assert.deepEqual(await read('one','b'),[]);
   await assert.rejects(change('v1',4),/stale revision/);
   assert.deepEqual(await read('two','a'),other);
   return {deleted:true,otherProjectHash:hash(other)};
 });
}
try{await suite()}catch(e){console.error(e);process.exitCode=1}
finally{
 await stop().catch(e=>{console.error(e.message);process.exitCode=1});
 site.server.close();site.server.closeAllConnections();
 evidence.transport={loopback:true,port:site.port,hosts:[...site.stats.hosts],requests:site.stats.hits,sink:site.stats.sink};
 await writeFile(output,JSON.stringify(evidence,null,2));
}
