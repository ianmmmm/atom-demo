// @ts-check
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {compileFunction} from 'node:vm';
const model=process.env.MODEL;
const apiKey=process.env.CD_API_KEY;
const endpoint=process.env.API_URL;
const api=process.env.CD_API||'responses';
if(!apiKey||!model||!endpoint||!api)throw Error('Cloud configuration required. No local fallback.');
const url=new URL(endpoint);
if(/\/v1\/?$/.test(url.pathname))url.pathname=url.pathname.replace(/\/$/,'')+(api==='chat'?'/chat/completions':api==='messages'?'/messages':'/responses');
if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||
   ['localhost','127.0.0.1','[::1]'].includes(url.hostname))throw Error('Expected a cloud HTTPS API endpoint');
if(!['chat','responses','messages'].includes(api))throw Error('Select the configured cloud API format');
const dest=new URL('./cloud-records/',import.meta.url);
await mkdir(dest,{recursive:true});
const common=`生成可直接运行的原生 JavaScript 函数体。宿主提供空的 DOM 元素 root。先创建所有页面控件再绑定事件。禁止输出外层函数、解释、Markdown。禁止联网、导入或访问父页。用户文本只用 textContent 展示。无示例数据，无需 CSS。严格使用需求中的 HTML id 和标签。第一行必须为 root.innerHTML = 开头的完整静态控件模板，之后再查询元素，用户提交后只重绘列表区。示例语法 root.innerHTML = '<div id="demo"></div>'; 不要包裹外层函数。代码简洁完整。仅待办需要持久化，分账和测验不保存。\n`;
const storage={
 C:'待办由应用自行实现持久化，使用标准浏览器 localStorage，自己决定键名、序列化和读取写入方式。没有平台存储接口。',
 D:'待办通过宿主提供的同步通用接口 store 持久化。store.get(key) 返回 JSON 值或 null，store.set(key,value) 接受 JSON 值，另有 store.remove(key)、store.keys()。自己决定键名，不直接访问浏览器存储。'
};
const tasks={
 todo:'待办清单。文本框 #title 和按钮 #add 添加非空待办，追加到末尾。每项是一个 li，含文字、一个完成状态 checkbox 和删除 button。支持勾选、取消和删除。允许同名待办，操作只针对实际点击那条。每次增删改保存，重开恢复，升级保留已有记录和额外字段。',
 split:'AA 分账器。数字输入框总额 #amount 和人数 #people。点击按钮 #calc 更新 div#result，内容仅为每人金额，固定两位小数。人数小于等于0时显示“人数无效”。',
 quiz:'三道加法题 1+1、2+2、3+3，同时展示，分别用数字输入框 #q1 #q2 #q3。点击 #submit 评分，在 div#score 只显示 得分/3 例如 2/3。按钮 #reset 清空全部输入和得分，可再次交卷。'
};
const changes=[
 '新建待办时可选填分类，文本框 #category。每行显示对应分类，已有无分类记录仍可操作。',
 '新增 #only 复选框，勾选后只显示未完成，取消后显示全部。保持分类和已有操作，包括在筛选中正确删除。',
 '新增 span#count，内容仅为全部未完成条数，操作后实时更新。保留分类和筛选。'
];
/** Call the configured model with synthetic prompts only. Reuse identical completed requests on restart.
 * @param {'C'|'D'} arm @param {string} id @param {string} prompt */
