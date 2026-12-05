'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {spawn}=require('node:child_process');
const {Container,config,info,inputPath,limits,lockPackages,archive}=require('../fhub/runtime-docker.cjs');
const {PreviewProxy,sameOrigin,filterHeaders}=require('../fhub/runtime-preview.cjs');
const {cleanLog,sourceChoice,overlay}=require('../fhub/runtime-main.cjs');

const waitListen=(server)=>new Promise((resolve,reject)=>{
  server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));
});
const close=(server)=>new Promise((resolve)=>server.close(resolve));

test('Runtime config validates paths, resources, command names and public environment',()=>{
  assert.equal(config({cwd:'packages/site',port:4410,env:{VITE_MODE:'test'}}).cwd,'packages/site');
  for(const entry of [{cwd:'../site'},{cwd:'C:\\site'},{cwd:'/site'},{cwd:'a/./b'},{dev:'dev; whoami'},{port:22},
    {env:{VITE_TOKEN:'abc'}},{env:{NODE_OPTIONS:'xx'}},{memory:100000},{minutes:900}]){
    assert.throws(()=>config(entry));
  }
  assert.throws(()=>inputPath('a//b'));
  assert.throws(()=>sourceChoice({mode:'commit',commit:'main'}));
  const args=limits(config(),'unit','sha256:'+'1'.repeat(64));
  for(const required of ['--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--user=1000:1000','--pids-limit=96']){
    assert(args.includes(required),required);
  }
  assert(!args.some((arg)=>arg.includes('docker.sock')||arg==='--privileged'||arg==='--volume'));
  assert.equal(info(new Map([['index.html',Buffer.from('')]]),config()).mode,'static');
  assert.match(cleanLog('token=unsafe secret=value xyz',['xyz']),/\[скрыто\]/);
});

test('npm archive resolution rejects external paths and validates integrity',async()=>{
  const integrity='sha512-'+require('node:crypto').createHash('sha512').update('pkg').digest('base64');
  const lock=(resolved)=>Buffer.from(JSON.stringify({lockfileVersion:3,packages:{'':{},'node_modules/x':{resolved,integrity}}}));
  const good='https://registry.npmjs.org/x/-/x-1.0.0.tgz';
  assert.deepEqual(lockPackages(lock(good)),[[good,integrity]]);
  for(const invalid of ['https://registry.npmjs.org.evil.test/x.tgz','file:///tmp/x.tgz','https://registry.npmjs.org/x.tgz?secret=1']){
    assert.throws(()=>lockPackages(lock(invalid)));
  }
  const signal=new AbortController().signal;
  assert.equal((await archive(good,integrity,signal,10,async()=>new Response('pkg'))).toString(),'pkg');
  await assert.rejects(archive(good,integrity,signal,10,async()=>new Response('bad')),/Контрольная сумма/);
});

test('confirmed draft overlays update copies without altering the base',async()=>{
  const base=new Map([['a.txt',Buffer.from('base')]]);
  const scope={project:'p',repository:'r',session:'s'};
  const updated=await overlay(async(op,data)=>{
    assert.equal(op,'liveRuntimeDraft');assert.equal(data.items[0].version,7);
    return [{removals:['a.txt'],path:'b.txt',text:'confirmed'}];
  },scope,{mode:'draft'},{changes:[{id:'one',version:7}]},base);
  assert.equal(base.get('a.txt').toString(),'base');
  assert.equal(updated.get('b.txt').toString(),'confirmed');
  assert(!updated.has('a.txt'));
  const {runtimeTree,runtimePath}=await import('../supabase/functions/fhub-github/runtime-source.mjs');
  assert(!runtimePath('.config/credentials.json'));
  assert.deepEqual(runtimeTree([{path:'.env.local',mode:'100644',type:'blob',size:1},{path:'src.js',mode:'100644',type:'blob',size:1,sha:'a'}],false),
    [{path:'src.js',size:1,sha:'a'}]);
  assert.throws(()=>runtimeTree([],true));
});

test('loopback preview requires its capability and hides request queries and credentials', {timeout:14000},async()=>{
  let authorized=null;
  const upstream=http.createServer((request,response)=>{
    authorized=request.headers;
    response.end('<button>Interactive origin</button>');
  });
  const upstreamPort=await waitListen(upstream);
  const placeholder=http.createServer();
  const free=await waitListen(placeholder);await close(placeholder);
  const simulated={process:(args)=>spawn(process.execPath,[...args.slice(1,-1),String(upstreamPort)],{stdio:['pipe','pipe','pipe']})};
  const trace=[];
  const proxy=new PreviewProxy(simulated,free,(entry)=>trace.push(entry));
  try{
    await proxy.start();
    assert.equal((await fetch(proxy.origin)).status,403);
    const success=await fetch(proxy.origin+'/?session=private',{headers:{'x-fhub-preview':proxy.key,authorization:'private'}});
    assert.equal(success.status,200);
    assert.match(await success.text(),/Interactive origin/);
    assert.equal(authorized.authorization,undefined);
    assert.equal(authorized['x-fhub-preview'],undefined);
    assert.equal(trace[0].path,'/');
    assert(!JSON.stringify(trace).includes('private'));
    assert(sameOrigin(proxy.origin,proxy.origin));
    assert(!sameOrigin('file:///etc/passwd',proxy.origin));
    assert(!sameOrigin('http://127.0.0.1:99',proxy.origin));
    assert(!filterHeaders({authorization:'a'},'local').authorization);
  }finally{proxy.stop();await close(upstream);}
});
