'use strict';

const {spawn}=require('node:child_process');
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');

const image='fhub-runtime:node22';
const managedPrefix='fhub-runtime-';
const maxOutput=1024*1024;
const memoryOptions=[512,768,1024,1536];
const cliEnv=Object.fromEntries(['PATH','HOME','USERPROFILE','SystemRoot','WINDIR','TEMP','TMP','APPDATA','LOCALAPPDATA']
  .filter((name)=>process.env[name]).map((name)=>[name,process.env[name]]));
const secret=/(?:token|secret|password|credential|private|api[_-]?key|authorization)/i;
const runName=/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,60}$/;
const configuredEnv=/^(?:APP_|VITE_|NEXT_PUBLIC_|PUBLIC_)[A-Z0-9_]{1,60}$/;
const validPort=(value)=>Number.isInteger(value)&&value>=1024&&value<=65535;
const allowedFile=/^(?:(?![.]{1,2}(?:\/|$))[^\x00-\x1f\\:*?"<>|]+)$/u;

function inputPath(value,root=false) {
  if(root&&value==='')return '';
  if(typeof value!=='string'||value.length>512||!value.split('/').every((part)=>part.length<=160&&allowedFile.test(part)&&!/[. ]$/.test(part))) {
    throw new Error('Недопустимый путь Runtime');
  }
  return value;
}

function config(input={}) {
  if(!input||Object.getPrototypeOf(input)!==Object.prototype)throw new Error('Некорректная конфигурация');
  const cwd=inputPath(input.cwd||'',true);
  const preset=input.preset||'auto';
  if(!['auto','static','npm'].includes(preset))throw new Error('Выберите поддерживаемый тип проекта');
  const port=input.port??4173;
  const memory=input.memory??768;
  const minutes=input.minutes??30;
  if(!validPort(port)||!memoryOptions.includes(memory)||!Number.isInteger(minutes)||minutes<1||minutes>120)throw new Error('Некорректные лимиты Runtime');
  const scripts={};
  for(const name of ['dev','build','test']){
    const value=input[name]||name;
    if(typeof value!=='string'||!runName.test(value))throw new Error('Укажите имя npm-скрипта без аргументов');
    scripts[name]=value;
  }
  const env=input.env??{};
  if(!env||Object.getPrototypeOf(env)!==Object.prototype||Object.keys(env).length>20||
    Object.entries(env).some(([name,value])=>!configuredEnv.test(name)||secret.test(name)||
      typeof value!=='string'||value.length>256||/[\x00-\x1f]/.test(value)||secret.test(value))) {
    throw new Error('Runtime принимает только открытые APP_, VITE_, NEXT_PUBLIC_ или PUBLIC_ переменные');
  }
  const name=typeof input.name==='string'?input.name.trim().slice(0,70):'';
  return {name,preset,cwd,port,memory,minutes,scripts,env};
}

function info(files,settings){
  const prefix=settings.cwd?settings.cwd+'/':'';
  const content=(name)=>files.get(prefix+name);
  let pkg;
  if(content('package.json')){
    try{pkg=JSON.parse(content('package.json').toString('utf8'));}
    catch{throw new Error('Не удалось прочитать package.json');}
    if(!pkg||Array.isArray(pkg)||typeof pkg!=='object')throw new Error('Недопустимый package.json');
  }
  const deps={...pkg?.dependencies,...pkg?.devDependencies};
  const names=Object.keys(deps).sort().slice(0,100);
  const scripts=Object.fromEntries(Object.entries(pkg?.scripts||{}).filter(([key,value])=>runName.test(key)&&typeof value==='string')
    .map(([key,value])=>[key,value.slice(0,450)]).slice(0,40));
  const types=[deps.vite&&'Vite',deps.react&&'React',deps.next&&'Next.js',deps.vue&&'Vue',deps.typescript&&'TypeScript',
    (content('pyproject.toml')||content('requirements.txt')||content('main.py'))&&'Python',pkg&&'Node.js',content('index.html')&&'HTML'].filter(Boolean);
  const mode=settings.preset==='auto'?(pkg?'npm':content('index.html')?'static':null):settings.preset;
  return {mode,types,scripts,deps:names,node:'22 (Linux)',lock:Boolean(content('package-lock.json')),hasStatic:Boolean(content('index.html')),
    missing:mode==='npm'&&!pkg?'Нет package.json. Укажите рабочую директорию или другой профиль.':
      mode==='static'&&!content('index.html')?'В рабочей директории нет index.html.':
      !mode?'Укажите рабочую директорию и поддерживаемый профиль. Python пока доступен только для распознавания.':''};
}

async function dockerBinary(){
  const executable=process.platform==='win32'?'docker.exe':'docker';
  for(const dir of (process.env.PATH||'').split(path.delimiter).filter((entry)=>entry&&path.isAbsolute(entry))){
    const binary=path.join(dir,executable);
    try{await fs.access(binary,process.platform==='win32'?fs.constants.R_OK:fs.constants.X_OK);return binary;}
    catch{/* Try the next system path. */}
  }
  throw new Error('Установите Docker Desktop с Linux-контейнерами или локальный Docker Engine и запустите его');
}
function execDocker(binary,args,options={}){
  return spawn(binary,['--context','default',...args],{env:cliEnv,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe'],...options});
}

function command(binary,args,{input='',timeout=15000,max=maxOutput,signal,onText}={}){
  return new Promise((resolve,reject)=>{
    const child=execDocker(binary,args);
    let status='';let size=0;let settled=false;
    const finish=(error,result)=>{
      if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);
      if(error)reject(error);else resolve(result);
    };
    const cancel=()=>{child.kill();finish(new Error('Операция Runtime отменена'));};
    const timer=setTimeout(()=>{child.kill();finish(new Error('Время ожидания Docker истекло'));},timeout);
    signal?.addEventListener('abort',cancel,{once:true});
    if(signal?.aborted)cancel();
    child.stdin.on('error',()=>{});
    for(const [type,stream] of [['stdout',child.stdout],['stderr',child.stderr]]){
      stream.on('data',(chunk)=>{
        if(onText)onText(type,chunk);
        else if(size+chunk.length<=max){size+=chunk.length;status+=chunk.toString();}
        else {child.kill();finish(new Error('Превышен лимит ответа Docker'));}
      });
    }
    child.once('error',()=>finish(new Error('Docker недоступен. Запустите Docker Engine или Docker Desktop')));
    child.once('close',(code)=>finish(null,{code,text:status}));
    child.stdin.end(input);
  });
}

function limits(settings,name,imageID){
  return ['run','-d','--rm','--pull=never','--name',name,'--label','fraktum.fhub.runtime=1','--network=none',
    '--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--user=1000:1000','--pids-limit=96',
    '--cpus=1.5','--memory='+settings.memory+'m','--memory-swap='+settings.memory+'m','--ulimit','nofile=1024:1024',
    '--log-driver=none','--init','--tmpfs','/work:rw,exec,nosuid,nodev,size=384m,uid=1000,gid=1000,mode=0700',
    '--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=160m,uid=1000,gid=1000,mode=0700','--workdir','/work',
    '--env','TERM=xterm-256color','--env','HOME=/tmp','--env','NPM_CONFIG_CACHE=/tmp/npm-cache',
    '--env','NPM_CONFIG_USERCONFIG=/tmp/npm-user.conf','--env','NPM_CONFIG_GLOBALCONFIG=/tmp/npm-global.conf',
    '--env','FORCE_COLOR=1','--entrypoint','node',imageID,'-e','setTimeout(() => process.exit(0), Number(process.argv[1]))',String(settings.minutes*60000)];
}

const probe=`const f=require('node:fs');const read=x=>f.readFileSync('/sys/fs/cgroup/'+x,'utf8').trim();
console.log(JSON.stringify({memory:read('memory.max'),swap:read('memory.swap.max'),cpu:read('cpu.max'),pids:read('pids.max'),uid:process.getuid(),arch:process.arch}));`;

const writeFiles=`const f=require('node:fs'),path=require('node:path');
let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>raw+=x);process.stdin.on('end',()=>{
  const batch=JSON.parse(raw);
  function checked(name,make){
    const paths=name.split('/');if(!paths.length||paths.some(p=>!p||p==='.'||p==='..'||p.includes('\\\\')))throw Error('invalid path');
    const base=batch.target==='cache'?'/tmp/packages':'/work';let current=base;
    if(batch.target==='cache'&&!f.existsSync(base))f.mkdirSync(base);
    for(const part of paths.slice(0,-1)){
      current=path.join(current,part);
      if(!f.existsSync(current)&&make)f.mkdirSync(current,{mode:0o700});
      if(!f.existsSync(current))return null;
      if(!f.lstatSync(current).isDirectory())throw Error('unsafe directory');
    }
    const result=path.join(current,paths.at(-1));
    if(f.existsSync(result)&&!f.lstatSync(result).isFile())throw Error('unsafe file');
    return result;
  }
  for(const name of batch.remove||[]){const result=checked(name,false);if(result)f.rmSync(result,{force:true});}
  for(const file of batch.files||[]){
    const dest=checked(file.path,true),temp=dest+'.fhub-'+require('node:crypto').randomUUID();
    f.writeFileSync(temp,Buffer.from(file.content,'base64'),{mode:0o600,flag:'wx'});
    try{f.renameSync(temp,dest);}finally{f.rmSync(temp,{force:true});}
  }
});`;

const staticServer=`const f=require('node:fs'),http=require('node:http'),path=require('node:path');
const port=Number(process.argv[1]),root=process.cwd();
const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml','.wasm':'application/wasm'};
http.createServer((req,res)=>{
 if(!['GET','HEAD'].includes(req.method)){res.writeHead(405).end();return;}
 try{
  const pathname=decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname);
  if(pathname.split('/').some(part=>part.startsWith('.')))throw Error();
  let file=path.resolve(root,'.'+pathname);
  if(!file.startsWith(root+'/')&&file!==root)throw Error();
  if(f.statSync(file).isDirectory())file=path.join(file,'index.html');
  if(!f.realpathSync(file).startsWith(root+'/')||!f.statSync(file).isFile())throw Error();
  res.setHeader('Content-Type',mime[path.extname(file)]||'application/octet-stream');
  if(req.method==='HEAD')res.end();else f.createReadStream(file).on('error',()=>res.destroy()).pipe(res);
 }catch{res.writeHead(404).end('Not found');}
}).listen(port,'127.0.0.1');`;

function lockPackages(raw,platform){
  let lock;
  try{lock=JSON.parse(raw.toString('utf8'));}catch{throw new Error('Не удалось прочитать package-lock.json');}
  if(![2,3].includes(lock?.lockfileVersion)||!lock.packages||Array.isArray(lock.packages))throw new Error('Нужен npm package-lock версии 2 или 3');
  const found=new Map();
  for(const [name,entry] of Object.entries(lock.packages)){
    if(name==='')continue;
    if(platform&&entry.optional){
      const compatible=(values,value)=>!Array.isArray(values)||(!values.includes('!'+value)&&(values.includes(value)||values.every((item)=>item.startsWith('!'))));
      if(!compatible(entry.os,'linux')||!compatible(entry.cpu,platform)||!compatible(entry.libc,'musl'))continue;
    }
    if(!name.startsWith('node_modules/')||entry.link||typeof entry.resolved!=='string'||typeof entry.integrity!=='string')throw new Error('Runtime поддерживает только зависимости npm Registry с integrity');
    const url=new URL(entry.resolved);
    if(url.origin!=='https://registry.npmjs.org'||url.username||url.password||url.search||url.hash||!url.pathname.endsWith('.tgz')){
      throw new Error('Зависимость указывает за пределы разрешённого npm Registry');
    }
    const digest=entry.integrity.split(/\s+/).find((item)=>/^sha(?:512|256)-[A-Za-z0-9+/]+={0,2}$/.test(item));
    if(!digest)throw new Error('Пакет npm без SHA-512 или SHA-256');
    const previous=found.get(url.href);
    if(previous&&previous!==digest)throw new Error('Конфликт integrity в package-lock');
    found.set(url.href,digest);
  }
  if(found.size>350)throw new Error('Превышен лимит зависимостей Runtime');
  return [...found.entries()];
}
async function archive(url,integrity,signal,remaining,fetcher=fetch){
  const response=await fetcher(url,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(25000)])});
  if(!response.ok||!response.body)throw new Error('npm Registry не отдал архив зависимости');
  const [algorithm,digest]=integrity.split('-');
  const maximum=Math.min(remaining,12*1024*1024);
  const reader=response.body.getReader();
  const hash=crypto.createHash(algorithm);
  const parts=[];let size=0;
  try{
    for(;;){
      const part=await reader.read();
      if(part.done)break;
      size+=part.value.length;
      if(size>maximum)throw new Error('Превышен лимит архивов npm');
      hash.update(part.value);parts.push(Buffer.from(part.value));
    }
  }finally{await reader.cancel().catch(()=>{});}
  if(hash.digest('base64')!==digest)throw new Error('Контрольная сумма пакета npm не совпала');
  return Buffer.concat(parts);
}

