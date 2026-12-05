'use strict';

const {createClient}=require('@supabase/supabase-js');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const WebSocket=require('ws');

const {API_URL,DB_URL,ANON_KEY,SERVICE_ROLE_KEY}=process.env;
if (![API_URL,DB_URL].every((value)=>value&&new URL(value).hostname==='127.0.0.1') || !ANON_KEY || !SERVICE_ROLE_KEY) {
  throw new Error('Use an isolated local Supabase from supabase status -o env.');
}
const options={auth:{persistSession:false,autoRefreshToken:false},realtime:{transport:WebSocket}};
const admin=createClient(API_URL,SERVICE_ROLE_KEY,options);
const clients=[];
function ok(response){assert.ifError(response.error);return response.data;}
const sql=(command)=>execFileSync('psql',[DB_URL,'-v','ON_ERROR_STOP=1','-c',command],{stdio:'pipe'});

async function account(name,role) {
  const email=`${name}-${randomUUID()}@example.org`;
  const {user}=ok(await admin.auth.admin.createUser({email,email_confirm:true}));
  const magic=ok(await admin.auth.admin.generateLink({type:'magiclink',email}));
  const client=createClient(API_URL,ANON_KEY,options);
  const {session}=ok(await client.auth.verifyOtp({type:'magiclink',token_hash:magic.properties.hashed_token}));
  await client.realtime.setAuth(session.access_token);
  if(role)sql(`insert into public.fhub_members(id,name,role) values('${user.id}','${name}','${role}');`);
  clients.push(client);
  return {id:user.id,device:randomUUID(),client,name};
}

async function action(subject,op,args={},errorCode) {
  const response=await subject.client.rpc('fhub_comms',{op,args});
  if(errorCode){assert.equal(response.error?.code,errorCode,JSON.stringify({op,response}));return null;}
  return ok(response);
}

async function updates(subject) {
  const received=[];
  const channel=subject.client.channel('comms-ci-'+randomUUID()).on('postgres_changes',
    {schema:'public',table:'fhub_comms_wake',event:'*',filter:'recipient=eq.'+subject.id},({new:item})=>received.push(item));
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Realtime subscription timeout')),10000);
    channel.subscribe((status)=>{
      if(status==='SUBSCRIBED'){clearTimeout(timer);resolve();}
      else if(['CHANNEL_ERROR','TIMED_OUT'].includes(status)){clearTimeout(timer);reject(new Error(status));}
    });
  });
  return received;
}

async function when(test) {
  for(let i=0;i<60;i++){if(test())return;await new Promise((resolve)=>setTimeout(resolve,125));}
  assert.fail('Realtime event not received');
}

