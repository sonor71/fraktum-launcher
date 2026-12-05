'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const http=require('node:http');
const {setTimeout:delay}=require('node:timers/promises');
const {Container,config,command}=require('../fhub/runtime-docker.cjs');
const {PreviewProxy}=require('../fhub/runtime-preview.cjs');

const bind=()=>new Promise((resolve,reject)=>{
  const server=http.createServer();
  server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server));
});
async function port(){
  const server=await bind();
  const number=server.address().port;
  await new Promise((resolve)=>server.close(resolve));
  return number;
}
async function ready(proxy){
  for(let n=0;n<65;n++){if(await proxy.ready())return;await delay(400);}
  throw new Error('HTTP application never became ready');
}
const fetchPage=(proxy,route='/')=>fetch(proxy.origin+route,{headers:{'x-fhub-preview':proxy.key}});
const files=(entries)=>entries.map(([path,content])=>({path,content:Buffer.from(content).toString('base64')}));
const running=new Set();
async function make(memory=768){
  const settings=config({port:await port(),memory});
  const container=new Container(settings,(_level,text)=>process.stdout.write(text+'\n'));
  running.add(container);
  await container.start();
  return container;
}
function awaitTerminal(child){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(new Error('PTY did not answer'));},7000);
    let output='';
    for(const stream of [child.stdout,child.stderr])stream.on('data',(chunk)=>{
      output+=chunk.toString();
      if(output.includes('TTY_VERIFIED')){clearTimeout(timer);child.stdin.end('exit\n');resolve();}
    });
    child.on('error',reject);
    child.stdin.write("if test -t 0; then printf 'TTY_%s\\n' VERIFIED; fi\n");
  });
}

async function main(){
  const staticBox=await make();
  const proxy=new PreviewProxy(staticBox,staticBox.settings.port,()=>{});
  try{
    await proxy.start();
    await staticBox.write(files([['index.html','<h1>Isolated static fixture</h1>']]));
    staticBox.serve();
    await ready(proxy);
    assert.equal((await fetch(proxy.origin)).status,403);
    assert.match(await (await fetchPage(proxy)).text(),/Isolated static fixture/);
    await staticBox.write(files([['index.html','<h1>Confirmed update</h1>']]));
    assert.match(await (await fetchPage(proxy)).text(),/Confirmed update/);
    const held=await bind();
    try {await assert.rejects(new PreviewProxy(staticBox,held.address().port,()=>{}).start(),/Порт занят/);}
    finally {held.close();}
    const settings=JSON.parse(await staticBox.run(['inspect','--format','{{json .HostConfig}}',staticBox.name]));
    assert.equal(settings.NetworkMode,'none');assert.equal(settings.ReadonlyRootfs,true);assert.equal(settings.Privileged,false);
    assert.equal(settings.PidsLimit,96);assert.deepEqual(settings.CapDrop,['ALL']);
    assert.equal(settings.Binds,null);assert.equal(settings.NanoCpus,1500000000);
    assert.equal(settings.Memory,768*1024*1024);
    const inside=JSON.parse(await staticBox.exec(['node','-e',
      "const fs=require('node:fs');let readonly=false;try{fs.writeFileSync('/mnt/runtime-probe','hello')}catch(e){readonly=e.code==='EROFS'||e.code==='EACCES'};console.log(JSON.stringify({uid:process.getuid(),readonly,noSocket:!fs.existsSync('/var/run/docker.sock'),noHost:!fs.existsSync('/workspace')}));"]));
    assert.deepEqual(inside,{uid:1000,readonly:true,noSocket:true,noHost:true});
    await awaitTerminal(staticBox.process(['script','-q','-c','exec /bin/sh -i','/dev/null']));
    console.log('HTML startup and update, protected HTTP, occupied port, a real container PTY and isolation verified.');
  }finally{proxy.stop();await staticBox.stop();}
  assert.notEqual((await command(staticBox.binary,['inspect',staticBox.name])).code,0);

  const viteBox=await make();
  const viteProxy=new PreviewProxy(viteBox,viteBox.settings.port,()=>{});
  try {
    const fixture=path.join(__dirname,'fixtures/runtime-vite');
    const material=await Promise.all((await fs.readdir(fixture)).map(async(name)=>[name,await fs.readFile(path.join(fixture,name))]));
    await viteBox.write(files(material));
    await viteBox.install(new Map(material).get('package-lock.json'));
    await viteBox.exec(['npm','run','test'],{timeout:50000});
    await viteBox.exec(['npm','run','build'],{timeout:65000});
    assert.match(await viteBox.exec(['cat','/work/dist/index.html']),/assets\//);
    await viteProxy.start();
    const child=viteBox.process(['npm','run','dev','--','--host','127.0.0.1','--port',String(viteBox.settings.port),'--strictPort']);
    child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);
    await ready(viteProxy);
    assert.match(await (await fetchPage(viteProxy)).text(),/FHub Runtime Vite/);
    const old=await(await fetchPage(viteProxy,'/src.jsx')).text();
    assert.match(old,/Runtime count/);
    await viteBox.write(files([['src.jsx',new Map(material).get('src.jsx').toString().replace('Runtime count','Updated React')]]));
    for(let n=0;n<25;n++){
      if((await(await fetchPage(viteProxy,'/src.jsx?t='+Date.now())).text()).includes('Updated React'))break;
      assert(n<24,'Live update did not reach Vite');
      await delay(240);
    }
    console.log('Offline npm installation, React/Vite live startup, source update, build artifact and real exit-code tests verified.');
  }finally{viteProxy.stop();await viteBox.stop();}
  assert.notEqual((await command(viteBox.binary,['inspect',viteBox.name])).code,0);
}
main().catch((error)=>{console.error(error);process.exitCode=1;}).finally(async()=>{for(const entry of running)await entry.stop();});
