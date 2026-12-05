'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {createComms,safeNativeFile}=require('../fhub/comms-main.cjs');
const context={room:'a0000000-0000-4000-8000-000000000001',call:'a0000000-0000-4000-8000-000000000002',device:'a0000000-0000-4000-8000-000000000003'};

test('media grants are narrow, one-shot, and restricted to the authenticated launcher frame',async()=>{
  const launcherFile=path.resolve('index.html');
  const frame={url:pathToFileURL(launcherFile).href};
  const contents={mainFrame:frame};
  const window={webContents:contents,isDestroyed:()=>false};
  const source={id:'screen:2:0',name:'Test monitor',thumbnail:{isEmpty:()=>true}};
  const bridge=createComms({getWindow:()=>window,launcherFile,desktopCapturer:{getSources:async()=>[source]}});
  const session={client:{rpc:async()=>({data:{}})}};
  assert.equal(bridge.allowMedia(contents,{isMainFrame:true,mediaTypes:['audio']}),false);
  assert.equal(bridge.checkDisplay(contents,{isMainFrame:true}),false);
  await bridge.handle(session,{...context,op:'mediaGrant',kind:'microphone'},frame,()=>true);
  assert.equal(bridge.checkMedia(contents,{isMainFrame:true,mediaType:'video'}),false);
  assert.equal(bridge.checkMedia(contents,{isMainFrame:true,mediaType:'audio'}),true);
  assert.equal(bridge.allowMedia(contents,{isMainFrame:true,mediaTypes:['audio']}),true);
  assert.equal(bridge.allowMedia(contents,{isMainFrame:true,mediaTypes:['audio']}),false);
  await assert.rejects(bridge.handle(session,{...context,op:'displaySources'},frame,()=>false),/Сеанс/);
  const batch=await bridge.handle(session,{...context,op:'displaySources'},frame,()=>true);
  await assert.rejects(bridge.handle(session,{...context,op:'displayGrant',token:batch.token,source:'screen:99:0'},frame,()=>true),/Источник/);
  const active=await bridge.handle(session,{...context,op:'displaySources'},frame,()=>true);
  await bridge.handle(session,{...context,op:'displayGrant',token:active.token,source:source.id},frame,()=>true);
  assert.equal(bridge.checkDisplay(contents,{isMainFrame:false}),false);
  assert.equal(bridge.checkDisplay(contents,{isMainFrame:true}),true);
  const request={frame,userGesture:true,videoRequested:true,audioRequested:false};
  bridge.share(request,(result)=>assert.equal(result.video,source));
  bridge.share(request,(result)=>assert.deepEqual(result,{}));
});

test('attachment suggestions avoid reserved Windows names and control characters',()=>{
  assert.equal(safeNativeFile('CON.pdf'),'_CON.pdf');
  assert.equal(safeNativeFile('one\nscript.js'),'one_script.js');
  assert.equal(safeNativeFile('..'),'attachment');
  assert.equal(safeNativeFile('/tmp/private/file.txt'),'file.txt');
});

test('each peer pair has exactly one initiator, and removing a participant stops its connection',async()=>{
  const { CallMesh,initiates,screenModes }=await import('../fhub/comms-rtc.mjs');
  assert.notEqual(initiates('a','b'),initiates('b','a'));
  assert.deepEqual(screenModes['1080p60'].slice(0,3),[1920,1080,60]);
  const closes=[],removed=[];
  const mesh=new CallMesh({me:'b',configuration:{},emit:()=>{},onError:assert.fail,onConnection:()=>{},
    onStream:(id,slot,stream)=>{if(!stream)removed.push([id,slot]);},
    create:()=>({signalingState:'stable',close(){this.signalingState='closed';closes.push(this);}})});
  mesh.update([{member_id:'a',device:'a1'}]);
  assert.equal(mesh.members.size,1);
  mesh.update([]);
  assert.equal(closes.length,1);
  assert.equal(removed.length,4);
  assert.equal(mesh.members.size,0);
});
