'use strict';

const {createHash,randomUUID}=require('node:crypto');
const {Container,config,info,inputPath}=require('./runtime-docker.cjs');
const {PreviewProxy,createPreview}=require('./runtime-preview.cjs');
const {setTimeout:delay}=require('node:timers/promises');

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha=/^[a-f0-9]{40}$/i;
const sequenceSize=500;
const fileLimit=512*1024;
const sourceLimit=12*1024*1024;
const groups=(list,n)=>Array.from({length:Math.ceil(list.length/n)},(_,index)=>list.slice(index*n,index*n+n));
const scoped=(input)=> {
  const values={project:input.project,repository:input.repository,session:input.session};
  if(Object.values(values).some((value)=>typeof value!=='string'||!uuid.test(value)))throw new Error('Войдите в сессию FHub Live');
  return values;
};
const accountKey=(current)=>current.config.url+'|'+current.member.id;
const scopeKey=(scope)=>Object.values(scope).join('|');

function sourceChoice(input){
  if(!['draft','commit','snapshot'].includes(input.mode||'draft'))throw new Error('Выберите источник Runtime');
  if(input.mode==='commit'&&!sha.test(input.commit||''))throw new Error('Укажите полный SHA коммита');
  if(input.mode==='snapshot'&&!uuid.test(input.snapshot||''))throw new Error('Выберите снимок черновика');
  return {mode:input.mode==='commit'?'commit':'draft',
    ...(input.mode==='commit'?{commit:input.commit.toLowerCase()}:{}),
    ...(input.mode==='snapshot'?{snapshot:input.snapshot}:{})};
}

