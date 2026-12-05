import {area,badge,button,el,field,label,muted,pane,row,select,simpleList,stack} from './ui.mjs';
import {redactContext} from './collaboration.mjs';

const activeViews=new WeakMap();
const sizes={Desktop:[1920,1080],Laptop:[1280,720],Tablet:[768,1024],Mobile:[390,844],'Desktop 1440':[1440,900],'Mobile 360':[360,800]};
const titles={preparing:'Подготовка',installing:'Установка зависимостей',starting:'Запуск',running:'Приложение работает',
  stopped:'Остановлено',building:'Сборка',testing:'Тесты',complete:'Завершено',error:'Ошибка'};
const displayTime=(value)=>new Date(value).toLocaleTimeString('ru-RU');
const onlineStates=new Set(['preparing','installing','starting','running','building','testing']);
export function runtimeEvent(hub,data){activeViews.get(hub)?.notify(data);}

export function runtimeView(hub,{project,repository,room,root,markers,openFile,task,chat,intelligence}){
  const scope={project:project.id,repository:repository.id,session:room.id};
  const call=(op,args={})=>hub.command('runtime',{...scope,...args,op});
  const configKey='fhub-runtime-prefs:'+hub.member.id;
  const load=()=>{try{return JSON.parse(localStorage.getItem(configKey)||'{}')||{};}catch{return {};}};
  const prefs=load();
  const persist=()=>{try{localStorage.setItem(configKey,JSON.stringify(prefs));}catch{/* Optional preference. */}};
  let state='stopped',plan,job='dev',hasPreview=false,destroyed=false,wide=false,zoom=1,orientation=false;
  let section='console',viewport={width:1280,height:720},boundsKey='',zoomKey=null,tabID=null,terminalImport,filter='',kind='all',frame=0;
  let diagnostics=[],network=[],resultHistory=[],source='draft';
  const terminals=new Map();
  const wrap=el('section',{class:'fh-runtime-preview',hidden:true,'aria-label':'Предпросмотр Runtime'});
  const viewHead=el('div',{class:'fh-runtime-view-controls fh-row'});
  const stage=el('div',{class:'fh-runtime-stage'});
  const placeholder=el('div',{class:'fh-runtime-placeholder'},muted('Предпросмотр откроется после готовности HTTP-сервиса.'));
  stage.append(placeholder);wrap.append(viewHead,stage);
  const dock=el('section',{class:'fh-runtime-dock',hidden:true});
  const dockTabs=el('div',{class:'fh-runtime-tabs fh-row'});
  const tools=el('div',{class:'fh-runtime-tools fh-row'});
  const output=el('div',{class:'fh-runtime-output'});
  const terminalHost=el('div',{class:'fh-runtime-terminals',hidden:true});
  const runtimeChat=el('div',{class:'fh-runtime-chat',hidden:true});
  dock.append(dockTabs,tools,output,terminalHost,runtimeChat);
  const status=el('span',{class:'fh-runtime-state','aria-live':'polite'},'Runtime остановлен');
  const message=el('p',{class:'fh-runtime-message',role:'status'});
  const controls=el('div',{class:'fh-runtime-actions fh-row'},status);
  const report=(value)=>{message.textContent=value;};
  const run=(action)=>async(...args)=>{try{return await action(...args);}catch(error){report(hub.errorText(error));showDock();return null;}};
  const fit=()=>queueMicrotask(updateBounds);
  let frameAt=0;
  function refresh(){
    if(frame||destroyed)return;
    frame=requestAnimationFrame(()=>{
      frame=0;showDock();updateBounds();
    });
  }
  function applyPreview(){
    const dimensions=orientation?[viewport.height,viewport.width]:[viewport.width,viewport.height];
    const maxWidth=Math.max(50,wrap.clientWidth-16);
    const sidebar=wrap.closest('.fh-live-side');
    const budget=sidebar?sidebar.clientHeight-viewHead.offsetHeight-25:390;
    const maxHeight=wide?Math.max(110,innerHeight-118):Math.max(60,Math.min(390,budget));
    const ratio=Math.min(1,maxWidth/dimensions[0],maxHeight/dimensions[1]);
    const effective=Math.max(.10,Math.min(2,Math.round(ratio*zoom*100)/100));
    if(hasPreview&&effective!==zoomKey){
      zoomKey=effective;void call('go',{action:'zoom',value:effective}).catch(()=>{zoomKey=null;});
    }
    const [width,height]=dimensions.map((value)=>Math.floor(value*ratio));
    stage.style.width=width+'px';stage.style.height=height+'px';
    viewHead.querySelector('[data-size]')?.replaceChildren(dimensions[0]+' × '+dimensions[1]+' · область '+width+' × '+height);
  }
  function updateBounds(){
    if(destroyed)return;
    if(wrap.isConnected&&!wrap.hidden)applyPreview();
    const blocking=document.querySelector('.fh-dialog[open], .fh-call-panel:not([hidden]), .fh-call-picker');
    const showing=hasPreview&&wrap.isConnected&&!wrap.hidden&&!wrap.closest('[hidden]')&&!blocking&&document.visibilityState!=='hidden';
    let value=null;
    if(showing){
      const rect=stage.getBoundingClientRect();
      let clip={top:0,bottom:innerHeight,left:0,right:innerWidth};
      const sidebar=wrap.closest('.fh-live-side');
      if(sidebar&&!wide){
        const region=sidebar.getBoundingClientRect();
        clip={top:Math.max(0,region.top),bottom:Math.min(innerHeight,region.bottom),left:Math.max(0,region.left),right:Math.min(innerWidth,region.right)};
      }
      if(rect.top>=clip.top-1&&rect.left>=clip.left-1&&rect.bottom<=clip.bottom+1&&rect.right<=clip.right+1){
        value={x:Math.round(rect.left),y:Math.round(rect.top),width:Math.round(rect.width),height:Math.round(rect.height)};
      }
    }
    const key=JSON.stringify(value);
    if(key===boundsKey)return;
    boundsKey=key;
    void call('bounds',{bounds:value}).catch(()=>{});
  }
  const resize=new ResizeObserver(updateBounds);
  resize.observe(stage);resize.observe(root);
  document.addEventListener('scroll',updateBounds,true);
  document.addEventListener('visibilitychange',updateBounds);
  window.addEventListener('resize',updateBounds);
  const watch=setInterval(()=>{if(Date.now()-frameAt>300){frameAt=Date.now();updateBounds();}},300);

  function togglePreview(){
    wrap.hidden=!wrap.hidden;showControls();fit();
  }
  function previewToolbar(){
    const chosen=select([['Laptop','Laptop'],['Desktop','Desktop'],['Desktop 1440','Desktop 1440'],['Tablet','Tablet'],
      ['Mobile','Mobile'],['Mobile 360','Mobile 360'],['custom','Пользовательский']],prefs.device||'Laptop',{onchange:(event)=>{
      const value=event.target.value;prefs.device=value;persist();
      if(sizes[value]){[viewport.width,viewport.height]=sizes[value];applyPreview();fit();}
      else settingsViewport();
    }});
    if(sizes[prefs.device])[viewport.width,viewport.height]=sizes[prefs.device];
    viewHead.replaceChildren(el('strong',null,'Предпросмотр'),chosen,
      button('Поворот',()=>{orientation=!orientation;fit();}),
      button('Назад',run(()=>call('go',{action:'back'}))),button('Вперёд',run(()=>call('go',{action:'forward'}))),
      button('Обновить',run(()=>call('go',{action:'reload'}))),
      button('−',()=>{zoom=Math.max(.4,zoom-.1);fit();}),
      button('+',()=>{zoom=Math.min(2,zoom+.1);fit();}),
      button('Полный экран',()=>{wide=!wide;wrap.classList.toggle('maximized',wide);fit();}),
      button('Скрыть',()=>{wide=false;wrap.classList.remove('maximized');togglePreview();}),
      el('small',{'data-size':'true'}));
  }
  function settingsViewport(){
    const width=field(String(viewport.width),{type:'number',required:true,min:240,max:2560});
    const height=field(String(viewport.height),{type:'number',required:true,min:240,max:1800});
    hub.form('Размер области просмотра',el('form',{class:'fh-form'},label('Ширина',width),label('Высота',height)),async()=>{
      viewport={width:Number(width.value),height:Number(height.value)};fit();
    },'Применить',project.id);
  }
  async function pickConfig(operation){
    job=operation;
    const name=field('',{maxLength:70,placeholder:'Название конфигурации'});
    const cwd=field('',{maxLength:240,placeholder:'Корень проекта'});
    const port=field('4173',{required:true,type:'number',min:1024,max:65535});
    const memory=select(['512','768','1024','1536'].map((value)=>[value,value+' МиБ']),'768');
    const minutes=field('30',{required:true,type:'number',min:1,max:120});
    const preset=select([['auto','Авто'],['static','HTML'],['npm','npm / Node.js 22']],'auto');
    const script=field(operation,{required:true,maxLength:60});
    const mode=select([['draft','Текущий подтверждённый черновик'],['commit','Выбранный Git SHA'],['snapshot','Сохранённый снимок Live']],'draft');
    const commit=field(room.base_sha,{maxLength:40,required:true});
    const snapshot=select([],'');
    const advanced=field('',{maxLength:55,placeholder:'VITE_NAME=value'});
    const profiles=await call('profiles');
    const existing=select([['','Новый профиль'],...profiles.map((item)=>[item.name,item.name])],'');
    const setPreset=(saved)=>{
      if(!saved)return;
      name.value=saved.name;cwd.value=saved.cwd||'';port.value=saved.port||4173;memory.value=saved.memory||768;
      minutes.value=saved.minutes||30;preset.value=saved.preset||'auto';script.value=saved[operation]||operation;
    };
    existing.addEventListener('change',()=>setPreset(profiles.find((item)=>item.name===existing.value)));
    const commitField=label('Полный SHA GitHub',commit);
    const snapshotField=label('Снимок',snapshot);
    mode.addEventListener('change',run(async()=>{
      commitField.hidden=mode.value!=='commit';snapshotField.hidden=mode.value!=='snapshot';
      if(mode.value==='snapshot'){
        const items=await call('snapshots');
        snapshot.replaceChildren(...items.map((item)=>el('option',{value:item.id},new Date(item.created_at).toLocaleString('ru-RU'))));
      }
    }));
    commitField.hidden=true;snapshotField.hidden=true;
    const preferences=el('form',{class:'fh-form'},label('Источник',mode),commitField,snapshotField,
      label('Сохранённая конфигурация',existing),row(label('Название',name),label('Распознавание',preset)),
      label('Рабочий каталог',cwd),row(label('Порт',port),label('RAM',memory),label('Минуты',minutes)),
      label('Имя npm-скрипта',script),label('Открытая переменная окружения',advanced));
    hub.form('Подготовка Runtime',preferences,async()=>{
      const [key,...value]=advanced.value.split('=');
      const settings={name:name.value,cwd:cwd.value.trim(),port:Number(port.value),memory:Number(memory.value),
        minutes:Number(minutes.value),preset:preset.value,[operation]:script.value.trim(),env:key?{[key]:value.join('=')}:{}};
      const request={mode:mode.value,snapshot:snapshot.value,commit:commit.value,config:settings};
      const prepared=await call('prepare',request);
      plan={prepared,request,operation};
      source=mode.value;
      if(name.value.trim())await call('profiles',{config:settings});
      setTimeout(run(review),0);
    },'Получить исходники',project.id);
  }
  function review(){
    if(!plan)return;
    const {prepared,operation}=plan;
    const detected=prepared.detected;
    const content=stack(el('strong',null,project.title),muted(repository.name),row(badge(prepared.branch),badge(prepared.base)),
      muted('Версия рабочего дерева '+(prepared.snapshot||prepared.version)+' · файлов '+prepared.fileCount),
      muted('Node.js '+detected.node+' · '+detected.types.join(', ')),
      muted(detected.deps.length?'Зависимости: '+detected.deps.join(', '):'Зависимости не обнаружены'),
      detected.missing&&muted(detected.missing),
      detected.mode==='npm'&&el('pre',null,detected.scripts[plan.request.config[operation]]||'Выбранный npm-скрипт отсутствует'),
      button('Подтвердить запуск',run(async()=>{
        const result=await call('start',{plan:prepared.id,job:operation});
        if(result.canceled)return;
        hub.closeDialog();dock.hidden=false;
        if(operation==='dev')wrap.hidden=false;
        refresh();
      }),true,{disabled:Boolean(detected.missing)}));
    hub.dialog('Проверка источника и команды',content,project.id);
  }
  async function restart(){
    if(!plan){await pickConfig('dev');return;}
    await call('stop');
    plan.prepared=await call('prepare',plan.request);
    review();
  }

  function showControls(){
    const running=onlineStates.has(state);
    status.replaceChildren(titles[state]||'Runtime остановлен');
    controls.replaceChildren(status,button('Запустить',run(()=>pickConfig('dev')),true,{disabled:running}),
      button('Остановить',run(()=>call('stop')),false,{disabled:!running}),
      button('Перезапустить',run(restart),false,{disabled:!plan}),
      button('Собрать',run(()=>pickConfig('build')),false,{disabled:running}),
      button('Тесты',run(()=>pickConfig('test')),false,{disabled:running}),
      button(wrap.hidden?'Предпросмотр':'Скрыть предпросмотр',togglePreview),
      button(dock.hidden?'Показать панель':'Скрыть панель',()=>{dock.hidden=!dock.hidden;showControls();showDock();fit();}));
  }
  async function terminal(){
    if(!terminalImport){
      const css=el('link',{rel:'stylesheet',href:new URL('./generated/runtime-terminal.css',import.meta.url).href});
      document.head.append(css);
      terminalImport=import('./generated/runtime-terminal.js');
    }
    const {openTerminal}=await terminalImport;
    const id=await call('terminal');
    if(destroyed)return;
    const element=el('div',{class:'fh-runtime-term'});
    terminalHost.append(element);
    const item={id,element,title:'Терминал '+(terminals.size+1)};
    item.api=openTerminal(element,(text)=>{
      for(let offset=0;offset<text.length;offset+=4096)void call('input',{tab:id,text:text.slice(offset,offset+4096)}).catch(()=>{});
    });
    terminals.set(id,item);
    tabID=id;section='terminal';showDock();
  }
  function navSection(value){
    section=value;
    if(value==='history')void run(async()=>{resultHistory=await call('history');showDock();})();
    if(value==='chat'&&chat)void run(()=>chat(runtimeChat))();
    showDock();
  }
  function showDock(){
    if(dock.hidden)return;
    const near=output.scrollHeight-output.scrollTop-output.clientHeight<70;
    const scroll=output.scrollTop;
    dockTabs.replaceChildren(...[['console','Консоль'],['terminal','Терминал'],['problems','Проблемы'],['network','Сеть'],
      ['history','Тесты и сборки'],['chat','Чат']].map(([value,label])=>button(label,()=>navSection(value),
      value===section,{'aria-pressed':String(value===section)})));
    terminalHost.hidden=section!=='terminal';runtimeChat.hidden=section!=='chat';output.hidden=['terminal','chat'].includes(section);
    if(section==='terminal'){
      tools.replaceChildren(button('Новая вкладка',run(terminal),true),...([...terminals.values()].map((item)=>
        button(item.title,()=>{tabID=item.id;showDock();},item.id===tabID))));
      for(const entry of terminals.values())entry.element.hidden=entry.id!==tabID;
      const item=terminals.get(tabID);
      if(item){
        const text=field('',{type:'search',placeholder:'Найти в терминале'});
        tools.append(row(text,button('Найти',()=>item.api.find(text.value)),
          button('Очистить',()=>item.api.clear()),button('Копировать',()=>hub.copy(item.api.selection())),
          button('Вставить',run(async()=>item.api.paste(await navigator.clipboard.readText()))),
          button('Переименовать',()=>{const title=field(item.title,{required:true,maxLength:40});hub.form('Название вкладки',el('form',null,title),
            async()=>{item.title=title.value.trim();showDock();},'Сохранить',project.id);}),
          button('Закрыть',run(async()=>{await call('closeTerminal',{tab:item.id});item.api.dispose();item.element.remove();
            terminals.delete(item.id);tabID=terminals.keys().next().value;showDock();}))));
      }
      return;
    }
    if(section==='chat'){tools.replaceChildren();return;}
    const before=document.activeElement;
    const oldFilter=tools.querySelector('[data-filter]');
    if(!oldFilter||before!==oldFilter){
      const search=field(filter,{type:'search',placeholder:'Фильтр', 'data-filter':'true',oninput:(event)=>{filter=event.target.value;showDock();}});
      tools.replaceChildren(search,select([['all','Все'],['error','Ошибки'],['warn','Предупреждения']],kind,
        {onchange:(event)=>{kind=event.target.value;showDock();}}),
      button('Очистить',()=>{if(section==='network')network=[];else diagnostics=[];showDock();}),
      button('Контекст для Codex',()=>codex()));
    }
    const matches=(value)=>String(value).toLowerCase().includes(filter.toLowerCase());
    if(section==='network'){
      output.replaceChildren(simpleList(network.filter((item)=>matches(item.path)&&
        (kind==='all'||(kind==='error'?item.status>=400:item.status>=300&&item.status<400))).slice(-130),(item)=>
        row(displayTime(item.at),item.method,badge(item.status),item.path,item.ms+' мс',item.bytes+' Б',item.error),'Нет запросов'));
    }else if(section==='history'){
      output.replaceChildren(simpleList(resultHistory,(item)=>row(displayTime(item.started),badge(item.job),item.outcome,
        item.code===null||item.code===undefined?'':`Код ${item.code}`,item.base.slice(0,8),item.version),'Локальных запусков пока нет'));
    }else{
      const data=section==='problems'?[...(markers?.()||[]),...diagnostics.filter((item)=>['error','warn'].includes(item.level))]:diagnostics;
      output.replaceChildren(simpleList(data.filter((item)=>matches((item.path||'')+item.text)&&(kind==='all'||item.level===kind)).slice(-160),(item)=>
        stack(row(item.at&&displayTime(item.at),badge(item.level),item.source,
          item.path&&item.line&&button(item.path+':'+item.line,run(()=>openFile(item.path.replace(/^\//,''),item.line))),
          button('Копировать',()=>hub.copy(redactContext(item.text))),
          intelligence&&['warn','error'].includes(item.level)&&button('Объяснить с ИИ',()=>intelligence([item.source,item.path,item.line,redactContext(item.text)].filter(Boolean).join(' · ')))),
        el('pre',null,item.text)),'Нет записей'));
    }
    output.scrollTop=near?output.scrollHeight:scroll;
  }
  function codex(){
    const errorOnly=field('',{type:'checkbox',checked:true});
    const context=area('',{readOnly:true,rows:18,'aria-label':'Контекст Runtime для Codex'});
    const generate=()=>{
      const entries=diagnostics.filter((item)=>!errorOnly.checked||['error','warn'].includes(item.level)).slice(-25);
      const related=task?.();
      context.value=redactContext([`Проект: ${project.title}`,`Репозиторий: ${repository.name}`,`Ветка: ${room.branch}`,
        `Исходный SHA: ${plan?.prepared.base||room.base_sha}`,`Состояние: ${titles[state]} · ${source}`,
        related&&`Задача: ${related.title}\n${related.body||''}\n${related.attrs?.criteria||''}`,
        ...entries.map((item)=>`[${item.level}] ${item.path||item.source} ${item.line||''} ${item.text}`)].filter(Boolean).join('\n')).slice(0,16000);
    };
    errorOnly.addEventListener('change',generate);generate();
    hub.dialog('Подготовить ошибку для Codex',stack(el('label',null,errorOnly,'Только ошибки и предупреждения'),
      context,button('Копировать',()=>hub.copy(context.value),true)),project.id);
  }
  function notify(data){
    if(destroyed||Object.keys(scope).some((key)=>data.scope?.[key]!==scope[key]))return;
    const event=data.event;
    if(!event)return;
    if(event.type==='state'){
      state=event.state;hasPreview=state==='running';placeholder.hidden=hasPreview;showControls();
      report(event.message||'');
      if(state==='running'){wrap.hidden=false;fit();}
      else {boundsKey='';zoomKey=null;updateBounds();}
    }
    if(event.type==='logs'){diagnostics.push(...event.items);diagnostics=diagnostics.slice(-450);}
    if(event.type==='network'){network.push(event.item);network=network.slice(-200);}
    if(event.type==='terminal')terminals.get(event.tab)?.api.write(event.text);
    if(event.type==='terminalEnd')terminals.get(event.tab)?.api.write('\r\nТерминал завершён\r\n');
    refresh();
  }
  const api={wrap,dock,controls,notify,showControls,apply:fit,
    dispose(){
      destroyed=true;resize.disconnect();clearInterval(watch);if(frame)cancelAnimationFrame(frame);
      document.removeEventListener('scroll',updateBounds,true);document.removeEventListener('visibilitychange',updateBounds);
      window.removeEventListener('resize',updateBounds);
      for(const item of terminals.values())item.api.dispose();
      void call('bounds',{bounds:null}).catch(()=>{});
      void call('stop').catch(()=>{});
      if(activeViews.get(hub)===api)activeViews.delete(hub);
    }};
  activeViews.set(hub,api);
  dock.prepend(message);
  if(prefs.dockHeight)dock.style.setProperty('--runtime-dock',prefs.dockHeight+'px');
  dock.append(label('Высота панели',field(String(prefs.dockHeight||245),{type:'range',min:145,max:380,oninput:(event)=>{
    prefs.dockHeight=Number(event.target.value);dock.style.setProperty('--runtime-dock',prefs.dockHeight+'px');persist();fit();
  }})));
  showControls();previewToolbar();
  return api;
}
