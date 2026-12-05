import { area,badge,button,el,field,label,muted,pane,row,select,stack } from './ui.mjs';
import { clean,context,modeInstructions,parseProposal,safeContextPath } from './intelligence-domain.mjs';

const centers=new WeakMap(), requests=new Map(), targets=new WeakMap();
const kinds={fact:'Проверенный факт',proposal:'Предложение',decision:'Решение команды'};
const providerNames={ollama:'Ollama',lmstudio:'LM Studio',compatible:'OpenAI-совместимый'};
const endpoints={ollama:'http://127.0.0.1:11434',lmstudio:'http://127.0.0.1:1234',compatible:'http://127.0.0.1:8080'};
const modes={Ask:'Объяснение',Plan:'План',Edit:'Правки',Debug:'Диагностика',Review:'Ревью',Documentation:'Документация'};

export function intelligenceEvent(_hub,event) {requests.get(event.request)?.(event.delta);}
export function resetIntelligence(hub) {centers.get(hub)?.value.dispose();centers.delete(hub);targets.delete(hub);requests.clear();}
export function forTask(hub,task) {
  targets.set(hub,task);
  centers.get(hub)?.value.dispose();
  centers.delete(hub);
  hub.closeDialog();
  hub.go('ai',task.project_id);
}

function projectMaterials(hub,project,task) {
  if(!project)return [];
  return [
    {kind:'project',label:project.title,text:[project.title,project.attrs.version,project.body].filter(Boolean).join('\n')},
    ...[...(task?[task]:[]),...hub.entries('task',project.id).filter((entry)=>entry.id!==task?.id).slice(0,8)].map((item)=>
      ({kind:'task',label:item.title,text:[item.body,item.attrs.criteria].filter(Boolean).join('\n\n')})),
    ...hub.entries('document',project.id).slice(0,10).map((item)=>({kind:'document',label:item.title,text:item.body})),
    ...hub.entries('journal',project.id).slice(0,5).map((item)=>({kind:'project',label:item.title,text:item.body})),
  ];
}

function markdownFor(question,mode,materials) {
  return ['# Задание для Codex',`Режим: ${modes[mode]}`,clean(question),
    ...materials.map((item)=>`## ${item.label}\n\n${item.text}`),'## Проверка\n\nОпиши проверки, команды и ожидаемые результаты. Отметь непроверенные предположения.'].join('\n\n');
}

function memoryEditor(hub,command,project,record,body,refresh) {
  const title=field(record?.title||'',{maxLength:150,required:true});
  const category=field(record?.category||'Архитектура',{maxLength:60,required:true});
  const kind=select(Object.entries(kinds),record?.kind||(body?'proposal':'fact'));
  const text=area(record?.body||body||'',{maxLength:12000});
  const source=field(record?.source||'',{maxLength:450});
  const stale=field('',{type:'checkbox',checked:record?.stale||false});
  const error=el('p',{role:'status',class:'fh-muted'});
  const save=button('Сохранить',async()=>{
    save.disabled=true;
    try {
      await command('memorySave',{id:record?.id,revision:record?.revision,title:title.value,category:category.value,
        kind:kind.value,body:text.value,source:source.value,stale:stale.checked});
      hub.closeDialog();
      await refresh?.();
    } catch(failure){error.textContent=hub.errorText(failure);}
    finally{save.disabled=false;}
  },true);
  hub.dialog(record?'Редактировать запись':'Добавить в память проекта',stack(label('Заголовок',title),row(label('Категория',category),label('Тип',kind)),
    label('Содержание',text),label('Источник',source),label('Устарело',stale),error,save),project.id);
}

