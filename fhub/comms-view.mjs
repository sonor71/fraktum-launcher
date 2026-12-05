import { recoverMessages } from './comms-history.mjs';
import { el, button, row, badge, muted, stack, pane, label, select, field, area, link, simpleList } from './ui.mjs';
import { CallController, comms } from './comms-call.mjs';

const clients=new WeakMap();
const names={dm:'Личные сообщения',group:'Группы',channel:'Каналы проектов',voice:'Голосовые каналы',live:'Рабочие сессии'};
const emoji=['👍','❤️','🎉','👀','✅'];
const stamp=(time)=>new Date(time).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
const size=(bytes)=>bytes>=1048576?`${(bytes/1048576).toFixed(1)} МиБ`:`${Math.ceil(bytes/1024)} КиБ`;
const short=(text)=>text?.slice(0,100)||'Вложение';

function textContent(text) {
  return String(text).split(/(https:\/\/[^\s<>]+)/g).map((part)=>part.startsWith('https://')?link(part,part):part);
}

export function startComms(hub) {
  const prior=clients.get(hub);
  if (prior?.account===hub.member?.id) return prior;
  prior?.dispose();
  const client=new Communication(hub);
  clients.set(hub,client);
  return client;
}
export function disposeComms(hub) { clients.get(hub)?.dispose();clients.delete(hub); }
export function commsView(hub) { return startComms(hub).view(); }
export function notifyComms(hub,event) { clients.get(hub)?.notify(event); }
export async function openCommsMessage(hub,item) {
  const client=startComms(hub);
  const permissions=await comms(hub,'list');
  const room=permissions.rooms.find((entry)=>entry.id===item.room);
  if(!room)throw new Error('Переписка недоступна');
  hub.closeDialog();
  hub.go('comms',room.project_id||hub.projectId);
  await client.choose(room);
  const page=await comms(hub,'history',{room:room.id,before:item.seq+1});
  if(client.room?.id!==room.id)return;
  if(!page.some((entry)=>entry.id===item.id&&!entry.removed))throw new Error('Сообщение удалено или доступ изменился');
  for(const entry of page)client.items.set(entry.id,entry);
  client.renderLog();
  document.getElementById('message-'+item.id)?.scrollIntoView({block:'center'});
}
export function shareTask(hub,entry) { return startComms(hub).share(entry); }
export async function connectLiveComms(hub,project,live,container,voice=false) {
  const client=startComms(hub);
  const room=await comms(hub,'create',{kind:'live',project,live});
  await client.sync();
  const selected=client.rooms.find((entry)=>entry.id===room.id)||room;
  if (voice) {
    await client.calls.start(selected,client.incoming.find((entry)=>entry.room_id===selected.id));
    client.calls.minimize();
  } else {
    await client.choose(selected);
    container.replaceChildren(client.view(true));
  }
}

