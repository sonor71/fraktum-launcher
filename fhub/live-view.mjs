import { paintIfChanged } from './stability.mjs';
import { intelligencePanel } from './intelligence-view.mjs';
import { safeContextPath } from './intelligence-domain.mjs';
import { area, badge, button, el, field, label, link, markdown, muted, pane, row, select, simpleList, stack } from './ui.mjs';
import { runtimeView } from './runtime-view.mjs';
import { connectLiveComms } from './comms-view.mjs';
import { redactContext } from './collaboration.mjs';
import { applyServer, bindDocument, fromBase64, languageFor, liveLimit, pendingPayload, recoveryOrigin, relativeCursor, remoteCursor, toBase64 } from './live-document.mjs';

const screens = new WeakMap();
const requested = new WeakMap();
const eventNames = { created:'Сессия создана', joined:'Вход', left:'Выход', invited:'Приглашение', added:'Создание', moved:'Перемещение',
  removed:'Удаление', snapshot:'Снимок', published:'Коммит', ended:'Завершение', patch:'Применена правка' };
const secret = (path) => /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|ed25519)|(?:secrets?|credentials)(?:\.[^/]*)?)$|\.(?:pem|pfx|p12|key)$/i.test(path);
const leaf = (path) => path.split('/').at(-1);
const parent = (path) => path.split('/').slice(0,-1).join('/');
const pathURL = (path) => path.split('/').map(encodeURIComponent).join('/');
const now = (date) => new Date(date).toLocaleString('ru-RU');
const tone = (value) => [...value].reduce((hash,c) => hash+c.charCodeAt(0),0)%8;
const hidden = (element, flag) => { element.hidden = flag; };
const replace = (element, ...children) => element.replaceChildren(...children.filter(Boolean));
const command = (hub, op, args = {}) => hub.command('github',{...args,op});

export function resetLive(hub) {
  screens.get(hub)?.dispose();
  screens.delete(hub);
  requested.delete(hub);
}
export function liveFromTask(hub, task, file) {
  hub.closeDialog();
  requested.set(hub,{ task, file });
  hub.go('live',task.project_id);
}
export function liveTaskActions(hub, task) {
  const box = stack(button('Открыть FHub Live для задачи', () => liveFromTask(hub,task)),
    button('Выбрать связанный файл для Live', () => hub.run(async () => {
      const links = await command(hub,'taskLinks',{project:task.project_id,task:task.id});
      if (!box.isConnected) return;
      box.append(simpleList(links.filter((item) => item.kind==='file'),(item) =>
        button(item.target,() => liveFromTask(hub,task,item)), 'Нет файлов GitHub, связанных с задачей'));
    })));
  return box;
}

export function activeLiveProject(hub) {
  const view=screens.get(hub);
  return view?.active() ? view.project : null;
}

export function liveView(hub) {
  const old = screens.get(hub);
  const target = requested.get(hub);
  const project = hub.project(hub.projectId);
  if (old?.active()) {
    if (old.project===project?.id) {
      if(target) { requested.delete(hub); old.openTarget(target); }
      old.resume();
      return old.root;
    }
    return pane('FHub Live',muted('На другом проекте уже открыта рабочая сессия.'),
      button('Вернуться в рабочую сессию',()=>hub.go('live',old.project),true));
  }
  if (!project) {
    old?.dispose();
    screens.delete(hub);
    return pane('FHub Live',muted('Выберите проект в верхней панели FHub.'));
  }
  if (old?.project === project.id && !target) { old.resume(); return old.root; }
  old?.dispose();
  const view = createScreen(hub,project,target);
  screens.set(hub,view);
  requested.delete(hub);
  return view.root;
}

