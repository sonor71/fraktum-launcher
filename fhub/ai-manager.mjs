import {badge,button,el,field,label,muted,pane,row,select,simpleList,stack} from './ui.mjs';

const screens=new WeakMap();
const modes={observer:'Наблюдатель',planner:'Планировщик',manager:'Менеджер'};
const format=(value)=>new Date(value).toLocaleString('ru-RU');
const isDone=(task)=>task.attrs.status==='done';
const due=(task)=>task.attrs.due&&Date.parse(task.attrs.due+'T23:59:59')<Date.now()&&!isDone(task);

export function resetAIManager(hub){screens.delete(hub);}
export function aiManager(hub) {
  let screen=screens.get(hub);
  if(!screen||screen.account!==hub.member.id||screen.role!==hub.member.role){
    screen=create(hub);screens.set(hub,screen);
  }
  screen.summary();
  return screen.root;
}

function create(hub) {
  const overview=stack(), controls=stack();
  const root=stack(el('h2',null,'AI Manager'),overview,controls);
  const account=hub.member.id, role=hub.member.role;
  const code=field('',{maxLength:40,autocomplete:'off',spellcheck:false});
  let state;
  const command=(action,args={})=>hub.command('aiControl',{action,args});
  const refresh=async()=>{
    controls.setAttribute('aria-busy','true');
    try{state=await command('list');draw();}
    catch(error){controls.replaceChildren(pane('Подключения',muted(hub.errorText(error)),button('Повторить',()=>void refresh())));}
    finally{controls.setAttribute('aria-busy','false');}
  };
  function summary(){
    const projects=hub.projects().filter((project)=>project.attrs.status!=='archived');
    const ids=new Set(projects.map((project)=>project.id));
    const tasks=hub.entries('task').filter((task)=>!task.attrs.archived&&ids.has(task.project_id));
    const byId=new Map(tasks.map((task)=>[task.id,task]));
    const delayed=tasks.filter(due), blocked=tasks.filter((task)=>!isDone(task)&&(task.attrs.blocked_reason||
      task.attrs.dependencies?.some((id)=>byId.has(id)&&!isDone(byId.get(id)))));
    const totals=['planned','working','review','done'].map((status)=>tasks.filter((task)=>task.attrs.status===status).length);
    overview.replaceChildren(pane('Сводка студии',row(badge(`Проекты · ${projects.length}`),badge(`В плане · ${totals[0]}`),
      badge(`В работе · ${totals[1]}`),badge(`На проверке · ${totals[2]}`),badge(`Готово · ${totals[3]}`),
      badge(`Просрочено · ${delayed.length}`),badge(`Блокировано · ${blocked.length}`))),
      pane('Проекты и сроки',simpleList(projects,(project)=>{
        const local=tasks.filter((task)=>task.project_id===project.id), completed=local.filter(isDone).length;
        const upcoming=local.filter((task)=>task.attrs.due&&!isDone(task)).sort((a,b)=>a.attrs.due.localeCompare(b.attrs.due)).slice(0,4);
        return stack(row(button(project.title,()=>hub.run(()=>hub.open(project.id,'project'))),
          badge(`${completed} / ${local.length} задач завершено`)),
          ...upcoming.map((task)=>row(button(task.title,()=>hub.run(()=>hub.open(task.id,'task'))),muted(task.attrs.due))));
      })),
      pane('Загрузка участников',simpleList(hub.data.members.filter((member)=>member.active).map((member)=>({
        member,open:tasks.filter((task)=>!isDone(task)&&task.attrs.assignee===member.id).length,
      })).filter(({open})=>open).sort((a,b)=>b.open-a.open),(item)=>row(item.member.name,badge(item.open)),
      'Нет назначенных открытых задач')),
      pane('Просроченные и блокирующие задачи',simpleList([...new Map([...delayed,...blocked].map((task)=>[task.id,task])).values()].slice(0,20),
        (task)=>row(button(task.title,()=>hub.run(()=>hub.open(task.id,'task'))),muted(task.attrs.due||task.attrs.blocked_reason)))));
  }
  function configure(record, pairing) {
    const known=hub.projects();
    const mode=select(Object.entries(modes),record?.mode||'observer');
    const approval=field('',{type:'checkbox',checked:record?.confirm_writes??true});
    const scope=known.map((project)=>({project,input:field('',{type:'checkbox',checked:Boolean(record?.projects.includes(project.id))})}));
    const form=el('form',{class:'fh-form'},
      pairing&&muted(`OAuth-клиент ${pairing.client}`),label('Режим',mode),label('Подтверждать каждую запись в лаунчере',approval),
      pane('Разрешённые проекты',...scope.map(({project,input})=>label(project.title,input))));
    const action=record?'configure':'connect';
    hub.form(record?'Полномочия подключения':'Разрешить OAuth-подключение',form,async()=>{
      const ids=scope.filter(({input})=>input.checked).map(({project})=>project.id);
      if(!ids.length)throw new Error('Выберите хотя бы один проект');
      await command(action,{connection:record?.id,code:pairing?.code,projects:ids,mode:mode.value,confirm:approval.checked});
      code.value='';
      await refresh();
    },'Подтвердить');
  }
  function draw(){
    const connected=state.connections.filter((connection)=>!connection.revoked_at);
    controls.replaceChildren(pane('Подключения MCP',row(label('Код со страницы OAuth',code),
      button('Проверить код',()=>hub.run(async()=>{
        const value=code.value.trim().toUpperCase();
        if(!/^[A-F0-9]{32}$/.test(value))throw new Error('Ожидается код из 32 символов');
        const result=await command('preview',{code:value});
        configure(null,{...result,code:value});
      }),true),button('Обновить',()=>void refresh())),
      simpleList(connected,(item)=>stack(row(badge(modes[item.mode]),badge(item.authorized_at?'OAuth подтверждён':'Ожидает OAuth'),muted(format(item.created_at)),
        muted(item.projects.map((id)=>hub.project(id)?.title||'Недоступный проект').join(', '))),
        row(button('Полномочия',()=>configure(item)),button('Отозвать',()=>hub.confirm('Отозвать подключение',
          'Новые обращения и обновление OAuth-токена станут недоступны.',async()=>{await command('revoke',{connection:item.id});await refresh();})))),
      'Активных подключений нет')),
      pane('Предложения на подтверждение',simpleList(state.requests,(item)=>stack(
        row(item.operation,muted(format(item.created_at))),
        el('pre',{class:'fh-int-preview'},JSON.stringify(item.payload,null,2)),
        row(...['approve','reject'].map((action)=>button(action==='approve'?'Разрешить':'Отклонить',()=>hub.run(async()=>{
          await command(action,{connection:item.connection_id,request:item.request_id});await refresh();
        }),action==='approve')))), 'Ожидающих предложений нет')),
      pane('История операций',simpleList(state.history,(item)=>row(item.operation,badge(item.outcome),
        item.project_id&&muted(hub.project(item.project_id)?.title),muted(format(item.created_at))))));
  }
  if(role==='owner') {
    controls.append(muted('Загружаем настройки MCP…'));
    void refresh();
  } else controls.append(muted('Управление OAuth-подключениями доступно владельцу FHub.'));
  return {root,summary,account,role};
}