class Communication {
  constructor(hub) {
    this.hub=hub;
    this.account=hub.member.id;
    this.rooms=[];
    this.items=new Map();
    this.pending=new Map();
    this.uploads=[];
    this.members=[];
    this.files=[];
    this.pinned=[];
    this.incoming=[];
    this.generation=0;
    this.logSignature='';
    this.calls=new CallController(hub);
    this.calls.onChange=()=>this.sync();
    this.root=el('div',{class:'fh-comms'});
    this.left=el('aside',{class:'fh-comms-left'});
    this.middle=el('section',{class:'fh-comms-middle'});
    this.right=el('aside',{class:'fh-comms-right'});
    this.header=el('header',{class:'fh-comms-head fh-row'});
    this.log=el('div',{class:'fh-comms-log',role:'log','aria-label':'Сообщения'});
    this.log.addEventListener('scroll',()=>{if(this.log.scrollTop<35 && this.hasOlder&&!this.fetching)void this.run(()=>this.read(true));});
    this.composer=el('form',{class:'fh-comms-compose'});
    this.input=area('',{'aria-label':'Текст сообщения',maxLength:4000,rows:2,placeholder:'Написать сообщение'});
    this.notice=el('p',{class:'fh-comms-status',role:'status'});
    this.context=el('div',{class:'fh-row'});
    this.input.addEventListener('input',()=>{
      if (!this.room || Date.now()-(this.typingAt||0)<2500) return;
      this.typingAt=Date.now();
      void comms(this.hub,'typing',{room:this.room.id}).catch(()=>{});
    });
    this.input.addEventListener('keydown',(event)=>{
      if (event.key==='Enter'&&!event.shiftKey&&!event.isComposing) {event.preventDefault();this.composer.requestSubmit();}
    });
    this.composer.addEventListener('submit',(event)=>{event.preventDefault();void this.run(()=>this.send());});
    this.composer.append(this.context,this.input,row(button('Вложение',()=>this.run(()=>this.upload())),
      el('button',{class:'fh-button primary',type:'submit'},'Отправить')),this.notice);
    this.middle.append(this.header,this.log,this.composer);
    this.root.append(this.left,this.middle,this.right);
    this.timer=setInterval(()=>void this.sync(),9000);
    this.sync();
  }
  good() {return !this.destroyed && this.hub.member?.id===this.account;}
  run(fn) {
    return Promise.resolve().then(fn).catch((error)=>{
      if (!this.good()) return;
      this.notice.textContent=this.hub.errorText(error);
      if (this.hub.dialogOpen || !this.root.isConnected) this.hub.run(()=>{throw error;});
    });
  }
  roomName(room) {return room.kind==='dm'?this.hub.memberName(room.peer):room.title;}

  notify(event) {
    if (!this.good()) return;
    if (event.type==='commsProgress' && this.transfer===event.transfer) {
      this.notice.textContent=`Загрузка ${Math.round(event.count/event.size*100)} %`;
      return;
    }
    if(event.type!=='comms')return;
    if(event.reason==='signal'){this.calls.tick();return;}
    clearTimeout(this.scheduled);
    this.scheduled=setTimeout(()=>void this.sync(),120);
  }

  async sync() {
    if (!this.good()) return;
    if(this.syncing){this.syncQueued=true;return;}
    this.syncing=true;
    try {
      const result=await comms(this.hub,'list');
      if(!this.good())return;
      this.rooms=result.rooms;
      this.incoming=result.incoming;
      this.status=result.status;
      this.calls.offerIncoming(result.incoming,result.rooms,result.status);
      if(this.room){
        const selected=this.rooms.find((room)=>room.id===this.room.id);
        if(!selected){this.generation++;this.room=null;this.items.clear();this.showEmpty('Доступ к переписке изменился');}
        else {
          this.room=selected;
          if(this.root.isConnected || this.inline) await this.read(false);
        }
      }
      this.showList();
    } catch(error) {
      if(this.good()&&this.root.isConnected)this.notice.textContent=this.hub.errorText(error);
    } finally {
      this.syncing=false;
      if(this.syncQueued){this.syncQueued=false;void this.sync();}
    }
  }

  view(compact=false) {
    this.inline=compact;
    this.root.classList.toggle('compact',compact);
    if (!this.room) this.showEmpty('Выберите переписку или создайте чат.');
    this.showList();
    return this.root;
  }

  showEmpty(message) {
    this.header.replaceChildren(el('strong',null,'Общение'));
    this.logSignature='';
    this.log.replaceChildren(muted(message));
    this.composer.hidden=true;
    this.right.replaceChildren();
  }

  showList() {
    const categories=Object.entries(names).map(([kind,title])=>{
      const choices=this.rooms.filter((item)=>item.kind===kind);
      if(!choices.length)return null;
      return stack(el('h3',null,title),...choices.map((item)=>button(row(item.kind==='group' && item.icon,this.roomName(item),
        item.unread>0&&badge(item.unread,'online')),()=>this.run(()=>this.choose(item)),false,
      {class:'fh-comms-room'+(this.room?.id===item.id?' active':'')})));
    }).filter(Boolean);
    const list=el('div',{class:'fh-comms-room-list'},categories);
    const scroll=this.left.querySelector('.fh-comms-room-list')?.scrollTop||0;
    this.left.replaceChildren(row(el('h2',null,'Общение'),button('Новый чат',()=>this.newRoom(),true)),
      row(button('Поиск',()=>this.search()),button('Сотрудники',()=>this.staff()),button('Настройки',()=>this.settings())),
      list);
    list.scrollTop=scroll;
  }