async function main(){
  // Emulate an older permissive policy on a shared Supabase project.
  sql("create policy ci_comms_legacy_read on storage.objects for select to public using (bucket_id='fhub-comms');");
  const [owner,b,c,guest]=await Promise.all([account('Owner','owner'),account('Zhenya','developer'),account('Bogdan','developer'),account('Guest')]);
  const project=ok(await owner.client.rpc('fhub_save_entry',{entry_kind:'project',entry_project:null,entry_parent:null,
    entry_title:'Communication CI '+randomUUID(),entry_body:'',entry_attrs:{status:'active'},entry_id:null,expected_revision:null,remove_entry:false}));
  for(const member of [b,c])ok(await owner.client.rpc('fhub_set_project_member',{target_project:project.id,target_member:member.id,granted:true}));
  const inbound=await updates(b);
  const dm=await action(owner,'create',{kind:'dm',member:b.id});
  assert.equal((await action(b,'create',{kind:'dm',member:owner.id})).id,dm.id);
  const scoped={room:dm.id};
  const first={...scoped,message:randomUUID(),text:'Привет @Zhenya'};
  const sent=await action(owner,'send',first);
  await when(()=>inbound.some((item)=>item.room_id===dm.id && item.reason==='mention'));
  const retried=await action(owner,'send',first);
  assert.deepEqual(retried,sent);
  await action(b,'send',{...scoped,message:randomUUID(),text:'Ответ',reply:sent.id});
  await action(b,'react',{...scoped,message:sent.id,emoji:'👍'});
  await action(b,'mark',{...scoped,seen:sent.seq});
  await action(owner,'edit',{...scoped,message:sent.id,text:'Исправленный текст'});
  await action(owner,'pin',{...scoped,message:sent.id});
  const afterRestart=await action(b,'history',scoped);
  assert.equal(afterRestart[0].text,'Исправленный текст');
  assert.equal(afterRestart[0].reactions[0].emoji,'👍');
  assert.equal(afterRestart[1].reply,sent.id);
  assert.equal((await action(b,'history',{...scoped,pinned:true})).length,1);
  assert.equal((await action(b,'search',{...scoped,query:'Исправленный'}))[0].id,sent.id);
  await action(c,'history',scoped,'PT403');
  await action(guest,'history',scoped,'PT403');
  assert((await c.client.from('fhub_comms_messages').select('text')).error);

  const group=await action(owner,'create',{kind:'group',title:'Development'});
  await action(owner,'invite',{room:group.id,member:b.id,admin:true});
  await action(b,'invite',{room:group.id,member:c.id});
  const bytes=Buffer.from('file attachment');
  const slot=await action(owner,'reserve',{room:group.id,name:'test.txt',bytes:bytes.length});
  ok(await owner.client.storage.from('fhub-comms').upload(slot.key,bytes,{contentType:'text/plain',upsert:false}));
  await action(owner,'send',{room:group.id,message:randomUUID(),text:'Attached',files:[slot.id]});
  const file=await action(b,'download',{room:group.id,file:slot.id});
  assert.equal(await ok(await b.client.storage.from('fhub-comms').download(file.key)).text(),'file attachment');
  assert((await guest.client.storage.from('fhub-comms').download(file.key)).error);
  const anonymous=createClient(API_URL,ANON_KEY,options);
  assert((await anonymous.storage.from('fhub-comms').download(file.key)).error);
  assert((await owner.client.storage.from('fhub-comms').download(slot.key)).data);
  await action(b,'leave',{room:group.id});
  await action(b,'history',{room:group.id},'PT403');
  assert((await b.client.storage.from('fhub-comms').download(file.key)).error);

  const room=await action(owner,'create',{kind:'channel',title:'Project text',project:project.id});
  await action(owner,'send',{room:room.id,message:randomUUID(),text:'Project message'});
  assert.equal((await action(c,'history',{room:room.id})).length,1);
  const voice=await action(owner,'create',{kind:'voice',title:'Project voice',project:project.id});
  const session=await action(owner,'start',{room:voice.id,device:owner.device});
  const common={room:voice.id,call:session.id};
  await action(b,'join',{...common,device:b.device});
  await action(c,'join',{...common,device:c.device});
  await action(guest,'join',{...common,device:guest.device},'PT403');
  const state=(person,media={})=>action(person,'callState',{...common,device:person.device,media});
  assert.equal((await state(owner)).peers.length,3);
  await action(owner,'signal',{...common,device:owner.device,member:b.id,peer:b.device,payload:{kind:'offer',sdp:'test only'}});
  assert.equal((await state(b)).signals[0].payload.kind,'offer');
  assert.equal((await state(c)).signals.length,0);
  await action(b,'media',{...common,device:randomUUID()},'PT410');
  await state(b,{mic:true});
  assert.equal((await state(c)).peers.find((entry)=>entry.member_id===b.id).media.mic,true);
  ok(await owner.client.rpc('fhub_set_project_member',{target_project:project.id,target_member:b.id,granted:false}));
  await action(b,'history',{room:room.id},'PT403');
  await action(b,'callState',{...common,device:b.device},'PT403');
  assert.equal((await state(c)).peers.length,2);
  assert.deepEqual(ok(await b.client.from('fhub_comms_wake').select('room_id').eq('room_id',voice.id)),[]);
  await action(c,'leaveCall',{...common,device:c.device});
  await action(owner,'leaveCall',{...common,device:owner.device});
  await action(owner,'callState',{...common,device:owner.device},'PT410');
  console.log('FHub communication: independent Supabase Auth clients, private chat/realtime, attachments, channel and call authorization, private signaling, revocation and the shared Storage fence.');
}
main().catch((error)=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  sql('drop policy if exists ci_comms_legacy_read on storage.objects;');
  for(const client of clients){await client.removeAllChannels();client.realtime.disconnect();}
});
