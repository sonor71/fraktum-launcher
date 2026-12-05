'use strict';
// Run with Electron and a display. Only audio uses a deterministic fake capture device.
const assert=require('node:assert/strict');
const path=require('node:path');
const {app,BrowserWindow,desktopCapturer,dialog,ipcMain,Notification}=require('electron');
const {createComms}=require('../fhub/comms-main.cjs');

const fixture=path.join(__dirname,'fixtures','fhub-comms-media.html');
const members=new Map();
const auth={client:{rpc:async (name,{op})=>name==='fhub_comms'&&op==='media'?{data:{}}:{error:{message:'Unexpected fixture request'}}}};
const sleep=(time)=>new Promise((resolve)=>setTimeout(resolve,time));
const displayOnly=process.argv.includes('--display-only');
const audioOnly=process.argv.includes('--audio-only');
if(!displayOnly)app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-features','WebRtcHideLocalIpsWithMdns');
const current=(sender)=>[...members.values()].find((item)=>item.window.webContents===sender);
ipcMain.handle('comms-fixture-command',(event,input)=>{
  const client=current(event.sender);
  assert(client&&event.senderFrame===client.window.webContents.mainFrame);
  return client.permissions.handle(auth,input,event.senderFrame,()=>true);
});
ipcMain.handle('comms-fixture-signal',(event,{to,payload})=>{
  const client=current(event.sender);
  assert(client&&event.senderFrame===client.window.webContents.mainFrame);
  members.get(to)?.window.webContents.send('comms-fixture-signal',{sender:client.id,device:client.id,payload});
});
const run=(id,js,gesture=false)=>members.get(id).window.webContents.executeJavaScript(js,gesture);
async function until(search,explain) {
  for(let turn=0;turn<90;turn++){if(await search())return;await sleep(200);}
  throw new Error(explain);
}

app.whenReady().then(async()=>{
  const ids=['a','b','c'];
  for(const [index,id] of ids.entries()) {
    const window=new BrowserWindow({title:'FHub test '+id,width:435,height:255,x:35+index*460,y:90,
      webPreferences:{partition:'fhub-test-'+id,contextIsolation:true,nodeIntegration:false,
        preload:path.join(__dirname,'fixtures','fhub-comms-media-preload.cjs')}});
    window.webContents.on('console-message',(_event,level,message)=>{if(level>=2)console.error(id,message);});
    const permissions=createComms({dialog,desktopCapturer,Notification,getWindow:()=>window,launcherFile:fixture,getConfig:()=>({})});
    const session=window.webContents.session;
    session.setPermissionCheckHandler((contents,permission,_origin,details)=>
      (permission==='media'&&permissions.checkMedia(contents,details)) ||
      (permission==='display-capture'&&permissions.checkDisplay(contents,details)) ||
      (permission==='fullscreen'&&permissions.fullscreen(contents,details)));
    session.setPermissionRequestHandler((contents,permission,callback,details)=>callback(
      (permission==='media'&&permissions.allowMedia(contents,details)) ||
      (permission==='display-capture'&&permissions.checkDisplay(contents,details)) ||
      (permission==='fullscreen'&&permissions.fullscreen(contents,details))));
    session.setDisplayMediaRequestHandler((request,callback)=>permissions.share(request,callback));
    members.set(id,{id,window,permissions});
    await window.loadFile(fixture);
    await until(()=>run(id,'Boolean(window.ready)'), 'Fixture did not load');
  }
  assert.equal(await run('a','window.unauthorizedMic()',true),true);
  const roster=ids.map((id)=>({member_id:id,device:id}));
  for(const id of ids) await run(id,`window.join(${JSON.stringify(id)},[])`);
  await Promise.all(ids.map((id)=>run(id,`window.joinMesh(${JSON.stringify(roster)})`)));
  if(!displayOnly){
    await Promise.all(ids.map((id)=>run(id,'window.mic()',true)));
    await until(async()=>{
      const participants=await Promise.all(ids.map((id)=>run(id,'window.metrics()')));
      return participants.every((result)=>Object.keys(result).length===2 && Object.values(result).every((item)=>item.state==='connected'&&item.audio));
    },'Three independent Electron peers did not exchange RTP audio');
    await run('b','window.mute()');
    assert.equal(await run('b','window.muted()'),true);
    await run('a','window.camera()',true);
    await until(async()=> {
      const pair=await Promise.all(['b','c'].map((id)=>run(id,'window.metrics()')));
      return pair.every((metrics)=>metrics.a?.video);
    }, 'Both remote clients must decode fixture camera RTP');
    console.log('Three independent Electron peers exchanged audio, decoded camera RTP, toggled mute and rejected unauthorized microphone.');
  }
  if(!audioOnly) {
  members.get('a').window.show();
  members.get('a').window.focus();
  await until(()=>run('a','document.hasFocus()'),'Capture window never acquired focus');
  const sources=await run('a','window.sources()');
  console.log('Available fixture sources:', sources.sources.map(({name,id})=>({name,id})));
  for(const source of ['screen','window']) {
    const selected=sources.sources.find((item)=>source==='screen'?item.screen:!item.screen&&item.name.includes('separate')) ||
      sources.sources.find((item)=>source==='window'&&!item.screen);
    assert(selected,'Missing '+source+' source');
    await run('a',`window.prepare(${JSON.stringify({token:sources.token})},${JSON.stringify({id:selected.id})})`);
    const point=await run('a','window.captureResult=null;window.captureButton()');
    const contents=members.get('a').window.webContents;
    contents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});
    contents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...point});
    await until(()=>run('a','Boolean(window.captureResult)'),'Capture button did not receive user activation');
    const outcome=await run('a','window.captureResult');
    if(outcome.error)throw new Error(outcome.error);
    const capture=outcome.settings;
    assert(capture.width>100 && capture.height>100);
    assert.equal(capture.displaySurface,source==='screen'?'monitor':'window');
    await until(async()=> {
      const [b,c]=await Promise.all(['b','c'].map((id)=>run(id,'window.metrics()')));
      return b.a?.video && c.a?.video;
    },'Remote clients did not decode frames from '+source);
    console.log(`Captured ${source} ${capture.width}x${capture.height} through Electron, video decoded by both remote peers.`);
    Object.assign(sources,await run('a','window.sources()'));
  }
  members.get('b').window.focus();
  await until(()=>run('b','document.hasFocus()'),'Remote view never acquired focus');
  await run('b','window.remoteFullscreen()',true);
  assert(await run('b','Boolean(document.fullscreenElement)'));
  await run('b','document.exitFullscreen()');
  console.log('Remote video entered and exited fullscreen.');
  }
  for(const id of ids){
    const stopped=await run(id,'window.stopAll()');
    assert.equal(stopped.peers,0);
    assert(stopped.tracks.every((state)=>state==='ended'));
  }
  console.log('All media tracks and peer connections closed.');
  app.exit(0);
}).catch((error)=>{console.error(error);app.exit(1);});
setTimeout(()=>{console.error('Media integration test timed out');app.exit(1);},80000).unref();
