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
