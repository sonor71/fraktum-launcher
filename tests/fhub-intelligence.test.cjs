'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {generate,models,origin}=require('../fhub/intelligence-provider.cjs');

async function serve(t,handler) {
  const listener=createServer(handler);
  await new Promise((resolve)=>listener.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise((resolve)=>{listener.close(resolve);listener.closeAllConnections();}));
  return 'http://127.0.0.1:'+listener.address().port;
}

test('loopback-only providers and redirect denial',async(t)=>{
  assert.equal(origin('http://localhost:11434'),'http://127.0.0.1:11434');
  for(const value of ['https://api.openai.com','http://192.168.1.1:8000','http://127.0.0.1@provider.test:9000',
    'http://127.0.0.1:9000/path','http://127.0.0.1:9000/?key=abc','file:///c:/key'])assert.throws(()=>origin(value),/локальн/i);
  let hits=0;
  const endpoint=await serve(t,(_request,response)=>{
    hits++;response.writeHead(302,{Location:'/never'}).end();
  });
  await assert.rejects(models({endpoint,provider:'compatible'}),/недоступен/);
  assert.equal(hits,1);
});

test('OpenAI-compatible models and SSE, including split UTF-8, usage, and no tools',async(t)=>{
  let seen;
  const endpoint=await serve(t,async(request,response)=>{
    if(request.url==='/v1/models')return response.end(JSON.stringify({data:[{id:'one'},{id:'two'}]}));
    assert.equal(request.url,'/v1/chat/completions');
    const pieces=[];
    for await(const piece of request)pieces.push(piece);
    seen=JSON.parse(Buffer.concat(pieces));
    response.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=Buffer.from('data: {"choices":[{"delta":{"content":"Привет"}}]}\n\n');
    const split=frame.indexOf(Buffer.from('П'))+1;
    response.write(frame.subarray(0,split));
    setTimeout(()=>response.end(Buffer.concat([frame.subarray(split),Buffer.from(
      'data: {"choices":[{"delta":{"content":"!"}}]}\n\ndata: {"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\ndata: [DONE]\n\n'
    )])),5);
  });
  const profile={endpoint,provider:'compatible',model:'two'};
  const list=await models(profile);
  assert.equal(list.find(({id})=>id==='missing'),undefined);
  assert.equal(list[1].id,'two');
  const chunks=[];
  assert.deepEqual(await generate(profile,[{role:'user',content:'hello'}],{
    signal:AbortSignal.timeout(2000),onDelta:(value)=>chunks.push(value),
  }),{output:'Привет!',usage:{input:12,output:2}});
  assert.deepEqual(chunks,['Привет','!']);
  assert.equal(seen.model,'two');
  assert.equal(seen.tools,undefined);
});

test('Ollama streams NDJSON and stops a partial response on cancel',async(t)=>{
  const endpoint=await serve(t,(request,response)=>{
    if(request.url==='/api/tags')return response.end(JSON.stringify({models:[{name:'tiny',details:{family:'foo'}}]}));
    assert.equal(request.url,'/api/chat');
    response.writeHead(200,{'Content-Type':'application/x-ndjson'});
    response.write('{"message":{"content":"first"},"done":false}\n');
  });
  const profile={endpoint,provider:'ollama',model:'tiny'};
  assert.equal((await models(profile))[0].family,'foo');
  const controller=new AbortController();
  await assert.rejects(generate(profile,[],{signal:controller.signal,onDelta:()=>controller.abort()}),{name:'AbortError'});
});

test('context strips common secrets and excludes private paths and duplicates',async()=>{
  const {context,clean}=await import('../fhub/intelligence-domain.mjs');
  const entry={kind:'draft',label:'Source',path:'src/app.js',text:'return 1;'};
  assert.deepEqual(context([entry,{...entry,label:'Repeated'},
    {kind:'draft',path:'src/.env.local',text:'secret'},{kind:'draft',path:'../private.js',text:'secret'}]),[entry]);
  assert(!clean('PASSWORD="examplePass123"\nAuthorization: Bearer abcdef1234567890').includes('examplePass123'));
  assert(!clean('-----BEGIN OPENSSH PRIVATE KEY-----\ncontents\n-----END OPENSSH PRIVATE KEY-----').includes('contents'));
  assert.throws(()=>context([{...entry,text:'a'.repeat(5000)}],4000),/превышает лимит/);
});

