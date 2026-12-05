'use strict';

const {app,BrowserWindow,BrowserView,session}=require('electron');
const {spawn}=require('node:child_process');
const http=require('node:http');
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {PreviewProxy,createPreview}=require('../fhub/runtime-preview.cjs');

const bind=(server)=>new Promise((resolve,reject)=>{
  server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));
});
const close=(server)=>new Promise((resolve)=>server.close(resolve));

app.whenReady().then(async()=>{
  let outside=0;
  const foreign=http.createServer((_req,res)=>{outside++;res.end('external marker');});
  const foreignPort=await bind(foreign);
  const own=http.createServer((req,res)=>{
    if(req.url==='/fixture.js'){
      res.writeHead(200,{'Content-Type':'text/javascript'});
      res.end(`document.querySelector('button').onclick=()=>document.querySelector('output').textContent='clicked';
      fetch('http://127.0.0.1:${foreignPort}/test').catch(()=>document.body.dataset.foreign='blocked');`);
      return;
    }
    res.writeHead(200,{'Content-Type':'text/html'});
    res.end('<!doctype html><button>Click</button><output>initial</output><script src="/fixture.js"></script>');
  });
  const controlPort=await bind(own);
  const holder=http.createServer();
  const free=await bind(holder);await close(holder);
  const simulated={process:(args)=>spawn(process.execPath,[...args.slice(1,-1),String(controlPort)],{
    stdio:['pipe','pipe','pipe'],env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}})};
  const proxy=new PreviewProxy(simulated,free,()=>{});
  const window=new BrowserWindow({width:840,height:640,show:true});
  await window.loadURL('data:text/html,Parent');
  console.log('Parent loaded');
  const signals=[];
  await proxy.start();
  console.log('Loopback bound',await proxy.ready());
  const view=createPreview({BrowserView,session,window,proxy,emit:(entry)=>{signals.push(entry);console.log('Preview event',entry);}});
  try{
    view.bounds({x:0,y:0,width:650,height:460});
    console.log('Preview attached');
    const guest=window.getBrowserViews()[0].webContents;
    let loaded=false;
    for(let n=0;n<12;n++){
      if(await Promise.race([guest.executeJavaScript("document.querySelector('output')?.textContent==='initial'").catch(()=>false),delay(900,false)])){loaded=true;break;}
      await delay(100);
    }
    assert(loaded,JSON.stringify(signals));
    console.log('Guest loaded');
    await guest.executeJavaScript("document.querySelector('button').click()");
    assert.equal(await guest.executeJavaScript("document.querySelector('output').textContent"),'clicked');
    assert.deepEqual(await guest.executeJavaScript("({require:typeof require,ipc:typeof fhub,launcher:typeof launcher,webrtc:typeof RTCPeerConnection})"),
      {require:'undefined',ipc:'undefined',launcher:'undefined',webrtc:'undefined'});
    assert.equal(await guest.executeJavaScript("document.body.dataset.foreign"),'blocked');
    assert.equal(outside,0);
    view.bounds({x:0,y:0,width:390,height:460});
    assert.equal(await guest.executeJavaScript('innerWidth'),390);
    view.bounds(null);
    assert.equal(window.getBrowserViews().length,0);
    console.log('Interactive BrowserView: click, separate renderer, no privileged IPC, blocked foreign loopback and responsive width.');
  }catch(error){console.error(error);throw error;}finally{view.destroy();proxy.stop();window.destroy();own.closeAllConnections();foreign.closeAllConnections();await close(own);await close(foreign);}
  app.exit(0);
}).catch((error)=>{console.error(error);app.exit(1);});
setTimeout(()=>{console.error('Preview smoke test timed out');app.exit(1);},25000).unref();