export function intelligencePanel(hub,{project,task,scope=()=>({}),extra=()=>[],documents=()=>[],onApply,legacy}={}) {
  const root=el('section',{class:'fh-intelligence'});
  const panel=stack(), tabs=el('nav',{class:'fh-int-tabs','aria-label':'Разделы AI-центра'});
  root.append(tabs,panel);
  let page='assistant', profileState, thread=null, turns=[], request=null, approved=null, selectedProposal=null, transientError='';
  const picked=new Set(), sources=new Map();
  const question=area('',{placeholder:'Что нужно выяснить или изменить?',maxLength:10000});
  const mode=select(Object.entries(modes),'Ask');
  const model=select([]), budget=select([[4000,'Краткий · 4 000'],[16000,'Стандартный · 16 000'],[36000,'Подробный · 36 000']],'16000');
  const includeHistory=field('',{type:'checkbox'});
  const status=el('p',{class:'fh-muted',role:'status'});
  const conversation=el('div',{class:'fh-int-conversation','aria-live':'polite'});
  const contextList=el('div',{class:'fh-int-materials'});
  const send=button('Отправить',()=>void perform(sendRequest),true,{disabled:true});
  const stop=button('Остановить',()=>void perform(async()=>{if(request)await command('stop',{request});}),false,{disabled:true});
  const command=(op,data={})=>hub.command('intelligence',{op,project:project?.id,...scope(),...data});
  const perform=async(action)=>{
    try {status.textContent=''; return await action();}
    catch(error){status.textContent=hub.errorText(error);transientError=status.textContent;}
  };
  const labels=[['assistant','Ассистент'],['models','Модели'],['history','История'],['context','Контекст'],['proposals','Правки'],
    ...(project?[['memory','Память']]:[]),['stats','Статистика'],['settings','Настройки'],...(legacy?[['library','Библиотека промтов']]:[])];

  function invalidate(){approved=null;send.disabled=true;}
  function replaceModels() {
    const current=model.value;
    model.replaceChildren(...(profileState?.profiles||[]).map((item)=>el('option',{value:item.id},item.title)));
    model.value=profileState?.profiles.some((item)=>item.id===current)?current:profileState?.defaultModel||'';
    if(!model.value&&model.options.length) model.selectedIndex=0;
  }
  async function load(){profileState=await command('state');replaceModels();}
  function buttons(){
    tabs.replaceChildren(...labels.map(([key,title])=>button(title,()=>void perform(async()=>{
      page=key;await render();
    }),false,{'aria-current':page===key?'page':null})));
  }
  function selection(){
    return context([...picked].map((key)=>sources.get(key)),Number(budget.value));
  }
  async function refreshMaterials(){
    const additional=await extra();
    const memory=project?await command('memoryList').catch(()=>[]):[];
    const items=[...additional,...projectMaterials(hub,project,task?.()),...memory.filter((item)=>!item.stale).map((item)=>({
      kind:'memory',label:item.title,text:`${kinds[item.kind]} · ${item.category}\n${item.body}\n${item.source}`} ))];
    sources.clear();
    for(const item of items) {
      if((item.path&&!safeContextPath(item.path))||!item.text)continue;
      sources.set(`${item.kind}:${item.path||item.label}:${item.label}`,item);
    }
    for(const key of picked) if(!sources.has(key))picked.delete(key);
    drawMaterials();
  }
  function drawMaterials(){
    contextList.replaceChildren(...[...sources].map(([key,item])=>label(`${item.label} · ${item.kind}`,
      field('',{type:'checkbox',checked:picked.has(key),onchange:(event)=>{
        if(event.currentTarget.checked)picked.add(key);else picked.delete(key);
        invalidate();
      }}))));
    if(!sources.size)contextList.append(muted('Выберите проект, задачу или открытый файл.'));
    invalidate();
  }
  function suggest(){
    const words=question.value.toLocaleLowerCase().match(/[\p{L}\d_-]{3,}/gu)||[];
    const ranked=[...sources].map(([key,item])=>{
      const name=item.label.toLocaleLowerCase(), text=item.text.toLocaleLowerCase().slice(0,4000);
      return [key,words.reduce((score,word)=>score+(name.includes(word)?3:text.includes(word)?1:0),0)];
    }).filter(([,score])=>score).sort((a,b)=>b[1]-a[1]).slice(0,4);
    for(const [key] of ranked)picked.add(key);
    drawMaterials();
    status.textContent=ranked.length?'Материалы отмечены. Проверьте выбор перед отправкой.':'Совпадений нет. Можно выбрать материалы вручную.';
  }
  function preview(){
    const materials=selection();
    const requestText=clean(question.value.trim());
    const output=markdownFor(requestText,mode.value,materials);
    if(output.length>40000)throw new Error('Сократите запрос или выберите меньше материалов');
    const history=includeHistory.checked?turns.slice(-4):[];
    const captured=documents();
    const verified=materials.filter((item)=>item.kind==='draft').flatMap((material)=>{
      const source=[...sources.values()].find((item)=>item.kind==='draft'&&item.path===material.path);
      const doc=captured.find((item)=>item.path===material.path);
      return doc&&source?.revision===doc.version?[doc]:[];
    });
    const lines=stack(muted(`Контекст: ${materials.length} материалов, ${materials.reduce((sum,item)=>sum+item.text.length,0)} символов. История: ${history.length} обменов.`),
      el('pre',{class:'fh-live-code fh-int-preview'},output),
      history.length && el('pre',{class:'fh-live-code fh-int-preview'},history.map((item)=>item.question.slice(0,1000)+'\n'+item.answer.slice(0,1000)).join('\n\n')),
      row(button('Копировать для Codex',()=>hub.copy(output)),
        button('Сохранить Markdown',()=>void perform(()=>command('export',{text:output}))),
        button('Подтвердить контекст',()=>{
          approved={materials,question:requestText,mode:mode.value,profile:model.value,budget:Number(budget.value),
            docs:verified,history:includeHistory.checked};
          send.disabled=!(requestText&&model.value)||!!request;
          hub.closeDialog();
          status.textContent='Контекст проверен. Нажмите «Отправить» для запроса локальной модели.';
        },true,{disabled:!requestText||!model.value||!!request})));
    hub.dialog('Предпросмотр контекста',lines,project?.id);
  }
  async function openThread(id) {
    const value=await command('thread',{thread:id});
    thread=value.id;turns=value.turns;selectedProposal=null;
    question.value='';invalidate();page='assistant';
    await render();
  }
  function clearThread() {
    thread=null;turns=[];question.value='';selectedProposal=null;includeHistory.checked=false;invalidate();
    page='assistant';void perform(render);
  }
  async function sendRequest() {
    if(request||!approved)return;
    const value=approved;
    const id=crypto.randomUUID();
    request=id;send.disabled=true;stop.disabled=false;
    const output=el('pre',{class:'fh-int-answer'});
    conversation.append(pane(value.question,output));
    let buffer='', scheduled=false;
    requests.set(id,(delta)=>{
      buffer+=delta;
      if(scheduled)return;
      scheduled=true;
      requestAnimationFrame(()=>{scheduled=false;output.textContent=clean(buffer);});
    });
    try {
      const result=await command('generate',{thread,request:id,context:value.materials,question:value.question,mode:value.mode,
        budget:value.budget,profile:value.profile,documents:value.docs,history:value.history});
      if(result.canceled){output.textContent+='\nГенерация остановлена.';return;}
      thread=result.id;
      turns.push({id:result.turn,question:value.question,answer:result.answer,mode:value.mode,usage:result.usage,model:model.selectedOptions[0]?.textContent});
      question.value='';invalidate();showTurns();
      status.textContent='Ответ сохранён в личной истории.';
    } finally { requests.delete(id);request=null;stop.disabled=true;send.disabled=!approved;if(page==='assistant')void load().catch(()=>{}); }
  }
  function createTask(item){
    hub.confirm('Создать задачу',`Добавить «${item.title}» в проект «${project.title}»?`,async()=>{
      await hub.save({kind:'task',project_id:project.id,title:item.title,body:item.body,attrs:{status:'planned'}});
      status.textContent='Задача создана.';
    },project.id);
  }
  function changes(turn,proposal) {
    const content=stack(proposal.summary&&muted(proposal.summary));
    const selected=[];
    for(const [index,edit] of proposal.edits.entries()){
      const pick=field('',{type:'checkbox'});
      const after=area(edit.after,{maxLength:20000,'aria-label':'Предложенный фрагмент'});
      selected.push({index,pick,after});
      content.append(pane(edit.path,
        label('Принять этот фрагмент',pick),el('pre',{class:'fh-int-before'},edit.before),
        el('div',{class:'fh-int-after'},label('Предложенный фрагмент',after))));
    }
    if(!selected.length)content.append(muted('В ответе нет подходящих фрагментов.'));
    if(onApply&&selected.length) {
      const apply=button('Применить выбранное',async()=>{
        apply.disabled=true;
        const feedback=content.querySelector('[role=status]');
        try {
          const items=selected.filter(({pick})=>pick.checked).map(({index,after})=>({index,after:after.value}));
          if(!items.length)throw new Error('Отметьте хотя бы один фрагмент');
          const result=await onApply(()=>command('apply',{thread,turn:turn.id,items}));
          if(result?.snapshot) {
            feedback.textContent=`Сервер применил правки. Снимок до применения ${result.snapshot.slice(0,8)}.`;
            selected.forEach(({pick,after})=>{pick.disabled=true;after.disabled=true;});
            return;
          }
        } catch(error){feedback.textContent=hub.errorText(error);}
        apply.disabled=false;
      },true);
      content.append(apply,el('p',{role:'status',class:'fh-muted'}));
    }
    return content;
  }
  function showTurns() {
    conversation.replaceChildren(...turns.map((turn)=>{
      const proposal=parseProposal(turn.mode,turn.answer);
      return pane(turn.question,row(badge(modes[turn.mode]||turn.mode),turn.model&&muted(turn.model),
        turn.usage&&muted(`${turn.usage.input} входных, ${turn.usage.output} выходных токенов`)),
        el('pre',{class:'fh-int-answer'},proposal?.summary||turn.answer),
        proposal?.tasks?.length&&project&&hub.canWrite(project.id)&&stack(proposal.tasks.map((item)=>
          pane(item.title,muted(item.body),button('Создать задачу',()=>createTask(item))))),
        proposal?.findings?.length&&stack(proposal.findings.map((item)=>pane(item.category,
          row(badge(item.severity),item.path&&muted(item.path+(item.line?':'+item.line:''))),
          muted(item.explanation),item.suggestion&&muted(item.suggestion),item.confidence&&muted(item.confidence),
          project&&hub.canWrite(project.id)&&button('Создать задачу после проверки',()=>createTask({
            title:`${item.category} · ${item.path||'Ревью'}`.slice(0,180),
            body:[item.explanation,item.suggestion,item.confidence].filter(Boolean).join('\n\n'),
          }))))),
        proposal?.edits&&button('Предпросмотр правок',()=>{selectedProposal=turn;page='proposals';void perform(render);}),
        row(button('Копировать ответ',()=>hub.copy(turn.answer)),
          project&&hub.canWrite(project.id)&&button('Предложить в память',()=>memoryEditor(hub,command,project,null,turn.answer.slice(0,12000)))));
    }));
  }
  function profileEditor(record) {
    const title=field(record?.title||'',{maxLength:120}), name=field(record?.model||'',{maxLength:200});
    const kind=select(Object.entries(providerNames),record?.provider||'ollama');
    const endpoint=field(record?.endpoint||endpoints[kind.value],{maxLength:200});
    kind.onchange=()=>{endpoint.value=endpoints[kind.value];};
    const key=field('',{type:'password',maxLength:1000,placeholder:record?.hasKey?'Сохранён в системном хранилище':'Необязательно'});
    const removeKey=field('',{type:'checkbox'});
    const feedback=el('p',{role:'status',class:'fh-muted'});
    const submit=button('Сохранить',async()=>{
      submit.disabled=true;
      try{
        await command('profileSave',{profile:record?.id,title:title.value,model:name.value,provider:kind.value,endpoint:endpoint.value,key:key.value,clearKey:removeKey.checked});
        hub.closeDialog();await load();await render();
      }catch(error){feedback.textContent=hub.errorText(error);}
      finally{submit.disabled=false;}
    },true);
    hub.dialog(record?'Настройки модели':'Подключить модель',stack(label('Название',title),label('Провайдер',kind),label('Локальный адрес',endpoint),
      label('Точное имя модели на сервере',name),label('Ключ локального API',key),record?.hasKey&&label('Удалить сохранённый ключ',removeKey),feedback,submit),project?.id);
  }

  async function searchRepository() {
    const term=question.value.trim().slice(0,500);
    if(!term)throw new Error('Введите запрос или название файла');
    status.textContent='Проверяем права и обновляем локальный индекс…';
    const response=await command('indexSearch',{query:term});
    for(const result of response.results){
      const label=`${result.path} · GitHub ${response.base.slice(0,8)} · строка ${result.line}`;
      const item={kind:'github',label,path:result.path,text:result.excerpt};
      sources.set(`github:${item.path}:${item.label}`,item);
    }
    drawMaterials();
    status.textContent=`Индекс: ${response.available} текстовых файлов. Совпадений: ${response.results.length}. Выберите нужные фрагменты.`;
  }
  async function render() {
    buttons();
    panel.replaceChildren(status);
    status.textContent=transientError;
    transientError='';
    if(!profileState)await load();
    if(page==='library'){panel.append(legacy());return;}
    if(page==='assistant'||page==='context'){
      await refreshMaterials();
      showTurns();
      panel.append(page==='assistant'&&row(button('Новый диалог',clearThread,false,{disabled:!!request}),stop),
        page==='assistant'&&conversation,
        row(label('Режим',mode),label('Модель',model)),
        !model.options.length&&muted('Добавьте локальную модель во вкладке «Модели». Подготовка контекста для Codex доступна без модели.'),
        label('Запрос',question),label('Объём контекста',budget),turns.length>0&&label('Включить последние четыре обмена',includeHistory),
        el('details',{open:page==='context'},el('summary',null,'Материалы'),contextList,
          row(button('Обновить список',()=>void perform(refreshMaterials)),button('Подобрать по запросу',suggest),scope().session&&button('Искать в репозитории',()=>void perform(searchRepository)))),
        row(button('Предпросмотр контекста',()=>void perform(async()=>preview())),page==='assistant'&&send));
      return;
    }
    if(page==='models') {
      panel.append(button('Добавить модель',()=>profileEditor(),true),...profileState.profiles.map((item)=>{
        const feedback=el('p',{class:'fh-muted',role:'status'});
        return pane(item.title,muted(`${providerNames[item.provider]} · ${item.model} · ${item.endpoint} · локальный текстовый API с потоковым ответом`),feedback,
          row(button('Проверить',()=>void perform(async()=>{
            feedback.textContent='Запрашиваем список моделей…';
            try {
              const result=await command('check',{profile:item.id});
              feedback.textContent=result.found?`Модель доступна${result.found.version?' · версия '+result.found.version:''}`:
                `Модель отсутствует. Сервер: ${result.models.join(', ').slice(0,600)||'пустой список'}`;
            } catch(error){feedback.textContent=hub.errorText(error);}
          })),button('Изменить',()=>profileEditor(item)),
          button('По умолчанию',()=>void perform(async()=>{await command('default',{profile:item.id});status.textContent='Модель сохранена по умолчанию.';})),
          project&&button('Рекомендовать для проекта',()=>void perform(async()=>{await command('recommend',{profile:item.id});status.textContent='Рекомендация сохранена в вашем профиле.';})),
          button('Удалить',()=>hub.confirm('Удалить модель',item.title,async()=>{await command('profileRemove',{profile:item.id});await load();await render();},project?.id))));
      }));return;
    }
    if(page==='memory'){
      const records=await command('memoryList');
      const list=stack(), search=field('',{type:'search',placeholder:'Поиск по памяти проекта'});
      const draw=()=>list.replaceChildren(...records.filter((item)=>[item.title,item.body,item.kind,item.category].join(' ').toLowerCase().includes(search.value.toLowerCase()))
        .map((item)=>pane(item.title,row(badge(kinds[item.kind]),badge(item.category),item.stale&&badge('Устарело')),
          muted(item.body),item.source&&muted(item.source),hub.canWrite(project.id)&&row(
            button('Изменить',()=>memoryEditor(hub,command,project,item,null,render)),
            button('Удалить',()=>hub.confirm('Удалить запись',item.title,async()=>{
              await command('memoryDelete',{id:item.id,revision:item.revision});await render();
            },project.id))))));
      search.oninput=draw;draw();
      panel.append(row(search,hub.canWrite(project.id)&&button('Добавить запись',()=>memoryEditor(hub,command,project,null,null,render),true)),
        !records.length&&muted('Память проекта пока пуста.'),list);return;
    }
    if(page==='history'||page==='stats'){
      await load();
      panel.append(muted(profileState.persistent?'Личная история хранится в системном шифрованном хранилище.':'Шифрование недоступно. История удалится при выходе или закрытии лаунчера.'),
        !profileState.threads.length&&muted('Диалогов для текущей области пока нет.'),
        ...profileState.threads.map((item)=>pane(item.title,muted(new Date(item.updated).toLocaleString('ru-RU')),
          page==='stats'?muted(item.usage?`${item.usage.input} входных / ${item.usage.output} выходных токенов по данным провайдера`:'Провайдер не сообщил расход токенов'):
            row(button('Открыть',()=>void perform(()=>openThread(item.id)),false,{disabled:!!request}),
              button('Удалить',()=>hub.confirm('Удалить диалог',item.title,async()=>{
                await command('threadDelete',{thread:item.id});
                if(thread===item.id){thread=null;turns=[];invalidate();}
                await render();
              },project?.id),false,{disabled:!!request})))));
      return;
    }
    if(page==='proposals'){
      const known=turns.filter((item)=>parseProposal(item.mode,item.answer)?.edits);
      const choice=selectedProposal||known.at(-1);
      panel.append(row(known.map((turn)=>button(turn.question.slice(0,60),()=>{selectedProposal=turn;void perform(render);}))),
        choice?changes(choice,parseProposal(choice.mode,choice.answer)):muted('Предложения появятся здесь после запроса в режиме «Правки».'),
        !onApply&&muted('Для применения к совместному черновику запросите правку в FHub Live.'));
      return;
    }
    panel.append(pane('Подключение и хранение',muted('Запустите локальный сервер, загрузите модель и добавьте её во вкладке «Модели».'),
      muted(profileState.persistent?'Ключи и личные диалоги зашифрованы системным хранилищем.':'История и ключи доступны только в текущем сеансе.'),
      muted('Материалы передаются на выбранный локальный сервер после подтверждения контекста. Codex использует ручной экспорт Markdown.')));
  }

  for(const control of [question,mode,model,budget,includeHistory])control.addEventListener('input',invalidate);
  const api={root,refresh(){void perform(async()=>{await load();await refreshMaterials();});},
    openReview(path,before,after){
      if(!safeContextPath(path))return;
      selectedDiff={kind:'draft',label:'Сравнение · '+path,path,text:`Исходный GitHub\n${before.slice(0,7000)}\n\nСовместный черновик\n${after.slice(0,7000)}`};
      picked.add('draft:'+path+':'+selectedDiff.label);
      question.value='Проверь выбранное изменение. Укажи только замечания, которые опираются на контекст.';
      mode.value='Review';page='assistant';
      void perform(render);
    },openDiagnostic(text){
    const value=clean(text).slice(0,6000);
    question.value='Объясни причину ошибки и предложи способ проверки.';
    mode.value='Debug';page='assistant';
    diagnostic=value; picked.add('runtime:Выбранная строка Runtime:Выбранная строка Runtime');
    void perform(render);
  },dispose(){if(request){requests.delete(request);void command('stop',{request}).catch(()=>{});}}};
  let diagnostic='', selectedDiff;
  const initialExtra=extra;
  extra=async()=>[...await initialExtra(),...(selectedDiff?[selectedDiff]:[]),...(diagnostic?[{kind:'runtime',label:'Выбранная строка Runtime',text:diagnostic}]:[])];
  if(task?.()){mode.value='Plan';question.value='Составь техническое задание, критерии готовности и подзадачи.';}
  void perform(render);
  return api;
}

export function intelligenceView(hub,legacy) {
  const project=hub.project(hub.projectId), key=`${hub.member.id}:${project?.id||''}`;
  if(centers.get(hub)?.key!==key) {
    centers.get(hub)?.value.dispose();
    const task=targets.get(hub);
    const value=intelligencePanel(hub,{project,task:()=>task?.project_id===project?.id?task:null,legacy:()=>legacy(hub)});
    centers.set(hub,{key,value});
    targets.delete(hub);
  }
  return centers.get(hub).value.root;
}