function createScreen(hub, project, target) {
  const root = el('div',{class:'fh-live'});
  const header = el('header',{class:'fh-live-top fh-row'});
  const status = el('footer',{class:'fh-live-status','aria-live':'polite'});
  const left = el('aside',{class:'fh-live-side'});
  const assistantHost=el('div',{hidden:true});
  const rightDetails=el('div',{class:'fh-stack'});
  const right = el('aside',{class:'fh-live-side'},assistantHost,rightDetails);
  const center = el('main',{class:'fh-live-center'});
  const tabs = el('div',{class:'fh-live-tabs'});
  const host = el('div',{class:'fh-live-editor','aria-label':'Редактор кода'});
  const preview = el('div',{class:'fh-live-preview'});
  const chat = el('div',{class:'fh-live-chat',hidden:true});
  const grid = el('div',{class:'fh-live-grid'},left,center,right);
  const lobby = stack(el('h2',null,'FHub Live'),muted('Загружаем репозитории проекта…'));
  const client = crypto.randomUUID();
  const projectId = project.id;
  const account = hub.member.id;
  const documents = new Map();
  const folders = new Map();
  const expanded = new Set(['']);
  let active, room, repo, editor, markers, Y, monaco, runtime, assistant;
  let assistantOpen=false;
  let alive = true;
  let busy = false;
  let connected = false;
  let localPersistence = true;
  let timer;
  let previewPath = '';
  let lastAck = null;
  let fault = '';
  let records = [];
  let partners = [];
  let writable = false;
  let leftHidden = false;
  let rightHidden = false;
  let currentList = [];
  let selectedTask = target?.task;
  let preselectFile = target?.file;
  let selectedBranch;
  let published;
  let elapsed = 0;
  let epoch = 0;
  let lastVisiblePoll = 0;
  let tabsSignature = '';
  let rightSignature = '';
  let activitySignature = '';
  center.append(tabs, host, preview);
  root.append(lobby);
  const manager = () => ['owner','admin'].includes(hub.member?.role) && hub.canWrite(projectId);
  const valid = () => alive && hub.member?.id===account;
  const call = (op, args = {}) => command(hub,op,{project:projectId,repository:repo?.id,session:room?.id,...args});
  const handle = (run) => async (...args) => {
    try { await run(...args); }
    catch (error) {
      if (!valid()) return;
      fault = hub.errorText(error);
      if (room) updateStatus();
      else lobby.append(muted(fault));
    }
  };

  function reportActivity() {
    const live=Boolean(room);
    const pending=live&&[...documents.values()].some((item)=>item.flight||item.pending.length);
    const signature=`${live}:${Boolean(pending)}`;
    if(signature===activitySignature)return;
    activitySignature=signature;
    void hub.command('workState',{live,pending:Boolean(pending)}).catch(()=>{if(activitySignature===signature)activitySignature='';});
  }

  function updateStatus() {
    reportActivity();
    const current = editor?.getPosition();
    const waiting = [...documents.values()].some((item) => item.flight || item.pending.length);
    replace(status,
      el('span',{class:connected?'fh-live-ok':'fh-live-wait'}, connected ? 'На связи' : 'Переподключение'),
      current && el('span',null,`Стр ${current.lineNumber} · Стлб ${current.column}`),
      active && el('span',null,active.model.getLanguageId()),
      el('span',null,waiting ? 'Есть неподтверждённые правки' : lastAck ? `Сервер подтвердил ${new Date(lastAck).toLocaleTimeString('ru-RU')}` : 'Ожидаем подтверждение сервера'),
      elapsed ? el('span',null,`${elapsed} мс`) : null,
      !localPersistence && muted('Локальное шифрование недоступно · хранение на сервере'),
      fault && el('span',{class:'fh-live-error',role:'status'},fault),
    );
  }

  async function loadLobby() {
    try {
      currentList = await call('linked');
      if (!valid() || room) return;
      repo = currentList.find((item) => item.id===preselectFile?.repository_id) || currentList[0];
      if (!repo) {
        replace(lobby,el('h2',null,'FHub Live'),muted('У проекта нет доступных подключённых репозиториев GitHub.'),
          button('Перейти к репозиториям',() => hub.go('repositories',projectId)));
        return;
      }
      await drawLobby();
    } catch (error) {
      if (valid()) replace(lobby,el('h2',null,'FHub Live'),muted(hub.errorText(error)),
        row(button('Повторить',() => void loadLobby()),button('Подключение GitHub',() => hub.go('repositories',projectId))));
    }
  }

  async function drawLobby() {
    const picked = repo;
    const [rooms, branches] = await Promise.all([call('liveList'),call('branches')]);
    if (!valid() || repo!==picked || room) return;
    selectedBranch = picked.primaryBranch || picked.defaultBranch;
    const branchNames = [...new Set([selectedBranch,...branches.map((item) => item.name)])];
    const branchEntry = field(selectedBranch,{maxLength:250,required:true});
    branchEntry.setAttribute('list','fh-live-branches');
    const title = field(selectedTask?.title || '',{maxLength:120,required:true,placeholder:'Название сессии'});
    const projectSelect = select(hub.projects().map((entry) => [entry.id,entry.title]),projectId,
      {onchange:(event) => hub.go('live',event.target.value)});
    replace(lobby,el('h2',null,'FHub Live'),row(label('Проект',projectSelect),
      label('Репозиторий',select(currentList.map((item)=>[item.id,item.name]),repo.id,{onchange:handle(async (event) => {
        repo=currentList.find((item)=>item.id===event.target.value);
        await drawLobby();
      })}))),
      selectedTask && pane('Задача',selectedTask.title,muted(selectedTask.body)),
      manager() && pane('Новая сессия',el('datalist',{id:'fh-live-branches'},branchNames.map((name)=>el('option',{value:name}))),
        row(label('Название',title),label('Рабочая ветка',branchEntry),button('Создать сессию',handle(async () => {
          if (!title.reportValidity() || !branchEntry.reportValidity()) return;
          const created=await call('liveCreate',{title:title.value.trim(),branch:branchEntry.value.trim(),task:selectedTask?.id});
          await enter(created);
        }),true))),
      pane('Рабочие сессии',simpleList(rooms,(item) => row(el('strong',null,item.title),badge(item.branch),
        muted(item.base_sha.slice(0,8)),item.invited && badge('Вас пригласили'),
        item.ended_at ? row(muted(`Завершена ${now(item.ended_at)}`),
          button('История',handle(()=>historyDialog(item.id)))) : row(badge(`${item.online || 0} онлайн`),
          button('Присоединиться',handle(async () => enter(await call('liveJoin',{session:item.id}))),true))),
      'В этом репозитории ещё нет рабочих сессий'),button('Обновить список',handle(drawLobby))));
  }

  async function enter(next) {
    if (!valid() || room) return;
    if (!document.querySelector('[data-fhub-monaco]')) document.head.append(
      el('link',{rel:'stylesheet',href:new URL('./generated/live-editor.css',import.meta.url).href,'data-fhub-monaco':'true'}));
    const imported = await import('./generated/live-editor.js');
    if (!valid() || room) return;
    ({Y,monaco}=imported);
    room=next;
    selectedTask=hub.entries('task',projectId).find((item)=>item.id===room.task_id) || selectedTask;
    writable=hub.canWrite(projectId);
    connected=false;
    lastAck=null;
    fault='';
    folders.clear();
    expanded.clear();
    expanded.add('');
    root.replaceChildren(header,grid,status);
    editor=monaco.editor.create(host,{model:null,theme:'vs-dark',automaticLayout:true,fontSize:13,
      tabSize:2,minimap:{enabled:true},scrollBeyondLastLine:false,readOnly:!writable,renderWhitespace:'selection'});
    markers=editor.createDecorationsCollection();
    const key=monaco.KeyMod.CtrlCmd, shift=monaco.KeyMod.Shift;
    editor.addCommand(key | monaco.KeyCode.KeyS,() => void tick());
    editor.addCommand(key | monaco.KeyCode.KeyP,() => quickFind());
    editor.addCommand(key | monaco.KeyCode.KeyZ,() => { if (writable) active?.undo.undo(); });
    editor.addCommand(key | shift | monaco.KeyCode.KeyZ,() => { if (writable) active?.undo.redo(); });
    editor.onDidChangeCursorPosition(updateStatus);
    assistant=intelligencePanel(hub,{
      project,task:()=>selectedTask,scope:()=>({repository:repo?.id,session:room?.id}),
      extra:()=>{
        const selection=editor.getSelection();
        return [
          {kind:'github',label:'Исходная версия GitHub',text:`${repo.name} · ${room.branch} · ${room.base_sha}`},
          ...[...documents.values()].filter((item)=>!item.row.deleted&&safeContextPath(item.row.path)).slice(0,12)
            .map((item)=>({kind:'draft',label:item.row.path,path:item.row.path,revision:!item.flight&&!item.pending.length?item.version:null,text:item.text.toString().slice(0,16000)})),
          active&&safeContextPath(active.row.path)&&selection&&!selection.isEmpty()?
            {kind:'selection',label:'Выделенный фрагмент · '+active.row.path,path:active.row.path,text:active.model.getValueInRange(selection)}:null,
        ].filter(Boolean);
      },
      documents:()=>[...documents.values()].filter((item)=>!item.flight&&!item.pending.length&&!item.row.deleted)
        .map((item)=>({document:item.row.id,version:item.version,path:item.row.path})),
      onApply:async(apply)=>{
        await tick();
        if(!writable||!connected||[...documents.values()].some((item)=>item.flight||item.pending.length))
          throw new Error('Для применения дождитесь синхронизации черновика и проверьте доступ на запись');
        const result=await apply();
        if(result?.snapshot)await tick();
        return result;
      },
    });
    runtime=runtimeView(hub,{project,repository:repo,room,root,markers:()=>monaco.editor.getModelMarkers({})
      .slice(0,200).map((mark)=>({text:mark.message,source:String(mark.source||'Monaco'),
        level:mark.severity===monaco.MarkerSeverity.Error?'error':mark.severity===monaco.MarkerSeverity.Warning?'warn':'info',
        path:[...documents.values()].find((item)=>item.model.uri.toString()===mark.resource.toString())?.row.path,
        line:mark.startLineNumber})),openFile:async(path,line)=>{
      await open(path);
      if(active?.row.path===path)editor.revealLineInCenter(line);
      if(active?.row.path===path)editor.setPosition({lineNumber:line,column:1});
    },task:()=>selectedTask,intelligence:(text)=>{
      assistantOpen=true;
      rightHidden=false;hidden(right,false);grid.classList.remove('no-right');showRight();showHeader();
      assistant.openDiagnostic(text);
    },chat:(target)=>connectLiveComms(hub,projectId,room.id,target)});
    root.insertBefore(runtime.dock,status);
    showHeader();
    showTabs();
    showRight();
    await handle(()=>loadFolder(''))('');
    if (!room || !valid()) return;
    showTree();
    await tick();
    if (preselectFile && preselectFile.repository_id===repo.id) await handle(open)(preselectFile.target);
    preselectFile=null;
    schedule();
  }

  function schedule() {
    clearInterval(timer);
    timer=setInterval(() => {
      const visible=root.isConnected&&!root.closest('[hidden]');
      const unsent=[...documents.values()].some((item)=>item.pending.length||item.flight);
      if (visible||unsent||Date.now()-lastVisiblePoll>=9000) void tick();
    },1800);
  }

  async function loadFolder(path) {
    const session=room.id;
    const result=await call('liveTree',{path});
    if (valid() && session===room?.id) folders.set(path,result);
  }

  function showHeader() {
    const sizing=el('details',null,el('summary',null,'Панели'),
      row(label('Файлы',field('245',{type:'range',min:160,max:410,oninput:(e)=>grid.style.setProperty('--live-left',e.target.value+'px')})),
        label('Участники',field('240',{type:'range',min:160,max:410,oninput:(e)=>grid.style.setProperty('--live-right',e.target.value+'px')}))),
      row(button(leftHidden?'Показать файлы':'Свернуть файлы',() => {
        leftHidden=!leftHidden; hidden(left,leftHidden); grid.classList.toggle('no-left',leftHidden); showHeader();
      }),button(rightHidden?'Показать сведения':'Свернуть сведения',() => {
        rightHidden=!rightHidden; hidden(right,rightHidden); grid.classList.toggle('no-right',rightHidden); showHeader();
      }),button('Полный экран',()=>{root.classList.toggle('fullscreen'); editor?.layout();})));
    replace(header,el('strong',null,project.title),badge(repo.name),badge(room.branch),muted(room.base_sha.slice(0,8)),
      button('Сохранить',() => void tick()),button('Изменения',handle(changesDialog)),writable && repo.canPush && button('Создать коммит',handle(changesDialog),true),
      button(assistantOpen?'Скрыть ассистента':'ИИ-ассистент',()=>{
        assistantOpen=!assistantOpen;
        if(assistantOpen){rightHidden=false;hidden(right,false);grid.classList.remove('no-right');assistant.refresh();}
        showRight();showHeader();
      }),
      button('Звонок Live',handle(()=>connectLiveComms(hub,projectId,room.id,chat,true))),
      button(chat.hidden?'Чат Live':'Скрыть чат',handle(async()=>{
        if (!chat.hidden) { chat.remove();chat.hidden=true;showHeader();return; }
        right.append(chat);chat.hidden=false;
        try {await connectLiveComms(hub,projectId,room.id,chat);} catch(error) {chat.remove();chat.hidden=true;throw error;}
        showHeader();
      })),
      manager() && button('Пригласить',invite),button('Выйти',handle(()=>leave(false))),
      manager() && button('Завершить',()=>hub.confirm('Завершить сессию','Черновики и история останутся на сервере.',()=>leave(true),projectId)),
      sizing,runtime?.controls);
  }

  function virtualChildren(folder) {
    const base=folders.get(folder)||[];
    const items=new Map(base.map((item)=>[item.path,item]));
    for (const item of records) {
      if (item.original_path && parent(item.original_path)===folder) items.delete(item.original_path);
      if (item.deleted) continue;
      if (parent(item.path)===folder) items.set(item.path,{ ...item, name:leaf(item.path),type:item.kind==='folder'?'dir':'file' });
      else {
        const prefix=folder ? folder+'/' : '';
        if (item.path.startsWith(prefix)) {
          const name=item.path.slice(prefix.length).split('/')[0];
          const implied=prefix+name;
          if (!items.has(implied)) items.set(implied,{path:implied,name,type:'dir'});
        }
      }
    }
    return [...items.values()].sort((a,b)=>(a.type!==b.type?(a.type==='dir'?-1:1):a.name.localeCompare(b.name)));
  }

  function showTree() {
    const tree = (folder) => simpleList(virtualChildren(folder),(item) =>
      stack(button(row(item.type==='dir' ? (expanded.has(item.path)?'▾':'▸') : '·',item.name,
        item.kind==='file' && (item.version || !item.original_path || item.path!==item.original_path) && badge(item.original_path?'M':'A')),
      handle(async () => {
        if (item.type!=='dir') { await open(item.path); return; }
        if (expanded.has(item.path)) expanded.delete(item.path);
        else {
          expanded.add(item.path);
          if (!folders.has(item.path)) await loadFolder(item.path);
        }
        showTree();
      }),false,{class:'fh-entry-link',title:item.path,'aria-expanded':item.type==='dir'?String(expanded.has(item.path)):null}),
      item.type==='dir' && expanded.has(item.path) && el('div',{class:'fh-live-indent'},tree(item.path)),
      writable && item.id && item.kind==='folder' && row(button('Переместить',()=>mutatePath(item,false)),
        button('Удалить',()=>mutatePath(item,true)))), 'Папка пуста');
    replace(left,row(el('strong',null,'Файлы'),button('Поиск',quickFind,false,{title:'Ctrl+P'})),
      writable && row(button('Файл',()=>addPath('file')),button('Папка',()=>addPath('folder'))),tree(''));
  }

  function quickFind() {
    const query=field('',{type:'search',placeholder:'Имя файла или текст'});
    const output=stack(muted('Поиск по имени охватывает GitHub и черновики. По содержимому проверяется выбранная папка.'));
    const folder=field(active ? parent(active.row.path) : '',{maxLength:512,placeholder:'Папка от корня'});
    const content=field('',{type:'checkbox'});
    const find=handle(async () => {
      const term=query.value.trim();
      if (term.length<2) { output.replaceChildren(muted('Введите минимум два символа')); return; }
      const result=new Map();
      let truncated=false;
      if (content.checked) {
        const {items,limited}=await call('liveSearchText',{path:folder.value.trim(),term});
        if (!output.isConnected) return;
        for (const item of items) result.set(item.path,item);
        truncated=limited;
        const scope=folder.value.trim();
        for (const doc of documents.values()) {
          if (parent(doc.row.path)!==scope || secret(doc.row.path)) continue;
          const line=doc.text.toString().split('\n').findIndex((item)=>item.toLowerCase().includes(term.toLowerCase()));
          if (line>=0) result.set(doc.row.path,{line:line+1});
          else result.delete(doc.row.path);
        }
      } else {
        const {items,limited}=await call('liveSearch',{term});
        if (!output.isConnected) return;
        for (const item of items) result.set(item.path,item);
        for (const item of records) {
          if (item.original_path) result.delete(item.original_path);
          if (!item.deleted && item.kind==='file' && item.path.toLowerCase().includes(term.toLowerCase())) result.set(item.path,item);
        }
        if (limited) fault='GitHub вернул неполное дерево';
      }
      output.replaceChildren(simpleList([...result],([path,item])=>button(path+(item.line?` · ${item.line}`:''),handle(async()=>{
        hub.closeDialog();
        await open(path);
        if (item.line && active?.row.path===path) {editor.setPosition({lineNumber:item.line,column:1});editor.revealPositionInCenter({lineNumber:item.line,column:1});}
      })), 'Файлы не найдены'),truncated ? muted('Проверены первые 20 текстовых файлов выбранной папки') : '');
    });
    query.addEventListener('keydown',(event)=>{if(event.key==='Enter') void find();});
    hub.dialog('Поиск файлов',stack(row(query,el('label',null,content,'По содержимому'),folder,button('Найти',find)),output),projectId);
    query.focus();
  }

  function addPath(kind) {
    const path=field('',{placeholder:'src/example.js',required:true,maxLength:512});
    hub.form(kind==='file'?'Создать файл':'Создать папку',el('form',{class:'fh-form'},label('Путь от корня',path)),async () => {
      const result=await call('liveAdd',{path:path.value.trim(),kind});
      await tick();
      if (kind==='file') await open(result.path);
    },'Создать',projectId);
  }
  function mutatePath(item, remove) {
    const args={document:item.id,path:item.path,version:item.version};
    if (remove) {
      hub.confirm('Удалить из рабочего дерева',item.path, async () => {await call('liveRemove',args); await tick();},projectId);
      return;
    }
    const destination=field(item.path,{required:true,maxLength:512});
    hub.form('Переименовать или переместить',el('form',{class:'fh-form'},label('Новый путь',destination)),async () => {
      await call('liveMove',{...args,destination:destination.value.trim()});
      await tick();
    },'Переместить',projectId);
  }

  async function open(path) {
    if (!room || !valid()) return;
    const ticket=++epoch;
    const existing=[...documents.values()].find((item)=>item.row.path===path && !item.row.deleted);
    if (existing) { activate(existing); return; }
    if (documents.size>=6) throw new Error('Закройте одну из шести вкладок');
    const result=await call('liveOpen',{path});
    if (!valid() || ticket!==epoch || !room) return;
    if (result.binary) {
      active=null;
      previewPath=path;
      editor.setModel(null);
      hidden(host,true);
      hidden(preview,false);
      const extension=path.split('.').at(-1).toLowerCase();
      preview.replaceChildren(el('h3',null,path),result.image && ['png','jpg','jpeg','gif','webp'].includes(extension) ?
        el('img',{src:`data:image/${extension==='jpg'?'jpeg':extension};base64,${result.image}`,alt:path}) :
        muted(`Просмотр через GitHub · ${result.size} Б`),
      link('Открыть в GitHub',repo.url+'/blob/'+room.base_sha+'/'+pathURL(path),true));
      showTabs();
      return;
    }
    if (!result.data) throw new Error('Файл обновился при открытии. Повторите запрос');
    const document=bindDocument(Y,monaco,room.id,result.row,result.data,result.original,changed);
    documents.set(document.row.id,document);
    activate(document);
    const saved=await call('liveOutboxRead',{document:document.row.id});
    if (!valid() || !documents.has(document.row.id)) return;
    localPersistence=saved.persistent;
    if (saved.payload) Y.applyUpdate(document.ydoc,fromBase64(saved.payload),recoveryOrigin);
    updateStatus();
  }

  function activate(document) {
    if (active) active.view=editor.saveViewState();
    active=document;
    previewPath='';
    hidden(preview,true);
    hidden(host,false);
    editor.setModel(document.model);
    editor.updateOptions({readOnly:!writable || document.row.deleted});
    if (document.view) editor.restoreViewState(document.view);
    editor.focus();
    showTabs();
    showRight();
    showCursors();
    updateStatus();
  }
  function close(document) {
    if (document.pending.length || document.flight) { fault='Сохраните правки перед закрытием вкладки'; updateStatus(); return; }
    if (active===document) {
      editor.setModel(null);
      active=null;
    }
    documents.delete(document.row.id);
    document.dispose();
    if (!active && documents.size) activate([...documents.values()].at(-1));
    else {showTabs(); showRight();}
  }
  function changed(document) {
    void backup(document);
    showTabs();
    updateStatus();
  }
  function backup(document) {
    const payload=pendingPayload(Y,document);
    if (payload===document.savedState) return document.storing;
    if (payload.length>liveLimit) {fault='Пакет превысил лимит. Скопируйте изменения перед закрытием';return document.storing;}
    document.savedState=payload;
    const session=room?.id, repository=repo?.id;
    document.storing=document.storing.catch(()=>{}).then(async() => {
      if (hub.member?.id!==account || !session) return;
      const saved=await command(hub,'liveOutboxPut',{project:projectId,repository,session,document:document.row.id,payload});
      if (valid()) localPersistence=saved.persistent;
    }).catch((error)=>{
      if (document.savedState===payload) document.savedState=null;
      if (valid()) {fault=hub.errorText(error);updateStatus();}
    });
    return document.storing;
  }
  function showTabs() {
    const signature=JSON.stringify([active?.row.id,previewPath,[...documents.values()].map((item)=>
      [item.row.id,item.row.path,Boolean(item.pending.length||item.flight)])]);
    tabsSignature=paintIfChanged(tabsSignature,signature,()=>replace(tabs,...[...documents.values()].map((item)=>
      el('div',{class:item===active?'active':''},button((item.pending.length||item.flight?'● ':'')+leaf(item.row.path),()=>activate(item),false,{title:item.row.path}),
        button('×',()=>close(item),false,{'aria-label':'Закрыть '+item.row.path}))),previewPath && badge(leaf(previewPath))));
  }

  async function flush(document) {
    if (document.row.deleted || !writable) return;
    if (!document.flight && document.pending.length) {
      const packets=document.pending.splice(0,document.pending.length);
      const update=Y.mergeUpdates(packets);
      if (toBase64(update).length>liveLimit) {
        document.pending.unshift(...packets);
        throw new Error('Пакет черновика превысил лимит. Скопируйте свои изменения');
      }
      document.flight={id:crypto.randomUUID(),update};
    }
    if (!document.flight) return;
    const flight=document.flight;
    await call('liveAppend',{document:document.row.id,batch:flight.id,payload:toBase64(flight.update)});
    document.flight=null;
    await backup(document);
  }

  async function tick() {
    if (!valid() || !room || busy) return;
    const session=room.id;
    const still=()=>valid() && room?.id===session;
    busy=true;
    const before=Date.now();
    lastVisiblePoll=before;
    try {
      const sample=() => call('livePoll',{client,docs:[...documents.values()].map((item)=>({id:item.row.id,version:item.version})),
        cursor:relativeCursor(Y,active,editor.getSelection())});
      const result=await sample();
      if (!still()) return;
      const changedTree=JSON.stringify(records)!==JSON.stringify(result.tree);
      records=result.tree;
      partners=result.members;
      const rightsChanged=writable!==result.writable;
      writable=result.writable;
      if (rightsChanged) showHeader();
      for (const item of documents.values()) item.row=records.find((entry)=>entry.id===item.row.id) || item.row;
      for (const packet of result.changes) {
        const document=documents.get(packet.document);
        if (document) applyServer(Y,document,packet);
      }
      editor.updateOptions({readOnly:!writable || Boolean(active?.row.deleted)});
      if (changedTree || rightsChanged) showTree();
      showCursors();
      const signature=JSON.stringify([writable,active?.row.id,active?.version,active?.row.path,
        partners.map(({member_id,client_id,cursor_data})=>[member_id,client_id,cursor_data?.path])]);
      rightSignature=paintIfChanged(rightSignature,signature,showRight);
      let saved=false;
      for (const document of documents.values()) {
        if (!still()) return;
        if (document.pending.length || document.flight) { await flush(document); saved=true; }
      }
      if (!still()) return;
      // Refresh document versions after append before allowing a reviewed commit.
      if (saved) {
        const confirmed=await sample();
        if (!still()) return;
        records=confirmed.tree;
        for (const item of documents.values()) item.row=records.find((entry)=>entry.id===item.row.id) || item.row;
        for (const packet of confirmed.changes) {
          const document=documents.get(packet.document);
          if (document) applyServer(Y,document,packet);
        }
        showTree();
      }
      connected=true;
      lastAck=Date.now();
      elapsed=lastAck-before;
      fault=!writable && [...documents.values()].some((item)=>item.flight||item.pending.length) ?
        'Запись отозвана. Локальные правки не отправлены.' : '';
    } catch (error) {
      if (!still()) return;
      connected=false;
      fault=hub.errorText(error);
      if ([401,403,404,410].includes(error.status)) {
        const message=fault;
        shut();
        replace(lobby,el('h2',null,'FHub Live'),muted(message),button('Проверить доступ',()=>void loadLobby()));
        root.replaceChildren(lobby);
      }
    } finally {busy=false;if(still()) {showTabs();updateStatus();}}
  }

  function showCursors() {
    if (!active) {markers.clear();return;}
    markers.set(partners.filter((person)=>person.client_id!==client && person.cursor_data?.document===active.row.id).flatMap((person)=>{
      const cursor=person.cursor_data;
      const a=remoteCursor(Y,active,cursor.anchor), b=remoteCursor(Y,active,cursor.focus);
      if (!a||!b) return [];
      const color=tone(person.member_id);
      const name=hub.memberName(person.member_id).replace(/[\r\n]/g,' ').slice(0,45);
      return [{range:monaco.Range.fromPositions(a,b),options:{className:'live-selection-'+color}},
        {range:monaco.Range.fromPositions(b),options:{after:{content:name,inlineClassName:'live-cursor-'+color,
          cursorStops:monaco.editor.InjectedTextCursorStops.None},showIfCollapsed:true}}];
    }));
  }

  function showRight() {
    const memberRows=partners.map((person)=>{
      const member=hub.data.members.find((item)=>item.id===person.member_id);
      let avatar;
      try {
        const url=new URL(member?.avatar_url);
        if (url.protocol==='https:' && url.hostname.endsWith('.supabase.co')) avatar=el('img',{src:url.href,class:'fh-live-avatar',alt:''});
      } catch { /* The status indicator also identifies a member without an avatar. */ }
      return row(avatar,badge('●','online'),el('strong',null,hub.memberName(person.member_id)),
      person.cursor_data?.path && button(leaf(person.cursor_data.path),handle(async()=>{
        await open(person.cursor_data.path);
        const point=active && remoteCursor(Y,active,person.cursor_data.focus);
        if (point) {editor.setPosition(point);editor.revealPositionInCenter(point);}
      }),false,{title:person.cursor_data.path}));
    });
    const task=selectedTask;
    const criteria=task?.attrs.criteria;
    hidden(assistantHost,!assistantOpen);
    if(assistantOpen&&assistant?.root.parentNode!==assistantHost)assistantHost.replaceChildren(assistant.root);
    replace(rightDetails,runtime?.wrap,pane(`Участники · ${partners.length}`,simpleList(memberRows,(item)=>item,'Нет подключений')),
      active && pane('Файл',el('strong',null,active.row.path),muted(`${languageFor(active.row.path)} · ревизия ${active.version}`),
        writable && !active.row.deleted && row(button('Переместить',()=>mutatePath(active.row,false)),button('Удалить',()=>mutatePath(active.row,true))),
        /\.(md|markdown)$/i.test(active.row.path) && button('Markdown',()=>hub.dialog(active.row.path,markdown(active.text.toString()),projectId))),
      pane('Действия',row(button('История',handle(historyDialog)),writable && button('Снимок',handle(async()=>{
        await tick(); await call('liveSnapshot'); await historyDialog();
      }))),row(button('ИИ-контекст',contextDialog),writable && active && button('Применить правку',patchDialog))),
      task ? pane('Задача',button(task.title,()=>hub.run(()=>hub.open(task.id,'task'))),badge(task.attrs.priority || '—'),
        muted(hub.memberName(task.attrs.assignee)),muted(task.body),criteria && muted(criteria)) :
        pane('Задачи проекта',simpleList(hub.entries('task',projectId).slice(0,8),(item)=>button(item.title,()=>hub.run(()=>hub.open(item.id,'task'))))),
      published && pane('Публикация',link(published.commit.slice(0,8),repo.url+'/commit/'+published.commit,true),
        button('Создать Pull Request',()=>publishPull(published)),task && button('Связать с задачей',handle(async()=>{
          await call('linkTask',{task:task.id,kind:'commit',target:published.commit});
          fault='Коммит связан с задачей';updateStatus();
        }))),!chat.hidden && chat);
  }

  function invite() {
    const members=hub.data.members.filter((person)=>person.active && person.id!==account);
    const targetMember=select(members.map((person)=>[person.id,person.name]),members[0]?.id);
    hub.form('Пригласить в сессию',el('form',{class:'fh-form'},label('Сотрудник',targetMember),
      muted('Приглашение появится в списке сессий. Сотруднику также нужен доступ GitHub к этому репозиторию.')),
    ()=>call('liveInvite',{member:targetMember.value}),'Пригласить',projectId);
  }

  async function historyDialog(session) {
    const events=await call('liveHistory',typeof session==='string'?{session}:{});
    hub.dialog('История сессии',simpleList(events,(item)=>stack(
      row(badge(item.action==='ai_patch'?'Применение правок ИИ':eventNames[item.action]||item.action),hub.memberName(item.member_id),muted(now(item.created_at))),
      item.details.path && muted(item.details.path),
      item.details.destination && muted(item.details.destination),
      item.details.commit && link(item.details.commit.slice(0,8),repo.url+'/commit/'+item.details.commit,true),
      item.action==='snapshot' && active && button('Просмотреть версию открытого файла',handle(async()=>{
        const snapshot=await call('liveSnapshotRead',{snapshot:item.details.id,document:active.row.id});
        hub.dialog(snapshot.path,el('pre',{class:'fh-live-code'},snapshot.text),projectId);
      })))),projectId);
  }

  function diffPane(original, draft) {
    return el('div',{class:'fh-live-diff'},
      pane('Исходная версия',el('pre',{class:'fh-live-code'},original)),
      pane('Совместный черновик',el('pre',{class:'fh-live-code'},draft)));
  }

  async function changesDialog() {
    await tick();
    const changed=records.filter((item)=>item.kind==='file'&&(item.original_path ? item.deleted || item.version || item.path!==item.original_path : !item.deleted));
    const selected=new Map();
    const diff=stack(muted('Откройте сравнение, чтобы проверить файл перед добавлением к коммиту.'));
    const title=field('',{placeholder:'Сообщение коммита',required:true,maxLength:160});
    const branch=field('fhub-live/'+room.id.slice(0,8)+'-'+Date.now().toString(36),{required:true,maxLength:250});
    const resultBox=stack();
    const commit=handle(async()=>{
      if (!title.reportValidity()||!branch.reportValidity()) return;
      if ([...documents.values()].some((item)=>item.pending.length||item.flight)) throw new Error('Сначала дождитесь сохранения правок');
      if (!selected.size) throw new Error('Сначала проверьте и отметьте файлы');
      try {
        const result=await call('livePublish',{output:branch.value.trim(),message:title.value.trim(),files:[...selected.values()]});
        if (result.canceled) return;
        published=result;
        resultBox.replaceChildren(link('Коммит '+result.commit.slice(0,8),repo.url+'/commit/'+result.commit,true),
          button('Создать Pull Request',()=>publishPull(result)),!result.recorded && muted('GitHub принял коммит, журнал пока недоступен.'));
        showRight();
      } catch(error) {
        resultBox.replaceChildren(muted(hub.errorText(error)),
          error.status===409 && link('Сравнить рабочую ветку с базовым SHA',repo.url+'/compare/'+room.base_sha+'...'+pathURL(room.branch),true));
      }
    });
    hub.dialog('Изменения рабочей сессии',stack(simpleList(changed,(item)=>row(
      badge(item.deleted?'D':!item.original_path?'A':item.path!==item.original_path?'R':'M'),item.path,
      button('Сравнить',handle(async()=>{
        const result=await call('liveDiff',{document:item.id});
        const key={id:result.id,version:result.version,path:result.path,deleted:result.deleted};
        const mark=field('',{type:'checkbox',checked:selected.has(item.id),onchange:(event)=>{
          if (event.target.checked) selected.set(item.id,key);
          else selected.delete(item.id);
        }});
        diff.replaceChildren(row(el('strong',null,result.path),el('label',null,mark,'Включить в коммит'),
          safeContextPath(result.path)&&button('Проверить с ИИ',()=>{
            hub.closeDialog();assistantOpen=true;rightHidden=false;hidden(right,false);grid.classList.remove('no-right');
            showRight();showHeader();assistant.openReview(result.path,result.original,result.draft);
          })),diffPane(result.original,result.draft));
      }))), 'Нет изменений'),diff,
      writable && repo.canPush && row(title,branch,button('Подтвердить публикацию',commit,true)),resultBox),projectId);
  }

  function publishPull(result) {
    const title=field(result.message,{required:true,maxLength:256});
    hub.form('Открыть Pull Request',el('form',{class:'fh-form'},label('Заголовок',title),muted(`${result.branch} → ${room.branch}`)),
      async()=>{const pull=await call('createPull',{title:title.value.trim(),base:room.branch,head:result.branch});
        if (pull.canceled) throw new Error('Создание Pull Request отменено');
        published={...result,pull:pull.number};},'Подтвердить',projectId);
  }

  function contextDialog() {
    const task=field('',{type:'checkbox',checked:Boolean(selectedTask)});
    const docs=field('',{type:'checkbox'});
    const selection=field('',{type:'checkbox'});
    const changes=field('',{type:'checkbox'});
    const commits=field('',{type:'checkbox'});
    const model=field('',{placeholder:'Модель'});
    const reason=field('',{placeholder:'Уровень рассуждений'});
    const issue=area('',{placeholder:'Описание ошибки',maxLength:6000});
    const options=[...documents.values()].filter((item)=>!secret(item.row.path)).map((item)=>[item,field('',{type:'checkbox',checked:item===active})]);
    const previewText=area('',{readOnly:true,rows:18,'aria-label':'Промт для Codex'});
    const capturedSelection=active && editor.getSelection();
    const selectedDocument=active;
    const generate=handle(async()=>{
      const parts=[`Проект: ${project.title}\nРепозиторий: ${repo.name}\nВетка: ${room.branch}\nБаза: ${room.base_sha}`,
        `Модель: ${model.value}\nУровень рассуждений: ${reason.value}`,issue.value];
      if (task.checked && selectedTask) parts.push(`Задача: ${selectedTask.title}\n${selectedTask.body}\n${selectedTask.attrs.criteria||''}`);
      if (docs.checked) parts.push(...hub.entries('document',projectId).filter((item)=>!secret(item.title)).slice(0,8)
        .map((item)=>`Документ: ${item.title}\n${item.body.slice(0,2000)}`));
      if (commits.checked) {
        const commits=await call('history',{ref:room.base_sha});
        parts.push(...commits.slice(0,5).map((commit)=>`${commit.sha.slice(0,8)} ${commit.message.split('\n')[0]}`));
      }
      if (selection.checked && selectedDocument && !secret(selectedDocument.row.path)) {
        parts.push(`Выделение: ${selectedDocument.row.path}\n${selectedDocument.model.getValueInRange(capturedSelection).slice(0,5000)}`);
      }
      for (const [item,check] of options) if(check.checked) parts.push(`Файл: ${item.row.path}\n${item.text.toString().slice(0,5000)}`);
      if (changes.checked) for (const item of records.filter((entry)=>entry.kind==='file'&&!secret(entry.path)&&
          (entry.deleted||entry.version||entry.path!==entry.original_path)).slice(0,8)) {
        const diff=await call('liveDiff',{document:item.id});
        parts.push(`Изменение: ${item.path}\nДо:\n${diff.original.slice(0,1200)}\nПосле:\n${diff.draft.slice(0,1200)}`);
      }
      previewText.value=redactContext(parts.filter(Boolean).join('\n\n')).slice(0,20000);
    });
    hub.dialog('ИИ-контекст для Codex',stack(row(model,reason),issue,
      row(...[[task,'Задача'],[docs,'Документация'],[commits,'Коммиты'],[selection,'Выделение'],[changes,'Изменения']]
        .map(([control,title])=>el('label',null,control,title))),
      options.map(([item,check])=>el('label',null,check,item.row.path)),
      row(button('Сформировать',generate,true),button('Копировать',()=>previewText.value && hub.copy(previewText.value))),previewText),projectId);
  }

  function patchDialog() {
    const doc=active;
    const range=editor.getSelection();
    if (!doc || !range || range.isEmpty()) {fault='Выделите фрагмент для замены';updateStatus();return;}
    const source=doc.model.getValueInRange(range);
    const base=doc.model.getVersionId();
    const version=doc.version;
    const replacement=area('',{maxLength:24000,rows:10});
    const review=stack();
    hub.dialog('Применить предложенную правку',stack(muted('Вставьте новый текст для выделенного фрагмента.'),
      replacement,button('Предпросмотр',()=>{
        const after=replacement.value;
        review.replaceChildren(diffPane(source,after),button('Принять эту замену',handle(async()=>{
          await tick();
          if (!valid()||!writable||active!==doc||doc.version!==version||doc.model.getVersionId()!==base||doc.model.getValueInRange(range)!==source) {
            throw new Error('Файл изменился. Выберите актуальный фрагмент');
          }
          doc.undo.stopCapturing();
          editor.executeEdits('fhub-reviewed-patch',[{range,text:after}]);
          doc.undo.stopCapturing();
          await tick();
          await call('livePatch',{document:doc.row.id});
          hub.closeDialog();
        }),true));
      }),review),projectId);
  }

  async function leave(end) {
    if (!room || !valid()) return;
    await tick();
    if (!room || !valid()) return;
    if ([...documents.values()].some((item)=>item.pending.length||item.flight)) {
      fault='В сессии есть неподтверждённые правки. Дождитесь сохранения или скопируйте их.';updateStatus();return;
    }
    await call(end?'liveEnd':'liveLeave',{client});
    shut();
    root.replaceChildren(lobby);
    await loadLobby();
  }
  function shut() {
    runtime?.dispose();runtime=null;
    assistant?.dispose();assistant=null;assistantOpen=false;assistantHost.replaceChildren();hidden(assistantHost,true);
    room=null;
    reportActivity();
    epoch++;
    clearInterval(timer);
    editor?.dispose();
    editor=null;
    for (const doc of documents.values()) doc.dispose();
    documents.clear();
    records=[];
    partners=[];
    active=null;
    published=null;
    chat.remove();chat.hidden=true;
    root.classList.remove('fullscreen');
  }
  queueMicrotask(()=>{if(valid())void loadLobby();});
  return {project:projectId,root,active:()=>Boolean(room),openTarget(target){
    if(target.file && target.file.repository_id!==repo?.id) {
      fault='Связанный файл находится в другом репозитории. Завершите текущую сессию перед его открытием.';
      updateStatus();
      return;
    }
    selectedTask=target.task;
    showRight();
    if(target.file)void handle(open)(target.file.target);
  },resume(){ if(room) requestAnimationFrame(()=>{editor?.layout();runtime?.apply();}); },
    dispose(){alive=false;shut();root.replaceChildren();}};
}