function cleanLog(value,values=[]){
  let text=String(value).replace(/[\x00-\x08\x0b-\x0c\x0e-\x1a\x1c-\x1f\x7f]/g,'');
  text=text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g,'');
  for(const entry of values)if(entry)text=text.split(entry).join('[скрыто]');
  return text.replace(/\b(?:gh[pousr]_|github_pat_|sb_secret_|sk-proj-|AKIA)[A-Za-z0-9_-]{12,}/g,'[ключ скрыт]')
    .replace(/\b[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g,'[токен скрыт]')
    .replace(/((?:authorization|password|api[_-]?key|token|secret)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi,'$1[скрыто]');
}

function verifyBytes(entries,size=sourceLimit){
  let total=0;
  if(entries.size>sequenceSize)throw new Error('Превышен лимит файлов Runtime');
  const names=new Set();
  for(const [name,bytes] of entries){
    inputPath(name);
    if(bytes.length>fileLimit)throw new Error('Файл превышает лимит Runtime: '+name);
    total+=bytes.length;
    const folded=name.toLowerCase();
    if(names.has(folded))throw new Error('Конфликт имён файлов Runtime');
    names.add(folded);
  }
  if(total>size)throw new Error('Превышен размер дерева Runtime');
}

async function sources(query,scope,choice,signal){
  const tree=await query('liveRuntimeTree',{...scope,...choice});
  const data=new Map();
  if(!Array.isArray(tree.files)||tree.files.length>sequenceSize)throw new Error('Недопустимый список исходников');
  for(const batch of groups(tree.files,8)){
    signal?.throwIfAborted();
    const response=await query('liveRuntimeBlobs',{...scope,...choice,items:batch});
    if(response.length!==batch.length)throw new Error('Пакет GitHub неполный');
    for(let i=0;i<batch.length;i++){
      const expected=batch[i],file=response[i],bytes=Buffer.from(file.content,'base64');
      if(expected.path!==file.path||expected.size!==bytes.length||file.size!==bytes.length||data.has(file.path)){
        throw new Error('Файл GitHub не совпал с исходным деревом');
      }
      const blob=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
      if(blob!==expected.sha)throw new Error('Содержимое GitHub не совпадает с SHA файла');
      data.set(file.path,bytes);
    }
    verifyBytes(data);
  }
  return {tree,data};
}

async function overlay(query,scope,choice,state,files,signal){
  const target=new Map(files);
  const patches=[];
  if(!Array.isArray(state.changes)||state.changes.length>300)throw new Error('Недопустимый список черновиков');
  for(const batch of groups(state.changes,8)){
    signal?.throwIfAborted();
    const changes=await query('liveRuntimeDraft',{...scope,...choice,items:batch});
    if(changes.length!==batch.length)throw new Error('Пакет черновиков неполный');
    patches.push(...changes);
  }
  for(const item of patches)for(const path of item.removals||[])target.delete(inputPath(path));
  for(const item of patches)if(item.path)target.set(inputPath(item.path),Buffer.from(item.text,'utf8'));
  verifyBytes(target);
  return target;
}
const fileEntries=(list)=>list.map(([path,bytes])=>({path,content:bytes.toString('base64')}));
const encodedVersion=(items)=>createHash('sha256').update(JSON.stringify(items)).digest('hex').slice(0,12);

function createRuntime({dialog,BrowserView,session,getWindow,query,getCurrent,emit}){
  let preparation;
  let active;
  let pending;
  let owner;
  const stopping=new Set();
  const histories=new Map();
  const profiles=new Map();

  function requireCurrent(key){
    const value=getCurrent();
    if(!value||accountKey(value)!==key)throw new Error('Сеанс FHub завершён');
    return value;
  }
  const lookup=(key)=>(op,args)=>query(requireCurrent(key),op,args);
  const event=(run,value)=>{
    if(active===run||value.type==='state')emit({type:'runtime',scope:run.scope,event:value});
  };
  function status(run,state,message=''){
    run.state=state;
    run.message=cleanLog(message,Object.values(run.settings.env));
    event(run,{type:'state',state,message:run.message,id:run.id,version:run.version,base:run.base,branch:run.branch,job:run.job});
  }
  function log(run,level,text,source='process',extras={}){
    const message=cleanLog(text,Object.values(run.settings.env)).slice(0,6000);
    const span=message.match(/(?:^|\s)(?:\/work\/)?([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?:\(|:)([1-9][0-9]{0,6})(?:[,.:)])/m);
    const located=span && [span[1],run.settings.cwd+'/'+span[1]].find((path)=>run.files.has(path));
    const payload={type:'log',source,level,text:message,at:Date.now(),
      ...(located?{path:located,line:Number(span[2])}:{}),...extras};
    run.logs.push(payload);if(run.logs.length>500)run.logs.shift();
    run.output.push(payload);
    if(!run.logTimer)run.logTimer=setTimeout(()=>{
      run.logTimer=null;
      event(run,{type:'logs',items:run.output.splice(0,100)});
      run.output.length=0;
    },85);
  }
  function record(run,outcome,code){
    const history=histories.get(run.historyKey)||[];
    history.unshift({id:run.id,job:run.job,base:run.base,version:run.version,branch:run.branch,
      started:run.started,ended:Date.now(),outcome,code,name:run.settings.name});
    histories.set(run.historyKey,history.slice(0,20));
  }
  async function stop(expected=active,reason='Runtime остановлен',outcome='stopped',code){
    const run=expected;
    if(!run||run.stopping)return;
    run.stopping=true;
    if(active===run)active=null;
    clearTimeout(run.lifetime);clearInterval(run.syncTimer);
    run.preview?.destroy();run.proxy?.stop();
    for(const entry of run.terminals.values())entry.kill();
    run.terminals.clear();
    status(run,outcome==='error'?'error':outcome==='complete'?'complete':'stopped',reason);
    record(run,outcome,code);
    const completion=run.container.stop();
    stopping.add(completion);
    try { await completion; } finally { stopping.delete(completion); }
    clearTimeout(run.logTimer);
    if(run.output.length)emit({type:'runtime',scope:run.scope,event:{type:'logs',items:run.output.splice(0,100)}});
  }
  function abandon(){
    preparation=null;
    pending?.abort();
    pending=null;
    if(active)void stop().catch(()=>{});
    histories.clear();
    profiles.clear();
    owner=null;
  }
  async function prepare(current,input){
    const key=accountKey(current);
    if(pending)throw new Error('Подготовка уже выполняется');
    const scope=scoped(input),choice=sourceChoice(input),settings=config(input.config);
    const cancel=new AbortController();
    owner=key;
    pending=cancel;
    try{
      const backend=lookup(key);
      const root=await sources(backend,scope,choice,cancel.signal);
      const state=await backend('liveRuntimeState',{...scope,...choice});
      const files=await overlay(backend,scope,choice,state,root.data,cancel.signal);
      requireCurrent(key);
      if(cancel.signal.aborted)throw new Error('Подготовка отменена');
      const detected=info(files,settings);
      const id=randomUUID();
      preparation={id,key,scope,choice,settings,root:root.data,files,state,detected};
      return {id,base:root.tree.base,branch:root.tree.branch,version:encodedVersion(state.changes),snapshot:choice.snapshot,
        detected,fileCount:files.size};
    }finally{if(pending===cancel)pending=null;}
  }
  function attachProcess(run,child){
    run.child=child;
    for(const [name,stream] of [['stdout',child.stdout],['stderr',child.stderr]]){
      stream.on('data',(chunk)=>{if(!run.stopping)log(run,name==='stderr'?'warn':'info',chunk.toString(),name);});
    }
    child.on('error',()=>{if(!run.stopping)void stop(run,'Docker не смог запустить процесс','error');});
    child.on('close',(code)=>{
      if(run.stopping)return;
      const success=code===0&&run.job!=='dev';
      void stop(run,success?'Задача завершилась с кодом 0':`Процесс завершился с кодом ${code??'сигнал'}`,
        success?'complete':'error',code);
    });
  }
  async function synchronise(run){
    if(active!==run||run.syncing)return;
    run.syncing=true;
    try{
      const backend=lookup(run.key);
      const state=await backend('liveRuntimeState',{...run.scope,...run.choice});
      if(active!==run)return;
      run.lastAuth=Date.now();
      if(run.state!=='running'||run.choice.mode==='commit'||run.choice.snapshot)return;
      const version=encodedVersion(state.changes);
      if(version===run.version)return;
      const updated=await overlay(backend,run.scope,run.choice,state,run.root,run.container.abort.signal);
      if(active!==run)return;
      const removed=[...run.files.keys()].filter((path)=>!updated.has(path));
      const added=[...updated.entries()].filter(([name,data])=>!run.files.get(name)?.equals(data));
      const manifests=[...removed,...added.map(([name])=>name)].filter((name)=>name==='package.json'||name==='package-lock.json'||
        name===run.settings.cwd+'/package.json'||name===run.settings.cwd+'/package-lock.json');
      if(manifests.length){log(run,'warn','Изменён манифест зависимостей. Для нового состояния подготовьте и запустите Runtime снова.');return;}
      if(removed.length||added.length){
        // Files are replaced atomically. Applying only changed paths preserves dev-server watchers.
        const batches=groups(added,6);
        for(const [index,batch] of (batches.length?batches:[[]]).entries())await run.container.write(fileEntries(batch),index===0?removed:[]);
      }
      run.files=updated;
      run.version=version;
      status(run,'running','Подтверждённый черновик обновлён');
    }catch(error){
      if(active!==run)return;
      if([401,403,404,410].includes(error.status)||Date.now()-run.lastAuth>30000)await stop(run,'Потерян доступ к сессии','error');
      else log(run,'warn',error.message);
    }finally{run.syncing=false;}
  }
  async function start(current,input){
    if(active||pending)throw new Error('Остановите текущий Runtime');
    const key=accountKey(current);
    const ready=preparation;
    const scope=scoped(input);
    if(!ready||ready.id!==input.plan||ready.key!==key||scopeKey(scope)!==scopeKey(ready.scope))throw new Error('Сначала подготовьте исходники Runtime');
    const job=input.job||'dev';
    if(!['dev','build','test'].includes(job))throw new Error('Выберите действие Runtime');
    const {detected,settings}=ready;
    if(detected.missing)throw new Error(detected.missing);
    if(detected.mode==='static'&&job!=='dev')throw new Error('В этом HTML-проекте нет npm-команд');
    if(detected.mode==='npm'&&!detected.scripts[settings.scripts[job]])throw new Error('Команда не найдена в package.json');
    if(detected.mode==='npm'&&detected.deps.length&&!detected.lock)throw new Error('Зафиксируйте package-lock.json для офлайн-установки');
    const backend=lookup(key);
    pending=new AbortController();
    const ticket=pending;
    let run;
    try{
      const latest=await backend('liveRuntimeState',{...scope,...ready.choice});
      if(ticket.signal.aborted)throw new Error('Запуск отменён');
      if(encodedVersion(latest.changes)!==encodedVersion(ready.state.changes))throw new Error('Черновик изменился. Подготовьте новый снимок перед запуском');
      const detail=[`Ветка ${latest.branch}`,`Базовый SHA ${latest.base}`,`Снимок ${ready.choice.snapshot||encodedVersion(latest.changes)}`,
        `Каталог /work${settings.cwd?'/'+settings.cwd:''}`,`Профиль ${settings.name||detected.mode}`,
        detected.mode==='npm'?`npm run ${settings.scripts[job]} → ${detected.scripts[settings.scripts[job]]}`:'Статический HTTP-сервис',
        detected.lock?`Зависимости: ${detected.deps.slice(0,12).join(', ')||'из lockfile'}. npm ci без скриптов установки`:'',
        `Лимит ${settings.memory} МиБ · порт ${settings.port} · ${settings.minutes} мин`].filter(Boolean).join('\n');
      const consent=await dialog.showMessageBox(getWindow(),{type:'question',buttons:['Отмена','Запустить в контейнере'],
        defaultId:0,cancelId:0,message:'Подтвердите выполнение проекта в локальном Runtime',detail});
      requireCurrent(key);
      if(consent.response!==1||ticket.signal.aborted)return {canceled:true};
      const id=randomUUID();
      const container=new Container(settings,(level,text)=>log(run,level,text,'npm'));
      run={...ready,id,key,container,job,base:latest.base,branch:latest.branch,started:Date.now(),
        historyKey:key+'|'+scope.project,version:encodedVersion(latest.changes),logs:[],output:[],terminals:new Map(),lastAuth:Date.now()};
      active=run;
      run.lifetime=setTimeout(()=>void stop(run,'Истёк лимит времени Runtime'),settings.minutes*60000);
      status(run,'preparing');
      run.syncTimer=setInterval(()=>void synchronise(run),6200);
      void execute(run,backend);
      return {id};
    }finally{if(pending===ticket)pending=null;}
  }
  async function execute(run,backend){
    try{
      if(run.job==='dev'){
        run.proxy=new PreviewProxy(run.container,run.settings.port,(data)=>{
          if(active===run)event(run,{type:'network',item:{...data,at:Date.now()}});
        });
        await run.proxy.start();
      }
      await run.container.start();
      if(active!==run){await run.container.stop();return;}
      for(const batch of groups([...run.files.entries()],6))await run.container.write(fileEntries(batch));
      const prefix=run.settings.cwd?run.settings.cwd+'/':'';
      const lock=run.files.get(prefix+'package-lock.json');
      if(run.detected.mode==='npm'&&lock){
        status(run,'installing');
        await run.container.install(lock);
      }
      await backend('liveRuntimeState',{...run.scope,...run.choice});
      if(active!==run)return;
      status(run,run.job==='build'?'building':run.job==='test'?'testing':'starting');
      const script=run.settings.scripts[run.job];
      if(run.detected.mode==='static')attachProcess(run,run.container.serve());
      else {
        const flags=run.job==='dev'&&run.detected.types.includes('Vite')&&/^vite(?:\s|$)/.test(run.detected.scripts[script])?
          ['--','--host','127.0.0.1','--port',String(run.settings.port),'--strictPort']:[];
        attachProcess(run,run.container.process(['npm','--ignore-scripts','run',script,...flags]));
      }
      if(run.job!=='dev')return;
      for(let attempt=0;attempt<65&&active===run;attempt++){
        if(await run.proxy.ready()&&active===run){
          run.preview=createPreview({BrowserView,session,window:getWindow(),proxy:run.proxy,emit:(value)=>{
            if(value.type==='log')log(run,value.level,value.text,'browser',{path:value.path,line:value.line});
            else event(run,value);
          }});
          run.lastAuth=Date.now();
          status(run,'running');
          return;
        }
        await delay(450);
      }
      if(active===run)await stop(run,'Приложение не ответило на локальном порту','error');
    }catch(error){
      if(active===run){log(run,'error',error.message);await stop(run,error.message,'error');}
      else await run.container.stop();
    }
  }

  return {clear(full=true){if(full)abandon();},activity:()=>Boolean(active||pending||stopping.size),
    async shutdown(){abandon();await Promise.all([...stopping]);},hide(){active?.preview?.bounds(null);},
    async handle(current,input){
      if(!input||typeof input!=='object'||Array.isArray(input)||JSON.stringify(input).length>12000)throw new Error('Некорректный запрос Runtime');
      const key=accountKey(current);
      if(owner&&owner!==key)abandon();
      owner=key;
      if(input.op==='prepare')return prepare(current,input);
      if(input.op==='start')return start(current,input);
      if(input.op==='snapshots'){
        const scope=scoped(input);
        return lookup(key)('liveRuntimeSnapshots',scope);
      }
      if(input.op==='profiles'){
        const scope=scoped(input);
        await lookup(key)('liveRuntimeState',scope);
        const id=key+'|'+scope.project;
        if(input.config){
          const settings=config(input.config);
          if(!settings.name)throw new Error('Введите имя профиля');
          const saved={...input.config,name:settings.name};delete saved.env;
          profiles.set(id,[saved,...(profiles.get(id)||[]).filter((item)=>item.name!==settings.name)].slice(0,12));
        }
        return profiles.get(id)||[];
      }
      if(input.op==='history'){const scope=scoped(input);return histories.get(key+'|'+scope.project)||[];}
      if(input.op==='cancel'){
        if(!active&&pending){pending.abort();return true;}
        if(!active)return true;
      }
      const run=active,scope=scoped(input);
      if(!run||run.key!==key||scopeKey(scope)!==scopeKey(run.scope)){
        if(input.op==='bounds'||input.op==='state'||input.op==='stop')return null;
        throw new Error('Запустите локальный Runtime для текущей сессии');
      }
      switch(input.op){
        case 'state':return {id:run.id,state:run.state,message:run.message,base:run.base,version:run.version,branch:run.branch,logs:run.logs.slice(-150)};
        case 'stop':case 'cancel':await stop(run);return true;
        case 'bounds':{
          const value=input.bounds;
          if(value!==null&&(!value||!['x','y','width','height'].every((name)=>Number.isInteger(value[name])&&Math.abs(value[name])<=8000)))throw new Error('Некорректные размеры предпросмотра');
          run.preview?.bounds(value);return true;
        }
        case 'go':{
          const value=input.value;
          if(!['reload','back','forward','zoom','open'].includes(input.action)||
            (input.action==='zoom'&&(!Number.isFinite(value)||value<0.10||value>2))||
            (input.action==='open'&&(typeof value!=='string'||value.length>240||!value.startsWith('/')||value.startsWith('//')||value.includes('\\')))){
            throw new Error('Некорректное действие предпросмотра');
          }
          run.preview?.go(input.action,value);return true;
        }
        case 'terminal':{
          if(run.state!=='running'||run.terminals.size>=3)throw new Error('Терминал доступен во время работы приложения, максимум три вкладки');
          const tab=randomUUID();
          // BusyBox script allocates a PTY inside the container. Host stdin only carries terminal characters.
          const child=run.container.process(['script','-q','-c','exec /bin/sh -i','/dev/null']);
          run.terminals.set(tab,child);
          let budget=0,stamp=Date.now();
          for(const stream of [child.stdout,child.stderr])stream.on('data',(chunk)=>{
            if(Date.now()-stamp>1000){stamp=Date.now();budget=0;}
            budget+=chunk.length;
            if(budget<90000)event(run,{type:'terminal',tab,text:cleanLog(chunk.toString(),Object.values(run.settings.env)).slice(0,9000)});
          });
          child.on('error',()=>event(run,{type:'terminal',tab,text:'Терминал недоступен\r\n'}));
          child.on('close',(code)=>{run.terminals.delete(tab);event(run,{type:'terminalEnd',tab,code});});
          return tab;
        }
        case 'input':{
          const terminal=run.terminals.get(input.tab);
          if(!terminal||typeof input.text!=='string'||input.text.length>4096)throw new Error('Вкладка терминала закрыта');
          if(terminal.stdin.writableLength>32768)throw new Error('Очередь терминала заполнена');
          terminal.stdin.write(input.text);return true;
        }
        case 'closeTerminal':{
          const terminal=run.terminals.get(input.tab);
          if(terminal){terminal.stdin.end('\x03\x04');setTimeout(()=>terminal.kill(),500).unref();}
          return true;
        }
        default:throw new Error('Неизвестная команда Runtime');
      }
    }};
}

module.exports={cleanLog,createRuntime,encodedVersion,overlay,scopeKey,sourceChoice,sources,verifyBytes};