async function generate(arm,id,prompt){
 const file=new URL(arm+'-'+id+'.json',dest);
 const system=common+storage[arm];
 const user={role:'user',content:prompt};
 const input=api==='messages'?{model,system,max_tokens:4096,messages:[user]}:
   api==='responses'?{model,instructions:system,input:prompt,max_output_tokens:4096,store:false}:
   {model,messages:[{role:'system',content:system},user],max_tokens:4096};
 try{
   const record=JSON.parse(await readFile(file,'utf8'));
   if(JSON.stringify(record.input)!==JSON.stringify(input)||record.returnedModel!==model)throw Error('cached prompt or model changed');
   return record;
 }catch(e){if(!(e instanceof Error&&'code' in e&&e.code==='ENOENT'))throw e}
 const start=Date.now();
 const headers=new Headers({'Content-Type':'application/json'});
 if(api==='messages'){
   headers.set('x-api-key',apiKey);
   headers.set('anthropic-version','2023-06-01');
 }else headers.set('Authorization','Bearer '+apiKey);
 const response=await fetch(url,{method:'POST',headers,body:JSON.stringify(input),redirect:'error',signal:AbortSignal.timeout(180000)});
 if(!response.ok){
  const reason=await response.json().catch(()=>({}));
  const message=String(reason?.error?.message||'').replaceAll(apiKey,'[redacted]').replace(/[A-Za-z0-9_-]{25,}/g,'…');
  throw Error('Model request failed '+response.status+' '+message.slice(0,140));
 }
 const data=await response.json();
 const raw=api==='messages'?data.content?.filter(b=>b.type==='text').map(b=>b.text).join(''):
   api==='responses'?data.output?.flatMap(b=>b.content||[]).filter(b=>b.type==='output_text').map(b=>b.text).join(''):
   data.choices?.[0]?.message?.content;
 const stop=api==='messages'?data.stop_reason:api==='responses'?data.status:data.choices?.[0]?.finish_reason;
 if(typeof raw!=='string'||!data.model)throw Error('Missing cloud output or model identifier');
 const code=raw.trim().replace(/^```(?:javascript|js)?\s*\n/i,'').replace(/\n```$/,'').trim();
 let error='';
 try{
   if(!code||!['end_turn','completed','stop'].includes(stop))throw Error('incomplete');
   compileFunction('"use strict";\n'+code,arm==='C'?['root']:['root','store']);
 }catch(e){error=String(e)}
 const meta={arm,id,at:new Date(start).toISOString(),ms:Date.now()-start,returnedModel:data.model,requestId:data.id,usage:data.usage,stop,hash:createHash('sha256').update(code).digest('hex'),error};
 const record={...meta,input,raw,code};
 await writeFile(file,JSON.stringify(record,null,2),{flag:'wx'});
 console.log(arm,id,data.model,meta.ms,data.usage?.input_tokens,data.usage?.output_tokens,stop,error);
 if(data.model!==model)throw Error('Unexpected model identifier');
 return record;
}
/** @param {'C'|'D'} arm @param {string} id @param {string} prompt */
async function candidate(arm,id,prompt){
 let r=await generate(arm,id,prompt);
 if(r.error)r=await generate(arm,id+'-repair',prompt+'\n上次失败：'+r.error+'\n请输出修复后的完整脚本。上次输出：\n'+r.code);
 if(r.error)throw Error('Repair exhausted');
 return r.code;
}
/** Interleave arms by round to avoid consistently testing one arm first. */
async function main(){
 const first=process.argv.includes('--first');
 for(let n=1;n<=3;n++){
   /** @type {Array<'C'|'D'>} */
   const arms=n%2?['C','D']:['D','C'];
   const current={C:'',D:''};
   if(first){await candidate('C','todo1',tasks.todo);return}
   await Promise.all(arms.map(async arm=>{current[arm]=await candidate(arm,'todo'+n,tasks.todo)}));
   if(process.argv.includes('--pair'))return;
   if(n===1||process.argv.includes('--repeat-edits')){
    for(let j=1;j<=3;j++)await Promise.all(arms.map(async arm=>{
      const prompt=[tasks.todo,...changes.slice(0,j),'输出修改后的完整脚本。当前代码：',current[arm]].join('\n');
      current[arm]=await candidate(arm,'todo'+n+'-edit'+j,prompt);
    }));
   }
   for(const kind of /** @type {const} */ (['split','quiz']))
     await Promise.all(arms.map(arm=>candidate(arm,kind+n,tasks[kind])));
 }
}
main().catch(e=>{console.error(e.message,e.cause?.code||'');process.exitCode=1});