  async choose(room) {
    if(!this.good())return;
    const generation=++this.generation;
    this.room=room;
    this.items=new Map();
    this.hasOlder=false;
    this.historyGap=false;
    this.reply=null;this.reference=null;this.uploads=[];this.input.value='';
    this.logSignature='';
    this.log.replaceChildren(muted('Загружаем историю…'));
    this.composer.hidden=room.kind==='voice';
    this.showHeader();
    this.showContext();
    this.showList();
    await this.read(false,true,generation);
  }

  showHeader() {
    const room=this.room;
    if(!room)return;
    const ringing=this.incoming.find((item)=>item.room_id===room.id);
    this.header.replaceChildren(el('strong',null,this.roomName(room)),button(room.kind==='voice'?'Подключиться':'Голосовой звонок',
      ()=>this.calls.run(()=>this.calls.start({...room,title:this.roomName(room)},ringing)),true),
    ...(room.kind==='voice'?[]:[button('Видеозвонок',()=>this.calls.run(async()=>{
      await this.calls.start({...room,title:this.roomName(room)},ringing);
      // The visible camera control is a separate deliberate user action.
    }))]),
    button(this.right.hidden?'Показать сведения':'Скрыть сведения',()=>{
      this.right.hidden=!this.right.hidden;
      this.root.classList.toggle('no-right',this.right.hidden);
      this.showHeader();
    }));
  }

  async read(older=false,initial=false,generation=this.generation) {
    if(!this.room || (this.fetching===generation && !initial))return;
    const room=this.room;
    this.fetching=generation;
    const before=older?Math.min(...[...this.items.values()].map((item)=>item.seq)):undefined;
    const oldHeight=this.log.scrollHeight;
    const oldTop=this.log.scrollTop;
    const follow=initial || (oldHeight-oldTop-this.log.clientHeight<80);
    try {
      const [page,members]=await Promise.all([
        comms(this.hub,'history',{room:room.id,before:Number.isFinite(before)?before:undefined}),
        older?Promise.resolve(this.members):comms(this.hub,'members',{room:room.id}),
      ]);
      if(!this.good() || generation!==this.generation)return;
      const newest = Math.max(0,...[...this.items.values()].map((item)=>item.seq));
      const {messages,gap}=older||initial?{messages:page,gap:false}:await recoverMessages({
        latest:page,newest,loadBefore:(edge)=>comms(this.hub,'history',{room:room.id,before:edge}),
      });
      if(!this.good()||generation!==this.generation)return;
      this.members=members;
      if(gap){
        this.items.clear();
        this.historyGap=true;
        this.hasOlder=true;
        this.notice.textContent='После переподключения получены последние сообщения. Более ранние доступны через историю.';
      }
      if(older||initial||!this.items.size)this.hasOlder=page.length===45;
      for(const item of messages){this.items.set(item.id,item);this.pending.delete(item.id);}
      if(this.items.size>600){
        const sorted=[...this.items.values()].sort((a,b)=>a.seq-b.seq);
        this.items=new Map((older?sorted.slice(0,600):sorted.slice(-600)).map((item)=>[item.id,item]));
        if(!older)this.hasOlder=true;
      }
      const changed=this.renderLog();
      if(changed&&older)this.log.scrollTop=oldTop+this.log.scrollHeight-oldHeight;
      else if(changed)this.log.scrollTop=follow?this.log.scrollHeight:oldTop;
      this.showRight();
      const last=page.at(-1)?.seq;
      if(last && !this.historyGap && follow && this.root.isConnected && !this.root.closest('[hidden]') && document.hasFocus() && this.seenRoom!==room.id+':'+last){
        this.seenRoom=room.id+':'+last;
        void comms(this.hub,'mark',{room:room.id,seen:last}).catch(()=>{this.seenRoom=null;});
      }
    } catch(error){
      if(generation!==this.generation)return;
      if(error.status===403){this.room=null;this.items.clear();this.showEmpty('Доступ к переписке изменился');}
      throw error;
    } finally {if(this.fetching===generation)this.fetching=null;}
  }

