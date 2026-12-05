const {app,BrowserWindow}=require('electron');
const fs=require('node:fs/promises');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const profile=require('node:fs').mkdtempSync(path.join(os.tmpdir(),'fhub-rc-bench-'));
app.setPath('userData',profile);
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false}});
 const source=(await fs.readFile(path.join(__dirname,'../fhub/stability.mjs'),'utf8')).replace('export function mountSection','function mountSection').replace('export function paintIfChanged','function paintIfChanged');
 await win.loadURL('data:text/html,<main></main>');
 const result=await win.webContents.executeJavaScript(`(()=>{
  ${source}
  let disconnects=0;
  customElements.define('work-view',class extends HTMLElement{disconnectedCallback(){disconnects++;}});
  function run(variant) {
    const host=document.createElement('main');
    const view=document.createElement('work-view');
    for(let i=0;i<80;i++){const node=document.createElement('button');node.textContent='File '+i;view.append(node);}
    document.body.append(host);
    const stable=document.createElement('section');
    stable.append(view);host.append(stable);
    disconnects=0;
    const began=performance.now();
    for(let i=0;i<2500;i++){
      if(variant==='before') {const section=document.createElement('section');section.append(view);host.replaceChildren(section);}
      else mountSection(host,[stable]);
    }
    const value={elapsedMs:+(performance.now()-began).toFixed(2),disconnects};
    host.remove();
    return value;
  }
  run('before');run('after');
  const baseline=[], changed=[];
  for(let i=0;i<7;i++){
    if(i%2){changed.push(run('after'));baseline.push(run('before'));}
    else{baseline.push(run('before'));changed.push(run('after'));}
  }
  return {baseline,changed,version:navigator.userAgent};
 })()`);
 assert(result.baseline.every((row)=>row.disconnects===2500));
 assert(result.changed.every((row)=>row.disconnects===0));
 console.log(JSON.stringify(result));
 win.destroy();
 app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
