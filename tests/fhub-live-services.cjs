'use strict';

// This test intentionally requires local Auth and PostgreSQL. GitHub is a deterministic fixture.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');
const Y = require('yjs');

const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, DB_URL } = process.env;
if (![API_URL, DB_URL].every((url) => url && new URL(url).hostname === '127.0.0.1') || !ANON_KEY || !SERVICE_ROLE_KEY) {
  throw new Error('Use an isolated local Supabase with supabase status -o env');
}
const options = { auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false} };
const admin = createClient(API_URL,SERVICE_ROLE_KEY,options);
const suffix = randomUUID();
const original = 'one\ntwo\nthree\n';
const base = '1'.repeat(40), tree='2'.repeat(40), pushed='3'.repeat(40);
const devices = new Map(), revoked = new Set(), gitCalls = [];
let remoteHead = base;
const result = (response) => {
  assert.ifError(response.error);
  return response.data;
};

async function account(role) {
  const email=role+'-'+randomUUID()+'@example.org';
  const {user}=result(await admin.auth.admin.createUser({email,email_confirm:true}));
  const auth=createClient(API_URL,ANON_KEY,options);
  const magic=result(await admin.auth.admin.generateLink({type:'magiclink',email}));
  const {session}=result(await auth.auth.verifyOtp({type:'magiclink',token_hash:magic.properties.hashed_token}));
  return {id:user.id,auth,jwt:session.access_token};
}

async function github(target,options) {
  const url = new URL(target);
  const route=url.pathname.replace('/repos/studio/live','');
  gitCalls.push([options.method,route]);
  if (route==='/login/device/code') {
    const code=randomUUID();
    devices.set(code,'ghu_'+randomUUID().replaceAll('-',''));
    return Response.json({device_code:code,user_code:'CICD-CICD',verification_uri:'https://github.com/login/device'});
  }
  if (route==='/login/oauth/access_token') return Response.json({access_token:devices.get(options.body.get('device_code')),refresh_token:'ghr_'+'a'.repeat(32)});
  if (route==='/repositories/42') return revoked.has(options.headers.Authorization) ? Response.json({}, {status:404}) :
    Response.json({id:42,full_name:'studio/live',private:true,default_branch:'main',permissions:{push:true}});
  if (route==='/git/ref/heads/main') return Response.json({object:{sha:remoteHead}});
  if (route==='/git/commits/'+base) return Response.json({tree:{sha:tree}});
  if (route==='/git/trees/'+tree) return Response.json({tree:[{type:'blob',mode:'100644',path:'a.js',sha:base,size:original.length}]});
  if (route==='/git/blobs/'+base) return Response.json({size:original.length,encoding:'base64',content:Buffer.from(original).toString('base64')});
  if (route==='/git/trees') return Response.json({sha:tree});
  if (route==='/git/commits') return Response.json({sha:pushed});
  if (route==='/git/refs') {
    assert.equal(JSON.parse(options.body).ref,'refs/heads/fhub-live/ci');
    return Response.json({ref:'refs/heads/fhub-live/ci',object:{sha:pushed}});
  }
  if (route==='/user') return Response.json({login:'ci-user'});
  if (route==='/contents/') return Response.json([{type:'file',path:'a.js',name:'a.js',size:original.length}]);
  if (route==='/contents/a.js') return Response.json({type:'file',size:original.length,encoding:'base64',content:Buffer.from(original).toString('base64')});
  if (route.startsWith('/contents/')) return Response.json({}, {status:404});
  throw new Error('Unmocked GitHub route: '+route);
}