  renderLog() {
    const room=this.room;
    if(!room)return;
    const messages=[...this.items.values()].sort((a,b)=>a.seq-b.seq);
    const unsent=[...this.pending.values()].filter((item)=>item.room===room.id);
    const signature=JSON.stringify([room.id,this.hasOlder,messages,unsent,
      this.members.map((member)=>[member.id,member.last_read])]);
    if(signature===this.logSignature)return false;
    this.logSignature=signature;
    this.log.replaceChildren(...[
      this.hasOlder&&button('Загрузить предыдущие',()=>this.run(()=>this.read(true))),
      !messages.length&&!unsent.length&&muted(room.kind==='voice'?'Подключитесь к голосовому каналу.':'Сообщений пока нет.'),
      ...messages.map((item)=>this.messageNode(item)),
      ...unsent.map((item)=>el('article',{class:'fh-comms-message pending'},el('strong',null,'Вы'),el('p',null,item.text),muted(item.failed?'Не отправлено':'Отправка…'),
        ...[item.failed&&button('Повторить',()=>this.run(()=>this.submit(item))),item.failed&&button('Отменить',()=>{
          this.pending.delete(item.message);this.renderLog();
        })].filter(Boolean))),
    ].filter(Boolean));
    return true;
  }

  messageNode(item) {
    const author=this.hub.memberName(item.author);
    const own=item.author===this.account;
    const seen=own&&this.members.filter((member)=>member.id!==this.account && Number(member.last_read)>=item.seq).length;
    const replies=item.reply&&this.items.get(item.reply);
    const reactions=emoji.map((value)=>[value,item.reactions.filter((r)=>r.emoji===value).length]);
    const node=el('article',{class:'fh-comms-message',id:'message-'+item.id},
      el('span',{class:'fh-comms-avatar','aria-hidden':'true'},author.slice(0,2).toUpperCase()),
      el('div',{class:'fh-comms-message-body'},row(el('strong',null,author),el('time',{dateTime:item.created_at},stamp(item.created_at)),
      item.pinned&&badge('Закреплено'),item.edited_at&&!item.removed&&muted('Изменено'),own&&!item.removed&&muted(seen?`Прочитано · ${seen}`:'Доставлено серверу')),
      item.removed?muted('Сообщение удалено'):stack(
        item.reply&&button(replies&&!replies.removed?short(replies.text):'Ответ на сообщение',()=>{
          document.getElementById('message-'+item.reply)?.scrollIntoView({block:'center'});
        },false,{class:'fh-comms-reply'}),
        item.text&&el('p',{class:'fh-comms-text'},textContent(item.text)),
        item.reference&&button('Открыть материал FHub',()=>this.run(()=>this.openReference(item.reference))),
        item.files.map((file)=>this.fileNode(file)),
        row(...reactions.filter(([,count])=>count).map(([value,count])=>button(`${value} ${count}`,()=>this.run(()=>this.modify('react',item,{emoji:value}))))),
        el('details',{class:'fh-comms-more'},el('summary',null,'Действия'),row(
          button('Ответить',()=>{this.reply=item;this.showContext();this.input.focus();}),
          button('Копировать',()=>this.hub.copy(item.text)),
          item.text&&button('Переслать',()=>this.forward(item)),
          button(item.pinned?'Открепить':'Закрепить',()=>this.run(()=>this.modify('pin',item))),
          own&&button('Редактировать',()=>this.edit(item)),
          own&&button('Удалить',()=>this.hub.confirm('Удалить сообщение','Участники увидят отметку об удалении.',()=>this.modify('delete',item))),
          ...emoji.map((value)=>button(value,()=>this.run(()=>this.modify('react',item,{emoji:value})),false,{'aria-label':'Реакция '+value})))))));
    return node;
  }

  async openReference(id) {
    const record=await this.hub.command('entry',id);
    if(!record || !['task','document'].includes(record.kind))throw new Error('Материал недоступен');
    return this.hub.open(record.id,record.kind);
  }

