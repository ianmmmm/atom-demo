// @ts-check
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { compileFunction } from 'node:vm';
import { fileURLToPath } from 'node:url';
const revised=process.argv.includes('--revised');
const dir=fileURLToPath(new URL(revised?'./results/revised/':'./results/', import.meta.url));
await mkdir(dir,{recursive:true});
const model='qwen3:4b-instruct-2507-q4_K_M';
const system=`You are a frontend app generator. Return ONLY plain JavaScript function BODY, no markdown, no HTML wrapper. It runs once in a browser, inside function(root, initial, save). root is an empty DOM element already mounted. Render real HTML controls inside root. Use vanilla JavaScript only, no imports, network, parent, storage or globals. Do not redeclare parameters. Use document.createElement and/or root.innerHTML. No CSS needed. Keep concise. Use the EXACT HTML ids below. Buttons must be clickable. initial is an array of existing todo records. save(array) synchronously persists the current todo records. Only call save on user edits. Never render user input as HTML. No sample data.`;
const revisedSystem=`生成可直接运行的原生 JavaScript 脚本。宿主提供空的 DOM 元素 root、数组 initial、保存函数 save(rows)。页面初始没有任何其他元素。第一行必须从 root.innerHTML = 开始，用静态模板一次创建页面所有按钮、输入框、列表容器，之后再绑定事件。不要输出外层函数、解释、Markdown。禁止联网、导入、存储、访问父页、重新定义 save。用户内容用 textContent。示例格式（与本题无关）：
root.innerHTML = '<input id="name"><button id="hello">打招呼</button><div id="msg"></div>';
const byId = id => root.querySelector('#'+id);
byId('hello').onclick = () => { byId('msg').textContent = byId('name').value; };
待办类应用使用 let items = initial; 追加新记录，调用宿主 save(items) 后只重绘列表。按数组原始索引绑定每行事件，不能按文字匹配。测验重置时得分置空字符串。严格按需求的 id 和标签实现。脚本必须完整。第一行先创建全部静态控件。`;
const requirements={
  todo:'待办清单。文本框 #title 和按钮 #add 添加非空待办。每项是一个 li，含文字、一个完成状态 checkbox 和删除 button。支持勾选、取消和删除。用 initial 恢复已有记录。每次增删改调用 save(items)，格式 [{text:string,done:boolean}]，必须保留旧记录和额外字段。',
  split:'AA 分账器。数字输入框总额 #amount 和人数 #people。点击按钮 #calc 更新 div#result，内容仅为每人金额，固定两位小数。人数小于等于0时显示“人数无效”。',
  quiz:'三道加法题 1+1、2+2、3+3，同时展示，分别用数字输入框 #q1 #q2 #q3。点击 #submit 评分，在 div#score 只显示 得分/3 例如 2/3。按钮 #reset 清空全部输入和得分，可再次交卷。'
};
const changes=[
  '新建待办时可选填分类，文本框 #category，记录字段 category 为字符串。每行显示对应分类，已有无分类记录仍可操作。',
  '新增 #only 复选框，勾选后只显示未完成，取消后显示全部。保持分类和已有操作，包括在筛选中正确删除。',
  '新增 span#count，内容仅为全部未完成条数，操作后实时更新。保留分类和筛选。'
];
/** Request one local generation, persist raw evidence and syntax-check without executing output.
 * @param {string} id @param {string} prompt @returns {Promise<string|null>} */
async function run(id,prompt){
 const start=Date.now();
 const request={model,stream:false,messages:[{role:'system',content:revised?revisedSystem:system},{role:'user',content:prompt}],
 options:{temperature:0.55,seed:100+Number(id.at(-1)),num_ctx:8192,num_predict:2304}};
 try{
 const response=await fetch('http://127.0.0.1:11434/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.timeout(150000)});
 if(!response.ok) throw Error('HTTP '+response.status+' '+(await response.text()).slice(0,160));
 const data=await response.json();
 const raw=String(data.message.content).trim();
 const code=raw.replace(/^```(?:javascript|js)?\s*\n/i,'').replace(/\n```$/,'').trim();
 let error='';
 try { if(!code || !data.done || data.done_reason!=='stop')throw Error('incomplete');compileFunction('"use strict";\n'+code,['root','initial','save']); }
 catch(e){error=String(e)}
 const evidence={id,created:data.created_at,model:data.model,stop:data.done_reason,inTokens:data.prompt_eval_count,outTokens:data.eval_count,ms:Date.now()-start,sha256:createHash('sha256').update(code).digest('hex'),error};
 await writeFile(dir+id+'.json',JSON.stringify({...evidence,request,raw,code},null,2));
 console.log(JSON.stringify(evidence));
 return error?null:code;
 }catch(e){console.error(id,String(e),e instanceof Error?e.cause:'');process.exitCode=1;return null}
}
const base=process.argv.slice(2).find(s=>!s.startsWith('--'));
if(!base){
 for(let i=1;i<=3;i++)for(const [type,prompt] of Object.entries(requirements)){
 await run(type+i,prompt);
 if(process.exitCode)throw Error('Transport failure, stopping');
 }
}else{
 if(!/^todo[1-3]$/.test(base))throw Error('Expected todo sample');
 let last=JSON.parse(await readFile(dir+base+'.json','utf8')).code;
 for(let i=1;i<=3;i++){
 const prompt=requirements.todo+'\nAll cumulative requirements:\n'+changes.slice(0,i).join('\n')+'\nReturn the entire updated JS body. Current code:\n'+last;
 const repair=process.argv.includes('--repair'+i);
 const existing=process.argv.includes('--resume') && i===1;
 let next;
 if(repair||existing){
 const record=JSON.parse(await readFile(dir+'edit'+i+'.json','utf8'));
 if(record.request.messages[1].content!==prompt)throw Error('Baseline mismatch');
 next=record.error?null:record.code;
 }else next=await run('edit'+i,prompt);
 if(!next||repair){
 const record=JSON.parse(await readFile(dir+'edit'+i+'.json','utf8'));
 const reason=process.env.TEST_FAILURE||record.error;
 if(!reason)throw Error('Missing diagnosis');
 next=await run('fix'+i,prompt+'\n上次尝试未通过。错误：'+reason+'。请检查变量名与分类展示，保留原有功能，只返回完整修复版脚本。失败脚本：\n'+record.code);
 }
 if(!next)throw Error('Invalid candidate');
 last=next;
 }
}
