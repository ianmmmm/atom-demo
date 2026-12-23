// @ts-check
import {readFile,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const base = new URL('./cloud-records/',import.meta.url);
/** @param {URL} url Read one saved JSON artifact. */
async function load(url){return JSON.parse(await readFile(url,'utf8'))}
const records=await Promise.all((await readdir(base)).filter(n=>n.endsWith('.json')).map(n=>load(new URL(n,base))));
assert.equal(records.length,24);
assert.equal(new Set(records.map(r=>r.requestId)).size,24);
const baseline=await load(new URL('./browser.json',import.meta.url));
const replay=await load(new URL('./browser-forms.json',import.meta.url));
assert.equal(baseline.version,replay.version);
for(const record of records){
 assert.equal(record.returnedModel,'gpt-6.3-astra');
 assert.equal(record.returnedModel,record.input.model);
 assert.equal(record.stop,'completed');
 assert.equal(record.error,'');
 assert.equal(record.code,record.raw.trim().replace(/^```(?:javascript|js)?\s*\n/i,'').replace(/\n```$/,'').trim());
 assert.equal(record.hash,createHash('sha256').update(record.code).digest('hex'));
 const other=records.find(v=>v.arm!==record.arm&&v.id===record.id);
 const marker='输出修改后的完整脚本。当前代码：';
 assert.equal(record.input.input.split(marker)[0],other.input.input.split(marker)[0]);
 assert.equal(record.input.instructions.split('\n')[0],other.input.instructions.split('\n')[0]);
 if(record.id.includes('-edit')){
  const n=Number(record.id.at(-1));
  const parent=records.find(r=>r.arm===record.arm&&r.id===(n===1?'todo1':'todo1-edit'+(n-1)));
  assert.ok(record.input.input.endsWith(parent.code));
 }
}
for(const run of [baseline,replay]){
 assert.equal(run.blocked.length,0);
 assert.equal(run.rows.length,29);
 const failures=run.rows.filter(r=>!r.pass).map(r=>r.arm+' '+r.name);
 assert.deepEqual(failures,run===baseline?['C todo3','D no-platform']:['D no-platform']);
 assert.ok(run.rows.find(r=>r.name==='no-platform'&&r.arm==='D').errors.includes('store is not defined'));
}
for(const arm of ['C','D']){
 for(const [name,pattern] of [['all','.*'],['storage','^todo'],['edits','edit']]){
  const samples=records.filter(r=>r.arm===arm&&new RegExp(pattern).test(r.id));
  const ms=samples.map(r=>r.ms).sort((a,b)=>a-b);
  const medianMs=(ms[Math.floor(ms.length/2)]+ms[Math.floor((ms.length-1)/2)])/2;
  console.log(arm,name,{n:samples.length,medianMs,input:samples.reduce((a,r)=>a+r.usage.input_tokens,0),output:samples.reduce((a,r)=>a+r.usage.output_tokens,0),total:samples.reduce((a,r)=>a+r.usage.total_tokens,0)});
 }
}
console.log('24 distinct API responses, matched prompts, two edit chains and browser results verified.');
