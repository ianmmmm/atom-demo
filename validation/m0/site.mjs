// @ts-check
import {readFile,mkdtemp,unlink,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash,createPublicKey} from 'node:crypto';
import {createServer} from 'node:https';

/** Make a run-only TLS identity. The private key is never installed or included in results. */
async function identity(){
 const dir=await mkdtemp(join(tmpdir(),'m0-cert-'));
 const file=join(dir,'key.pem');
 try{
  const cert=execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=desk.localhost','-addext','subjectAltName=DNS:desk.localhost,DNS:*.preview.localhost,DNS:sink.localhost',
    '-keyout',file],{stdio:['ignore','pipe','pipe']});
  const key=await readFile(file);
  const spki=createPublicKey(key).export({format:'der',type:'spki'});
  return {key,cert,pin:createHash('sha256').update(spki).digest('base64')};
 }finally{
  await unlink(file).catch(e=>{if(e.code!=='ENOENT')throw e});
  await rmdir(dir);
 }
}
/** @param {string} id Read a previously validated cloud artifact, no inference. */
async function artifact(id){
 const r=JSON.parse(await readFile(new URL('../cd/cloud-records/C-'+id+'.json',import.meta.url),'utf8'));
 if(r.arm!=='C'||r.id!==id||r.error||createHash('sha256').update(r.code).digest('hex')!==r.hash)throw Error('Artifact mismatch');
 return {code:String(r.code),hash:r.hash};
}
/** Start a loopback-only HTTPS origin set. Serve an explicit asset allowlist only. */
export async function serve(){
 const {key,cert,pin}=await identity();
 const a=await artifact('todo1-edit2'),b=await artifact('todo1-edit3'),form=await artifact('todo3');
 const hostJS=await readFile(new URL('./desk.js',import.meta.url),'utf8');
 const shellJS=await readFile(new URL('./bridge.js',import.meta.url),'utf8');
 const scripts=new Map([['v1',a.code],['v2',b.code],['form',form.code],
  ['clear-error',"localStorage.clear();throw Error('fixture-after-clear')"],
  ['clear-silent',"localStorage.clear();root.textContent='unexpected reset'"],
  ['slow',"const end=performance.now()+1800;while(performance.now()<end){}root.textContent='late'"],
  ['copy-check',"root.textContent='ready'"]]);
 const stats={hits:0,hosts:new Set(),sink:0};
 let port=0;
 const server=createServer({cert,key},(req,res)=>{
   const name=req.headers.host?.split(':')[0]||'';
   const path=req.url||'';
   stats.hits++;stats.hosts.add(name);
   const desk='https://desk.localhost:'+port;
   const deny=()=>{res.writeHead(404);res.end()};
   if(req.headers.host!==name+':'+port)return deny();
   if(name==='sink.localhost'){stats.sink++;return deny()}
   let script='',policy='',body='';
   if(name==='desk.localhost'&&path==='/'){
     script=hostJS;
     policy="frame-src https://*.preview.localhost:"+port+"; frame-ancestors 'none'";
     body='<main id="runtime"></main>';
   }else if(/^(one|two)-[ab]\.preview\.localhost$/.test(name)&&['/maint','/app'].includes(path.split('/').slice(0,2).join('/'))){
     const v=path.split('/')[2];
     if(path!=='/maint'&&(!scripts.has(v)||path!=='/app/'+v))return deny();
     policy="frame-src 'none'; frame-ancestors "+desk;
     script='const DESK='+JSON.stringify(desk)+';\n'+shellJS;
     if(v)script+='\nboot(function(root){"use strict";\n'+scripts.get(v)+'\n});';
     body='<main id="app"></main>';
   }else return deny();
   const source=script.replace(/<\/script/gi,'<\\/script');
   const hash=createHash('sha256').update(source).digest('base64');
   const csp="default-src 'none'; script-src 'sha256-"+hash+"'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'; "+policy;
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
     'Referrer-Policy':'no-referrer','Content-Security-Policy':csp,'X-Content-Type-Options':'nosniff'});
   res.end('<!doctype html><meta charset="utf-8"><title>M0</title>'+body+'<script>'+source+'</script>');
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(true))});
 const address=server.address();
 if(!address||typeof address==='string')throw Error('No loopback address');
 port=address.port;
 return {server,port,pin,stats,hashes:{v1:a.hash,v2:b.hash,form:form.hash}};
}