  fileNode(file) {
    const room=this.room?.id;
    return row(el('span',null,file.name),muted(size(file.bytes)),
      button('Скачать',()=>this.run(()=>comms(this.hub,'saveFile',{room,file:file.id}))),
      /\.(?:png|jpe?g|gif|webp|txt|md|json|js|ts|css|csv|sql|py|log)$/i.test(file.name)&&
      button('Посмотреть',()=>this.run(async()=>{
        const result=await comms(this.hub,'previewFile',{room,file:file.id});
        if(!result)throw new Error('Предпросмотр недоступен. Скачайте вложение.');
        this.hub.dialog(file.name,result.image?el('img',{class:'fh-comms-file-preview',src:result.image,alt:file.name}):
          el('pre',{class:'fh-comms-file-preview'},result.text));
      })));
  }

  showContext() {
    this.context.replaceChildren(...[
      this.reply&&row(badge('Ответ'),muted(short(this.reply.text)),button('Убрать',()=>{this.reply=null;this.showContext();})),
      this.reference&&row(badge('Материал FHub'),muted(this.reference.title),button('Убрать',()=>{this.reference=null;this.showContext();})),
      ...this.uploads.map((file)=>row(badge(file.name),button('Убрать',()=>{
        this.uploads=this.uploads.filter((item)=>item.id!==file.id);this.showContext();
      }))),
      this.transfer&&button('Отменить передачу',()=>this.run(()=>comms(this.hub,'uploadCancel',{transfer:this.transfer}))),
    ].filter(Boolean));
  }

  async upload() {
    if(!this.room || this.transfer || this.uploads.length>=5)return;
    const room=this.room.id;
    this.transfer=crypto.randomUUID();
    this.notice.textContent='Выбор файла…';
    this.showContext();
    try {
      const file=await comms(this.hub,'pickFile',{room,transfer:this.transfer});
      if(file&&this.room?.id===room)this.uploads.push(file);
      this.notice.textContent='';
    } finally {this.transfer=null;this.showContext();}
  }

  async send() {
    if(!this.room || this.room.kind==='voice')return;
    const text=this.input.value.trim();
    if(!text&&!this.uploads.length&&!this.reference)return;
    const packet={room:this.room.id,message:crypto.randomUUID(),text,reply:this.reply?.id,reference:this.reference?.id,files:this.uploads.map((file)=>file.id)};
    this.input.value='';this.uploads=[];this.reply=null;this.reference=null;this.showContext();
    await this.submit(packet);
  }
  async submit(packet) {
    packet.failed=false;
    this.pending.set(packet.message,packet);
    this.renderLog();this.log.scrollTop=this.log.scrollHeight;
    try {
      const {failed:_failed,...args}=packet;
      await comms(this.hub,'send',args);
      this.notice.textContent='';
      if(this.room?.id===packet.room)await this.read(false);
    } catch(error){packet.failed=true;this.renderLog();throw error;}
  }
  async modify(op,item,args={}) {
    await comms(this.hub,op,{room:this.room.id,message:item.id,...args});
    await this.read(false);
  }
  edit(item) {
    const value=area(item.text,{maxLength:4000,required:true});
    this.hub.form('Редактировать сообщение',el('form',{class:'fh-form'},label('Текст',value)),()=>this.modify('edit',item,{text:value.value}),'Сохранить');
  }
  forward(item) {
    const source=this.room.id;
    const target=select(this.rooms.filter((room)=>room.kind!=='voice').map((room)=>[room.id,this.roomName(room)]),source);
    this.hub.form('Переслать текст сообщения',el('form',{class:'fh-form'},label('Переписка',target)),async()=>{
      await comms(this.hub,'send',{room:target.value,message:crypto.randomUUID(),forward:item.id});
      await this.sync();
    },'Переслать');
  }
  async share(entry) {
    await this.sync();
    if(!this.rooms.some((room)=>room.kind!=='voice'))throw new Error('Сначала создайте переписку');
    const target=select(this.rooms.filter((room)=>room.kind!=='voice').map((room)=>[room.id,this.roomName(room)]),this.room?.id||this.rooms.find((room)=>room.kind!=='voice').id);
    this.hub.form('Отправить материал FHub',el('form',{class:'fh-form'},label('Переписка',target)),async()=>{
      await comms(this.hub,'send',{room:target.value,message:crypto.randomUUID(),reference:entry.id});
      await this.sync();
    },'Отправить');
  }