test('only explicit modes parse actions and security paths are restricted on the server',async()=>{
  const {parseProposal}=await import('../fhub/intelligence-domain.mjs');
  const {safeEditPath,safeReplacement}=await import('../supabase/functions/fhub-github/ai-patch.mjs');
  const reply=JSON.stringify({summary:'test',edits:[
    {path:'src/app.js',before:'hello',after:'world'},
    {path:'../outside.js',before:'hello',after:'world'},
  ]});
  assert.equal(parseProposal('Ask',reply),null);
  assert.equal(parseProposal('Edit',reply).edits.length,1);
  assert.equal(parseProposal('Plan',reply),null);
  assert(safeEditPath('src/app.js'));
  for(const path of ['../file.js','package.json','supabase/migrations/new.sql','src/auth-config.ts','.github/workflows/test.yml','.env.local'])assert(!safeEditPath(path));
  assert(!safeReplacement('old','DROP POLICY secret ON production'));
});

test('repository index finds definitions and excludes files containing credentials',async()=>{
  const {indexable,indexFile,searchIndex}=await import('../fhub/intelligence-index.mjs');
  const source={path:'src/operations.ts',sha:'rev',size:120};
  assert(indexable(source));
  assert(!indexable({...source,path:'node_modules/pkg/main.js'}));
  assert(!indexable({...source,path:'public/hero.webp'}));
  assert.equal(indexFile(source,'token = "credentials"'),null);
  const items=[indexFile(source,'// explanation\nexport async function resolveMarket() {}'),
    indexFile({...source,path:'docs/index.md'},'Use resolveMarket in development')];
  assert.deepEqual(searchIndex(items,'resolveMarket').map(({path,line})=>[path,line]),[[source.path,2],['docs/index.md',1]]);
});

test('main intelligence restores encrypted owner history and conceals provider keys',async(t)=>{
  const fs=require('node:fs/promises');
  const os=require('node:os');
  const path=require('node:path');
  const {createIntelligence}=require('../fhub/intelligence-main.cjs');
  const endpoint=await serve(t,async(request,response)=>{
    assert.equal(request.headers.authorization,'Bearer local-test-key');
    if(request.url==='/v1/models')return response.end('{"data":[{"id":"test"}]}');
    const parts=[];
    for await(const part of request)parts.push(part);
    const input=JSON.parse(Buffer.concat(parts));
    assert(!JSON.stringify(input).includes('secret-to-remove'));
    assert.equal(input.tools,undefined);
    response.writeHead(200,{'Content-Type':'text/event-stream'});
    response.end('data: {"choices":[{"delta":{"content":"Test answer"}}]}\n\ndata: [DONE]\n\n');
  });
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'fhub-intelligence-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  // Use a test double for platform encryption. This tests the storage lifecycle.
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:(text)=>Buffer.from(text,'utf8').reverse(),
    decryptString:(bytes)=>Buffer.from(bytes).reverse().toString('utf8')};
  const owner='870ebfbc-fb6d-4735-a736-e85dcef26f3f', other='16fcfc8d-92e5-4db4-b774-69e7886d8027';
  const client={from:()=>({select(){return this;},eq(){return this;},async maybeSingle(){return {data:{id:current.member.id}};}})};
  let current={config:{url:'https://test.invalid'},member:{id:owner},client};
  const create=()=>createIntelligence({getCurrent:()=>current,emit:()=>{},safeStorage,userDir:dir});
  let intelligence=create();
  const ask=(op,fields={})=>intelligence.handle(current,{op,...fields});
  const profile=await ask('profileSave',{provider:'compatible',title:'Test model',model:'test',endpoint,key:'local-test-key'});
  await assert.rejects(ask('generate',{mode:'Ask',profile,question:'Question'}),/идентификатор/);
  const reply=await ask('generate',{mode:'Ask',profile,request:other,question:'Question',context:[
    {kind:'project',label:'Project',text:'password = secret-to-remove'},
  ]});
  assert.equal(reply.answer,'Test answer');
  assert.equal(reply.proposal,null);
  intelligence.clear();
  intelligence=create();
  assert.equal((await ask('thread',{thread:reply.id})).turns[0].answer,'Test answer');
  assert.equal((await ask('state')).profiles[0].key,undefined);
  assert.equal((await ask('state')).profiles[0].hasKey,true);
  current={...current,member:{id:other}};
  assert.deepEqual((await ask('state')).threads,[]);
  await assert.rejects(ask('thread',{thread:reply.id}),/Диалог недоступен/);
});
