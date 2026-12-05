'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createUpdates}=require('../launcher-updates.cjs');

test('only an explicit confirmed restart installs a downloaded update, with a second pending-draft check',async()=>{
  const updater=new EventEmitter();
  let installs=0, cleanup=0, pending=false, answer=0, changeDuringConfirmation=false, changeDuringCleanup=false, detail;
  updater.quitAndInstall=()=>{installs++;};
  const window={isDestroyed:()=>false};
  const updates=createUpdates({updater,getWindow:()=>window,emit:()=>{},log:{warn(){}},
    dialog:{showMessageBox:async(_window,options)=>{
      detail=options.detail;
      pending=changeDuringConfirmation;
      return {response:answer};
    }},getWork:()=>({live:true,pending,runtime:true,stopRuntime:async()=>{cleanup++;if(changeDuringCleanup)pending=true;}})});
  assert.equal(updater.autoInstallOnAppQuit,false);
  assert.equal((await updates.install()).ok,false);
  updater.emit('update-downloaded',{version:'1.2.9',releaseNotes:'<p>Changes</p>'});
  assert.equal(updates.status().notes,'Changes');
  assert.equal(installs,0);
  pending=true;
  assert.match((await updates.install()).message,/сохранения/);
  pending=false;
  assert.equal((await updates.install()).canceled,true);
  answer=1;
  changeDuringConfirmation=true;
  assert.equal((await updates.install()).ok,false);
  assert.equal(installs,0);
  pending=false;
  changeDuringConfirmation=false;
  changeDuringCleanup=true;
  assert.equal((await updates.install()).ok,false);
  assert.equal(installs,0);
  pending=false;
  changeDuringCleanup=false;
  assert.equal((await updates.install()).ok,true);
  assert.match(detail,/Live/);
  assert.match(detail,/Runtime/);
  assert.equal(installs,1);
  assert.equal(cleanup,2);
});

test('update checks coalesce while in flight and errors expose no provider data',async()=>{
  const updater=new EventEmitter();
  let checks=0, finish;
  updater.checkForUpdates=()=>{checks++;return new Promise((_resolve,reject)=>{finish=reject;});};
  const updates=createUpdates({updater,emit:()=>{},log:{warn(){}},getWindow:()=>null});
  const first=updates.check();
  const second=updates.check();
  await Promise.resolve();
  finish(new Error('private request'));
  assert.deepEqual(await Promise.all([first,second]),[{ok:false},{ok:false}]);
  assert.equal(checks,1);
  assert.deepEqual(updates.status(),{state:'error',downloaded:false});
});

test('stable background sections and Live tabs avoid DOM replacement',async()=>{
  const {mountSection,paintIfChanged}=await import('../fhub/stability.mjs');
  const view={};
  let mounts=0, paints=0;
  const container={childNodes:[],replaceChildren(...nodes){mounts++;this.childNodes=nodes;}};
  for(let n=0;n<100;n++)mountSection(container,[view]);
  assert.equal(mounts,1);
  mountSection(container,[{}]);
  assert.equal(mounts,2);
  let signature='';
  for(let n=0;n<100;n++)signature=paintIfChanged(signature,'pending',()=>paints++);
  signature=paintIfChanged(signature,'confirmed',()=>paints++);
  assert.equal(paints,2);
});

test('messages are recovered in order after missing more than one page',async()=>{
  const {recoverMessages}=await import('../fhub/comms-history.mjs');
  const run=(maxPages)=>recoverMessages({newest:10,latest:records.slice(-45),maxPages,
    loadBefore:async(edge)=>records.filter(({seq})=>seq<edge).slice(-45)});
  const records=Array.from({length:120},(_,i)=>({seq:i+1}));
  assert.deepEqual(await run(8),{messages:records.slice(10),gap:false});
  assert.deepEqual(await run(1),{messages:records.slice(-45),gap:true});
});


test('card game installer preserves the current build on failure and stages a complete replacement',async(t)=>{
  const fs=require('node:fs/promises');
  const path=require('node:path');
  const os=require('node:os');
  const {installGameArchive,entryFile,isInside}=require('../launcher-game-files.cjs');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'fhub-rc-game-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const current=path.join(directory,'current');
  await fs.mkdir(current);
  await fs.writeFile(path.join(current,'index.html'),'Previously installed build');
  const archive=path.join(directory,'game.zip');
  const write=(fixture)=>fs.writeFile(archive,Buffer.from(fixture,'base64'));
  await write('UEsDBBQAAAAIAEl0hV20OZ4RGQAAABcAAAANAAAAYXNzZXRzL2FwcC5qc0vOzyvOz0nVy8lP11BKy6woKS1KVdK0BgBQSwECFAMUAAAACABJdIVdtDmeERkAAAAXAAAADQAAAAAAAAAAAAAAgAEAAAAAYXNzZXRzL2FwcC5qc1BLBQYAAAAAAQABADsAAABEAAAAAAA=');
  await assert.rejects(installGameArchive(archive,current),/index.html/);
  assert.equal(await fs.readFile(path.join(current,'index.html'),'utf8'),'Previously installed build');
  await write('UEsDBBQAAAAIAEl0hV0Oqm5qHAAAAB4AAAAKAAAAaW5kZXguaHRtbLMpySzJSbULLUhJLElNUUjLrCgpLUq10YcIAwBQSwMEFAAAAAgASXSFXbQ5nhEZAAAAFwAAAA0AAABhc3NldHMvYXBwLmpzS87PK87PSdXLyU/XUErLrCgpLUpV0rQGAFBLAQIUAxQAAAAIAEl0hV0Oqm5qHAAAAB4AAAAKAAAAAAAAAAAAAACAAQAAAABpbmRleC5odG1sUEsBAhQDFAAAAAgASXSFXbQ5nhEZAAAAFwAAAA0AAAAAAAAAAAAAAIABRAAAAGFzc2V0cy9hcHAuanNQSwUGAAAAAAIAAgBzAAAAiAAAAAAA');
  await installGameArchive(archive,current);
  assert.match(await fs.readFile(path.join(current,'index.html'),'utf8'),/Updated fixture/);
  assert.match(await fs.readFile(path.join(current,'assets','app.js'),'utf8'),/fixture/);
  assert.deepEqual((await fs.readdir(directory)).sort(),['current','game.zip']);
  assert.throws(()=>entryFile({fileName:'shortcut',externalFileAttributes:0xa0000000}),/тип файла/);
  assert(!isInside(current,path.join(directory,'current-other','index.html')));
});

test('launcher downloads only keep credential headers on same-origin redirects',()=>{
  const {redirectHeaders,githubCredentials}=require('../launcher-game-files.cjs');
  const origin='https://api.github.com/repos/studio/game';
  const headers={authorization:'mock', 'PrIvAtE-ToKeN':'mock', cookie:'mock'};
  assert.deepEqual(redirectHeaders(origin,'https://api.github.com/another',headers),headers);
  assert.deepEqual(redirectHeaders(origin,'https://release-assets.githubusercontent.com/file',headers),{});
  assert.deepEqual(redirectHeaders(origin,'https://api.github.com:8443/path',headers),{});
  assert.deepEqual(githubCredentials(origin,headers),headers);
  assert.deepEqual(githubCredentials('https://localhost:9000/private',headers),{});
  assert.deepEqual(githubCredentials('https://api.github.com:8443/path',headers),{});
});