  showRight() {
    const room=this.room;
    if(!room)return;
    const people=this.members;
    const writing=people.filter((item)=>item.typing&&item.id!==this.account).map((item)=>item.name);
    if(writing.length&&!this.transfer)this.notice.textContent=writing.join(', ')+' печатает…';
    else if(this.notice.textContent.endsWith('печатает…'))this.notice.textContent='';
    this.right.replaceChildren(pane('Участники',simpleList(people,(member)=>row(member.name,
      button('@',()=>{this.input.value+=`@${member.name} `;this.input.focus();},false,{'aria-label':'Упомянуть '+member.name}),
      badge(member.in_call?'На звонке':member.status==='dnd'?'Не беспокоить':member.status==='away'?'Отошёл':
        Date.now()-Date.parse(member.last_seen)<120000?'Онлайн':'Не в сети')))),
    pane('Материалы',row(button('Закреплённые',()=>this.run(async()=>{
      const list=await comms(this.hub,'history',{room:room.id,pinned:true});
      this.hub.dialog('Закреплённые сообщения',simpleList(list,(item)=>el('p',null,short(item.text))));
    })),button('Общие файлы',()=>this.run(async()=>{
      const list=await comms(this.hub,'files',{room:room.id});
      this.hub.dialog('Общие файлы',simpleList(list,(item)=>this.fileNode(item)));
    }))),room.project_id&&muted(this.hub.project(room.project_id)?.title||'Канал проекта')),
    pane('Настройки',room.description&&muted(room.description),row(button('Настроить',()=>this.roomSettings()),
      room.kind==='group'&&room.owner_id!==this.account&&button('Покинуть группу',()=>this.hub.confirm('Покинуть группу',
        'Доступ к переписке будет закрыт.',async()=>{await comms(this.hub,'leave',{room:room.id});await this.sync();})))));
  }