async function run() {
  const { plannedTask }=await import('../fhub/intelligence-domain.mjs');
  const { makeGitHubService } = await import('../supabase/functions/fhub-github/service.mjs');
  const { applyServer, fromBase64, toBase64 }=await import('../fhub/live-document.mjs');
  const makeService=()=>makeGitHubService({admin,Y,fetcher:github,settings:{clientId:'ci-app',clientSecret:'ci-secret',sessionKey:'i'.repeat(32)},
    authenticate:async (jwt)=>{
      const client=createClient(API_URL,ANON_KEY,{...options,global:{headers:{Authorization:'Bearer '+jwt}}});
      const {data}=await client.auth.getUser(jwt);
      return {user:data.user,client};
    }});
  let service=makeService();
  const listener=createServer(async (req,res)=>{
    try {
      const body=await new Promise((resolve,reject)=>{
        const chunks=[];
        req.on('data',(chunk)=>chunks.push(chunk));
        req.on('end',()=>resolve(Buffer.concat(chunks)));
        req.on('error',reject);
      });
      const response=await service(new Request('http://127.0.0.1/fhub-github',{
        method:'POST',headers:{Authorization:req.headers.authorization},body,
      }));
      res.writeHead(response.status,{'Content-Type':'application/json'}).end(await response.text());
    } catch (error) { res.writeHead(500).end(JSON.stringify({error:error.message})); }
  });
  await new Promise((resolve)=>listener.listen(0,'127.0.0.1',resolve));
  try {
    const [owner,one,two,observer,outsider]=await Promise.all(['owner','dev','dev','observer','guest'].map(account));
    execFileSync('psql',[DB_URL,'-v','ON_ERROR_STOP=1','-c',
      `insert into public.fhub_members(id,name,role) values ('${owner.id}','Live CI owner','owner');`],
    {stdio:'pipe'});
    const project=result(await owner.auth.rpc('fhub_save_entry',{entry_kind:'project',entry_project:null,entry_parent:null,
      entry_title:'Live CI '+suffix,entry_body:'',entry_attrs:{status:'active'},entry_id:null,expected_revision:null,remove_entry:false}));
    for (const [member,role] of [[one,'developer'],[two,'developer'],[observer,'observer']]) {
      result(await owner.auth.rpc('fhub_set_member',{member_id:member.id,member_name:role,member_role:role,member_active:true}));
      result(await owner.auth.rpc('fhub_set_project_member',{target_project:project.id,target_member:member.id,granted:true}));
    }
    const task=plannedTask(project.id,{title:'Check planned proposal',body:'Verify the expected result'});
    const savedTask=result(await one.auth.rpc('fhub_save_entry',{entry_kind:task.kind,entry_project:task.project_id,entry_parent:null,
      entry_title:task.title,entry_body:task.body,entry_attrs:task.attrs,entry_id:null,expected_revision:null,remove_entry:false}));
    assert.equal(savedTask.attrs.status,'planned');
    assert.equal(savedTask.attrs.priority,'normal');
    const memory=result(await one.auth.from('fhub_project_memory').insert({
      project_id:project.id,title:'Architecture',body:'Approved rule',category:'Design',kind:'decision',
    }).select().single());
    assert.equal(memory.author,one.id);
    assert.equal(result(await observer.auth.from('fhub_project_memory').select('id').eq('id',memory.id)).length,1);
    assert.equal(result(await outsider.auth.from('fhub_project_memory').select('id').eq('id',memory.id)).length,0);
    const searchMemory=(client)=>client.rpc('fhub_search',{query:'Approved rule'}).then(result);
    assert((await searchMemory(observer.auth)).some((row)=>row.kind==='memory'&&row.id===memory.id));
    assert(!(await searchMemory(outsider.auth)).some((row)=>row.id===memory.id));
    assert.equal(result(await observer.auth.from('fhub_project_memory').update({body:'Denied'}).eq('id',memory.id).select()).length,0);
    assert.equal(result(await two.auth.from('fhub_project_memory').update({body:'New rule'})
      .eq('id',memory.id).eq('revision',memory.revision).select('revision').single()).revision,2);
    assert.equal(result(await one.auth.from('fhub_project_memory').update({body:'Stale update'})
      .eq('id',memory.id).eq('revision',memory.revision).select()).length,0);
    assert((await one.auth.rpc('fhub_intelligence_apply',{room_id:randomUUID(),actor_id:one.id,changes:[]})).error);
    const repo=result(await admin.from('fhub_github_repositories').insert({project_id:project.id,github_id:'42'}).select('id').single());
    let session;
    async function send(user,op,args={},status=200) {
      const response=await fetch('http://127.0.0.1:'+listener.address().port,{
        method:'POST',headers:{Authorization:'Bearer '+user.jwt},
        body:JSON.stringify({project:project.id,repository:repo.id,session,op,...user.credentials,...args}),
      });
      const body=await response.json();
      assert.equal(response.status,status,op+': '+JSON.stringify(body));
      return body;
    }
    await send(outsider,'deviceStart',{},403);
    const people=[owner,one,two,observer];
    for (const user of people) {
      const device=await send(user,'deviceStart');
      user.credentials=await send(user,'devicePoll',{deviceCode:device.deviceCode,receipt:device.receipt});
      user.client=randomUUID();
    }
    session=(await send(owner,'liveCreate',{branch:'main',title:'Shared TypeScript corrections'})).id;
    const source=(await send(owner,'liveOpen',{path:'a.js'}));
    await send(one,'livePoll',{client:one.client,docs:[]},403);
    await send(owner,'liveInvite',{member:one.id});
    assert.equal((await send(one,'liveList'))[0].invited,true);
    await Promise.all([one,two,observer].map((user)=>send(user,'liveJoin')));
    const open=(user,path)=>send(user,'liveOpen',{path});
    const makeDoc=(packet)=>{
      const doc={ydoc:new Y.Doc(),version:-1};
      doc.text=doc.ydoc.getText('source');
      applyServer(Y,doc,packet);
      return doc;
    };
    const documents=[owner,one,two].map(()=>makeDoc(source.data));
    const document=source.row.id;
    const poll=async (user,doc,file=document,cursor=null)=>{
      const response=await send(user,'livePoll',{client:user.client,docs:[{id:file,version:doc.version}],cursor});
      for (const update of response.changes) applyServer(Y,doc,update);
      return response;
    };
    const origins=[{},{},{}];
    const undo=new Y.UndoManager(documents[0].text,{trackedOrigins:new Set([origins[0]])});
    function edit(doc,operation) {
      const before=Y.encodeStateVector(doc.ydoc);
      operation();
      return toBase64(Y.encodeStateAsUpdate(doc.ydoc,before));
    }
    const payloads=documents.map((doc,index)=>edit(doc,()=>doc.ydoc.transact(()=>doc.text.insert(index*4,['A','B','C'][index]),origins[index])));
    const batches=payloads.map((payload)=>({document,batch:randomUUID(),payload}));
    await Promise.all([owner,one,two].map((user,index)=>send(user,'liveAppend',batches[index])));
    await send(owner,'liveAppend',batches[0]); // version acknowledgement is idempotent on a lost response
    const peers=await Promise.all([owner,one,two].map((user,index)=>poll(user,documents[index],document,{document,path:'a.js'})));
    assert(peers.some((reply)=>reply.members.length===3));
    assert.deepEqual(documents.map((doc)=>doc.text.toString()),Array(3).fill('Aone\nBtwo\nCthree\n'));
    const undone=edit(documents[0],()=>undo.undo());
    await send(owner,'liveAppend',{document,batch:randomUUID(),payload:undone});
    await poll(one,documents[1]);
    assert.equal(documents[1].text.toString(),'one\nBtwo\nCthree\n');
    const freshFile=await send(owner,'liveAdd',{path:'new.js',kind:'file'});
    const second=makeDoc((await open(two,'new.js')).data);
    const delayed=edit(documents[1],()=>documents[1].text.insert(0,'offline '));
    await send(two,'liveAppend',{document:freshFile.id,batch:randomUUID(),payload:edit(second,()=>second.text.insert(0,'other file'))});
    service=makeService(); // Simulate process restart while a user has unsent local work.
    await send(one,'liveAppend',{document,batch:randomUUID(),payload:delayed});
    const reopened=makeDoc((await open(owner,'a.js')).data);
    assert.equal(reopened.text.toString(),'offline one\nBtwo\nCthree\n');
    assert.equal(makeDoc((await open(owner,'new.js')).data).text.toString(),'other file');
    assert.deepEqual((await send(owner,'liveSearchText',{path:'',term:'offline'})).items,[{path:'a.js',line:1}]);
    for (let batch=0;batch<24;batch++) {
      const undoable=edit(reopened,()=>reopened.text.insert(reopened.text.length,'.'));
      await send(owner,'liveAppend',{document,batch:randomUUID(),payload:undoable});
    }
    const compacted=result(await admin.from('fhub_live_documents').select('version,state_version').eq('id',document).single());
    assert(compacted.state_version>0 && compacted.state_version<=compacted.version);
    assert.equal(makeDoc((await open(observer,'a.js')).data).text.toString(),reopened.text.toString());
    const seen=await poll(owner,reopened);
    assert(seen.tree.some((entry)=>entry.path==='new.js'));
    const [{version}]=seen.tree.filter((entry)=>entry.id===freshFile.id);
    await send(owner,'liveMove',{document:freshFile.id,path:'new.js',destination:'moved.js',version});
    await send(two,'liveRemove',{document:freshFile.id,path:'new.js',version},409);
    const snapshot=await send(owner,'liveSnapshot');
    assert.equal((await send(two,'liveSnapshotRead',{snapshot:snapshot.id,document})).text,reopened.text.toString());
    const diff=await send(observer,'liveDiff',{document});
    const runtimeTree=await send(observer,'liveRuntimeTree');
    assert.equal(runtimeTree.files[0].path,'a.js');
    assert.equal(Buffer.from((await send(observer,'liveRuntimeBlobs',{items:runtimeTree.files}))[0].content,'base64').toString(),original);
    await send(observer,'liveRuntimeBlobs',{items:[{path:'.env',sha:base}]},404);
    const runtimeState=await send(observer,'liveRuntimeState');
    const runtimeDoc=runtimeState.changes.find((item)=>item.path==='a.js');
    assert.equal((await send(observer,'liveRuntimeDraft',{items:[runtimeDoc]}))[0].text,reopened.text.toString());
    await send(observer,'liveRuntimeDraft',{items:[{...runtimeDoc,version:runtimeDoc.version-1}]},409);
    assert.equal(diff.original,original);
    assert.equal(diff.draft,reopened.text.toString());
    await send(observer,'liveAppend',{document,batch:randomUUID(),payload:delayed},403);
    assert((await one.auth.from('fhub_live_documents').select('state')).error);
    const review={files:[{id:document,version:diff.version,path:'a.js',deleted:false}],output:'fhub-live/ci',message:'Reviewed'};
    await send(owner,'livePublish',review,400);
    remoteHead=pushed;
    await send(owner,'livePublish',{...review,confirm:true},409);
    assert.equal(gitCalls.some(([method,route])=>method==='POST'&&route==='/git/refs'),false);
    remoteHead=base;
    assert.equal((await send(owner,'livePublish',{...review,confirm:true})).commit,pushed);
    assert((await send(owner,'liveHistory')).some((event)=>event.action==='published'));
    const moved=await open(owner,'moved.js');
    const edits=[
      {document,path:'a.js',version:diff.version,before:'Btwo',after:'verified two'},
      {document:freshFile.id,path:'moved.js',version:moved.row.version,before:'other file',after:'verified file'},
    ];
    await send(outsider,'liveIntelligenceApply',{confirm:true,items:edits},403);
    await send(observer,'liveIntelligenceApply',{confirm:true,items:edits},403);
    await send(owner,'liveIntelligenceApply',{items:edits},403);
    await send(owner,'liveIntelligenceApply',{confirm:true,items:[edits[0],{...edits[1],version:moved.row.version-1}]},409);
    assert.equal((await send(owner,'liveDiff',{document})).draft,diff.draft);
    const applied=await send(one,'liveIntelligenceApply',{confirm:true,items:edits});
    assert.equal(applied.files,2);
    await Promise.all([[owner,reopened],[two,documents[2]]].map(([user,doc])=>poll(user,doc)));
    assert.equal(reopened.text.toString(),diff.draft.replace('Btwo','verified two'));
    assert.equal(documents[2].text.toString(),reopened.text.toString());
    assert.equal(makeDoc((await open(two,'moved.js')).data).text.toString(),'verified file');
    assert.equal((await send(two,'liveSnapshotRead',{snapshot:applied.snapshot,document})).text,diff.draft);
    assert((await send(owner,'liveHistory')).some((event)=>event.action==='ai_patch'));
    revoked.add('Bearer '+two.credentials.token);
    await send(two,'livePoll',{client:two.client,docs:[]},404);
    result(await owner.auth.rpc('fhub_set_project_member',{target_project:project.id,target_member:one.id,granted:false}));
    await send(one,'livePoll',{client:one.client,docs:[]},403);
    await send(one,'liveRuntimeState',{},403);
    assert.equal(result(await one.auth.from('fhub_project_memory').select('id').eq('id',memory.id)).length,0);
    assert(!result(await one.auth.rpc('fhub_search',{query:'New rule'})).some((row)=>row.id===memory.id));
    await send(one,'liveIntelligenceApply',{confirm:true,items:edits},403);
    await send(owner,'liveEnd');
    assert((await send(owner,'liveHistory')).some((event)=>event.action==='ended'));
    undo.destroy();
    console.log('FHub Live: three independent Auth accounts and Yjs clients; convergence, own undo, reconnect, durable restart, concurrent structure, permissions, history, and confirmed publish.');
  } finally { await new Promise((resolve)=>listener.close(resolve)); }
}

run().catch((error)=>{console.error(error);process.exitCode=1;});