class Container{
  constructor(settings,log){this.settings=settings;this.log=log;this.name=managedPrefix+crypto.randomUUID();this.abort=new AbortController();this.processes=new Set();}
  async run(args,options={}){
    const {code,text}=await command(this.binary,args,{signal:this.abort.signal,...options});
    if(code!==0)throw new Error(text.trim().slice(-800)||'Команда Docker завершилась с ошибкой');
    return text;
  }
  async start(){
    this.binary=await dockerBinary();
    const inspected=(await this.run(['image','inspect','--format','{{.Id}}',image]).catch(()=>{
      throw new Error('Подготовьте образ Runtime: docker build -t '+image+' infra/fhub-runtime');
    })).trim();
    if(!/^sha256:[a-f0-9]{64}$/.test(inspected))throw new Error('Docker вернул недопустимый образ Runtime');
    await this.run(limits(this.settings,this.name,inspected),{timeout:35000});
    const result=JSON.parse(await this.exec(['node','-e',probe],{cwd:''}));
    this.arch=result.arch;
    const [quota,period]=String(result.cpu).split(/\s+/).map(Number);
    if(result.uid!==1000 || Number(result.memory)>this.settings.memory*1048576||!Number(result.memory)
      || result.swap!=='0'|| !Number(result.pids)||Number(result.pids)>96||!(quota>0&&period>0&&quota/period<=1.5)){
      throw new Error('Docker не применил лимиты cgroup v2. Запуск проекта отклонён');
    }
  }
  args(commandLine,cwd=this.settings.cwd){
    const args=['exec','-i','--workdir','/work'+(cwd?'/'+inputPath(cwd):'')];
    for(const [key,value] of Object.entries(this.settings.env)) args.push('--env',key+'='+value);
    return [...args,this.name,...commandLine];
  }
  exec(args,{cwd,...options}={}){return this.run(this.args(args,cwd),options);}
  process(args,cwd){
    if(this.abort.signal.aborted)throw new Error('Runtime остановлен');
    const child=execDocker(this.binary,this.args(args,cwd));
    this.processes.add(child);
    child.once('close',()=>this.processes.delete(child));child.once('error',()=>this.processes.delete(child));
    child.stdin.on('error',()=>{});
    return child;
  }
  async write(files,remove=[],target='source'){
    for(const file of files)inputPath(file.path);
    for(const name of remove)inputPath(name);
    await this.exec(['node','-e',writeFiles],{cwd:'',input:JSON.stringify({target,files,remove}),timeout:22000});
  }
  async install(lock){
    const packages=lockPackages(lock,this.arch);
    let downloaded=0;
    for(const [index,[url,integrity]] of packages.entries()){
      const bytes=await archive(url,integrity,this.abort.signal,90*1024*1024-downloaded);
      downloaded+=bytes.length;
      const name='pkg-'+index+'.tgz';
      await this.write([{path:name,content:bytes.toString('base64')}],[],'cache');
      await this.exec(['npm','cache','add','/tmp/packages/'+name,'--offline','--ignore-scripts','--no-audit','--no-fund'],{timeout:18000});
      // npm stores a verified copy in its content-addressed cache.
      await this.exec(['rm','-f','/tmp/packages/'+name]);
      if(index%5===0||index+1===packages.length)this.log('info',`npm: ${index+1}/${packages.length} архивов`);
    }
    await this.exec(['npm','ci','--offline','--ignore-scripts','--no-audit','--no-fund'],{
      timeout:120000,onText:(type,chunk)=>this.log(type==='stderr'?'warn':'info',chunk.toString())});
  }
  serve(){return this.process(['node','-e',staticServer,String(this.settings.port)]);}
  async stop(){
    this.abort.abort();
    for(const process of this.processes)process.kill();
    this.processes.clear();
    if(this.binary)await command(this.binary,['rm','-f',this.name],{timeout:14000}).catch(()=>{});
  }
}
module.exports={Container,archive,command,config,dockerBinary,info,inputPath,limits,lockPackages,image,validPort};