  staff() {
    const search=field('',{type:'search',placeholder:'Имя сотрудника'});
    const listing=stack();
    const update=()=>listing.replaceChildren(simpleList(this.hub.data.members.filter((item)=>item.active&&item.id!==this.account&&
      item.name.toLowerCase().includes(search.value.toLowerCase())),(item)=>button(item.name,()=>this.run(async()=>{
      const room=await comms(this.hub,'create',{kind:'dm',member:item.id});
      this.hub.closeDialog();await this.sync();
      await this.choose(this.rooms.find((entry)=>entry.id===room.id)||{...room,peer:item.id});
    }))));
    search.addEventListener('input',update);update();
    this.hub.dialog('Сотрудники',stack(search,listing));
  }
  search() {
    const query=field('',{type:'search',required:true,placeholder:'Слово или фраза'});
    const results=stack();
    const scope=field('',{type:'checkbox',checked:Boolean(this.room)});
    const submit=()=>this.run(async()=>{
      const response=await comms(this.hub,'search',{query:query.value,room:scope.checked?this.room?.id:undefined});
      results.replaceChildren(simpleList(response,(item)=>button(row(short(item.text),muted(stamp(item.created_at))),()=>this.run(async()=>{
        const room=this.rooms.find((entry)=>entry.id===item.room_id);
        if(!room)throw new Error('Переписка недоступна');
        this.hub.closeDialog();await this.choose(room);
        const element=document.getElementById('message-'+item.id);
        if(element)element.scrollIntoView({block:'center'});
        else {
          const page=await comms(this.hub,'history',{room:room.id,before:item.seq+1});
          if(this.room?.id!==room.id)return;
          for(const message of page)this.items.set(message.id,message);
          this.renderLog();document.getElementById('message-'+item.id)?.scrollIntoView({block:'center'});
        }
      })), 'Совпадений нет'));
    });
    query.addEventListener('keydown',(event)=>{if(event.key==='Enter')submit();});
    this.hub.dialog('Поиск по перепискам',stack(row(query,button('Найти',submit,true)),
      el('label',null,scope,'Только текущая переписка'),results));
  }
  newRoom() {
    const manager=this.hub.manager?.();
    const kind=select([['group','Группа'],...(manager?[['channel','Текстовый канал'],['voice','Голосовой канал']]:[])],'group');
    const title=field('',{required:true,maxLength:100});
    const description=area('',{maxLength:500});
    const icon=select(['◆','💬','🛠','🎨','🎮','📚'].map((value)=>[value,value]),'◆');
    const iconField=label('Аватар группы',icon);
    const project=select(this.hub.projects().map((entry)=>[entry.id,entry.title]),this.hub.projectId||this.hub.projects()[0]?.id);
    const chooseProject=label('Проект',project);
    chooseProject.hidden=true;
    kind.addEventListener('change',()=>{chooseProject.hidden=kind.value==='group';iconField.hidden=kind.value!=='group';});
    this.hub.form('Создать переписку',el('form',{class:'fh-form'},button('Личная переписка',()=>this.staff()),
      label('Тип',kind),label('Название',title),label('Описание',description),iconField,chooseProject),async()=>{
      const room=await comms(this.hub,'create',{kind:kind.value,title:title.value,description:description.value,icon:icon.value,
        project:kind.value==='group'?undefined:project.value});
      await this.sync();await this.choose(room);
    },'Создать');
  }
  roomSettings() {
    const room=this.room;
    const title=field(room.title,{maxLength:100,required:true});
    const description=area(room.description,{maxLength:500});
    const order=field(String(room.position||0),{type:'number',min:-10000,max:10000});
    const mode=select([['all','Все'],['mentions','Только упоминания'],['muted','Отключить']],room.mode||'all');
    const mayManage=(room.kind==='group'&&(room.owner_id===this.account||this.members.some((person)=>person.id===this.account&&person.admin)))||
      (['channel','voice'].includes(room.kind)&&this.hub.manager?.());
    const pick=select(this.hub.data.members.filter((item)=>item.active&&item.id!==this.account).map((item)=>[item.id,item.name]),'');
    const admin=field('',{type:'checkbox'});
    const members=mayManage&&room.kind==='group'&&pane('Участники',row(pick,room.owner_id===this.account&&el('label',null,admin,'Администратор'),
      button('Пригласить',()=>this.run(async()=>{await comms(this.hub,'invite',{room:room.id,member:pick.value,admin:admin.checked});await this.read(false);}))),
      simpleList(this.members.filter((item)=>item.id!==room.owner_id),(member)=>row(member.name,button('Исключить',()=>this.run(async()=>{
        await comms(this.hub,'exclude',{room:room.id,member:member.id});await this.read(false);
      })))));
    this.hub.form('Настройки переписки',el('form',{class:'fh-form'},label('Уведомления',mode),
      mayManage&&stack(label('Название',title),label('Описание',description),label('Порядок',order),
        button('Архивировать',()=>this.hub.confirm('Архивировать переписку','Переписка исчезнет из списка.',async()=>{
          await comms(this.hub,'manage',{room:room.id,archived:true});await this.sync();
        }))),members),async()=>{
      await comms(this.hub,'mark',{room:room.id,mode:mode.value});
      if(mayManage)await comms(this.hub,'manage',{room:room.id,title:title.value,description:description.value,position:Number(order.value)});
      await this.sync();
    },'Сохранить');
  }
  settings() {
    const status=select([['online','Онлайн'],['away','Отошёл'],['dnd','Не беспокоить']],this.status?.status||'online');
    const quiet=field('',{type:'checkbox',checked:Boolean(this.status?.quiet)});
    const privateText=field('',{type:'checkbox',checked:this.status?.private_notifications!==false});
    this.hub.form('Настройки общения',el('form',{class:'fh-form'},label('Статус',status),
      el('label',null,quiet,'Без звука'),el('label',null,privateText,'Скрывать текст системных уведомлений')),async()=>{
      await comms(this.hub,'status',{status:status.value,quiet:quiet.checked,private_notifications:privateText.checked});
      await this.sync();
    },'Сохранить');
  }

  dispose() {
    this.destroyed=true;
    this.calls.dispose();
    clearInterval(this.timer);
    clearTimeout(this.scheduled);
    this.root.remove();
  }
}
