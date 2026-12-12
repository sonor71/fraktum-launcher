import { el, button, row, badge, muted, stack, label, select, field, simpleList } from './ui.mjs';
import { CallMesh, screenModes, stopStream } from './comms-rtc.mjs';

export const comms = (hub,op,args={}) => hub.command('comms',{...args,op});

const preferencesKey = (account) => 'fraktum.fhub.calls.joinMic.' + account;
export function callMicrophoneSetting(account) {
  const input = field('', { type: 'checkbox' });
  try { input.checked = localStorage.getItem(preferencesKey(account)) === 'on'; } catch { /* Start muted. */ }
  input.addEventListener('change', () => {
    try { localStorage.setItem(preferencesKey(account), input.checked ? 'on' : 'off'); }
    catch {
      input.checked = false;
      input.disabled = true;
      status.textContent = 'Настройка недоступна на этом устройстве.';
    }
  });
  const status = el('span', { class: 'fh-muted', role: 'status' });
  return stack(el('label', { class: 'fh-check' }, input, 'Включать микрофон при входе в звонок'), status);
}


export class CallController {
  constructor(hub) {
    this.hub=hub;
    this.device=crypto.randomUUID();
    this.streams=new Map();
    this.remote=new Map();
    this.tiles=new Map();
    this.peers=[];
    this.states=new Map();
    this.pendingControls=new Map();
    this.controlErrors=new Map();
    this.volume=new Map();
    this.mode='1080p30';
    this.filters={noiseSuppression:true,echoCancellation:true,autoGainControl:true};
    this.root=el('div',{class:'fh-call-shell',hidden:true});
    this.panel=el('section',{class:'fh-call-panel',hidden:true,tabIndex:-1,'aria-label':'Звонок FHub'});
    this.top=el('header',{class:'fh-call-bar fh-row'});
    this.grid=el('div',{class:'fh-call-grid'});
    this.actions=el('div',{class:'fh-call-actions fh-row'});
    this.notice=el('p',{class:'fh-call-notice',role:'status'});
    this.mini=el('aside',{class:'fh-call-mini',hidden:true,'aria-label':'Активный звонок'});
    this.miniBar=el('div',{class:'fh-row'});
    this.incoming=el('aside',{class:'fh-call-incoming',hidden:true});
    this.panel.append(this.top,this.grid,this.notice,this.actions);
    this.createControls();
    this.mini.append(this.miniBar);
    this.mini.addEventListener('pointerdown',(event)=>{
      if (event.target.closest('button')) return;
      const rect=this.mini.getBoundingClientRect();
      const dx=event.clientX-rect.left,dy=event.clientY-rect.top;
      this.mini.setPointerCapture(event.pointerId);
      this.mini.onpointermove=(move)=>{
        const x=Math.min(Math.max(0,move.clientX-dx),Math.max(0,innerWidth-this.mini.offsetWidth));
        const y=Math.min(Math.max(0,move.clientY-dy),Math.max(0,innerHeight-this.mini.offsetHeight));
        Object.assign(this.mini.style,{left:x+'px',top:y+'px',right:'auto',bottom:'auto'});
      };
      this.mini.onpointerup=this.mini.onlostpointercapture=()=>{this.mini.onpointermove=null;};
    });
    this.root.append(this.panel,this.mini,this.incoming);
    document.body.append(this.root);
    this.hotkey='KeyM';
    this.keydown=(event)=>{
      if (!this.active || event.repeat || !event.ctrlKey || !event.shiftKey || event.code!==this.hotkey) return;
      event.preventDefault();
      void this.performControl('mic',()=>this.mic());
    };
    document.addEventListener('keydown',this.keydown,true);
    this.watcher=setInterval(()=>{
      if (!this.active) return;
      if (Date.now()-this.lastAck>13500) {
        this.fail('Связь с сервером потеряна. Захват остановлен.');
        this.stop(false);
        return;
      }
      this.tick();
      this.refreshClock();
    },1800);
  }

  args() {return {room:this.active.room_id,call:this.active.id,device:this.device};}
  fail(message) {this.notice.textContent=message;}
  run(operation) {
    return Promise.resolve().then(operation).catch((error)=>{
      if (this.active) this.fail(this.hub.errorText(error));
      else this.hub.run(()=>{throw error;});
    });
  }

  async performControl(key, operation) {
    if (!this.active || this.pendingControls.has(key)) return;
    const call=this.active;
    const origin=document.activeElement;
    this.pendingControls.set(key,call);
    this.controlErrors.delete(key);
    this.fail('');
    this.renderControls();
    try { await operation(); }
    catch (error) {
      if (this.active===call) {
        this.controlErrors.set(key,this.hub.errorText(error));
        this.fail(this.hub.errorText(error));
      }
    } finally {
      if (this.active===call) {
        this.pendingControls.delete(key);
        this.renderControls();
        if (document.activeElement===document.body && origin?.isConnected && origin.getClientRects().length) origin.focus({preventScroll:true});
      }
    }
  }

  offerIncoming(calls,rooms,settings) {
    this.rooms=rooms;
    const visible=calls.filter((item)=>item.id!==this.active?.id &&
      rooms.some((room)=>room.id===item.room_id && (room.kind!=='voice'||item.invited) && room.mode!=='muted'));
    this.incoming.replaceChildren(...visible.slice(0,3).map((call)=>{
      const room=rooms.find((item)=>item.id===call.room_id);
      return row(el('strong',null,'Входящий звонок'),muted(this.hub.memberName(call.creator)),
        button('Принять',()=>this.run(()=>this.start(room,call)),true),
        button('Отклонить',()=>this.run(async()=>{
          await comms(this.hub,'decline',{room:room.id,call:call.id});await this.onChange?.();
        })));
    }));
    this.incoming.hidden=!visible.length || settings?.status==='dnd';
    this.root.hidden=!this.active && this.incoming.hidden;
  }

  async start(room,existing) {
    if (this.active) {
      if (this.active.room_id===room.id) {this.open();return;}
      throw new Error('Сначала завершите текущий звонок');
    }
    if (this.starting) return;
    this.starting=true;
    try {
      const session=await comms(this.hub,existing?'join':'start',{room:room.id,call:existing?.id,device:this.device});
      if (this.destroyed) return;
      this.active=session;
      this.returnControl=document.activeElement;
      this.room=room;
      this.after=0;
      this.lastAck=Date.now();
      this.root.hidden=false;
      this.notice.textContent='';
      this.open();
      const options=await comms(this.hub,'ice',this.args()).catch(()=>({iceServers:[],turn:false}));
      if (this.active!==session) return;
      this.turn=options.turn;
      this.mesh=new CallMesh({me:this.hub.member.id,configuration:{iceServers:options.iceServers,iceCandidatePoolSize:0},
        emit:(peer,payload)=>comms(this.hub,'signal',{...this.args(),member:peer.id,peer:peer.device,payload}),
        onStream:(id,slot,stream)=>this.setRemote(id,slot,stream),
        onConnection:(id,state)=>{this.states.set(id,state);this.updateTiles();},
        onError:(error)=>this.fail(this.hub.errorText(error))});
      this.tick();
      let autoMic=false;
      try { autoMic=localStorage.getItem(preferencesKey(this.hub.member.id))==='on'; } catch { /* Start muted. */ }
      if (autoMic && !this.streams.has('microphone')) void this.performControl('mic',()=>this.mic());
      await this.onChange?.();
    } finally {this.starting=false;}
  }

  open() {
    this.panel.hidden=false;
    this.mini.hidden=true;
    this.root.hidden=false;
    this.render();
    this.panel.focus({preventScroll:true});
  }
  minimize() {
    this.panel.hidden=true;this.mini.hidden=false;this.renderControls();
    this.openCallButton.focus({preventScroll:true});
  }

  async tick() {
    if (!this.active || !this.mesh || this.busy) return;
    const call=this.active;
    this.busy=true;
    try {
      const packet=await comms(this.hub,'callState',{...this.args(),after:this.after,media:this.flags()});
      if (this.active!==call) return;
      this.lastAck=Date.now();
      this.peers=packet.peers;
      this.mesh.update(packet.peers);
      for (const signal of packet.signals) {
        await this.mesh.receive(signal);
        this.after=Math.max(this.after,Number(signal.id));
      }
      this.mesh.supervise();
      this.updateTiles();
    } catch (error) {
      if (this.active!==call) return;
      if ([401,403,404,410].includes(error.status)) {
        this.stop(false);
        this.hub.run(()=>{throw error;});
      } else this.fail('Восстанавливаем соединение…');
    } finally {this.busy=false;}
  }

  flags() {
    const track=this.streams.get('microphone')?.getAudioTracks()[0];
    const mic=Boolean(track?.enabled && track.readyState==='live');
    let speaking=false;
    if (mic && this.analyser) {
      this.analyser.getByteTimeDomainData(this.sample);
      speaking=this.sample.some((value)=>Math.abs(value-128)>10);
    }
    return {mic,camera:this.streams.has('camera'),screen:this.streams.has('screen'),deaf:Boolean(this.deaf),speaking};
  }

  async mic(forceNew=false) {
    const old=this.streams.get('microphone');
    if (old && forceNew!==true) {
      for (const track of old.getAudioTracks()) track.enabled=!track.enabled;
    } else {
      const call=this.active;
      await comms(this.hub,'mediaGrant',{...this.args(),kind:'microphone'});
      if (this.active!==call) return;
      const stream=await navigator.mediaDevices.getUserMedia({video:false,audio:{...this.filters,
        ...(this.input?{deviceId:{exact:this.input}}:{})}});
      if (this.active!==call) {stopStream(stream);return;}
      stopStream(old);
      this.streams.set('microphone',stream);
      const track=stream.getAudioTracks()[0];
      track.addEventListener('ended',()=>{
        if(this.streams.get('microphone')===stream)void this.run(()=>this.stopCapture('microphone'));
      },{once:true});
      await this.mesh?.setTrack('microphone',track);
      if (this.active!==call || this.streams.get('microphone')!==stream) return;
      this.audioContext?.close().catch(()=>{});
      this.audioContext=new AudioContext();
      this.analyser=this.audioContext.createAnalyser();
      this.analyser.fftSize=512;
      this.sample=new Uint8Array(this.analyser.fftSize);
      this.audioContext.createMediaStreamSource(stream).connect(this.analyser);
      await this.audioContext.resume().catch(()=>{});
    }
    this.renderControls();
    this.tick();
  }

  async camera(forceNew=false) {
    const previous=this.streams.get('camera');
    if (previous && forceNew!==true) await this.stopCapture('camera');
    else {
      const call=this.active;
      await comms(this.hub,'mediaGrant',{...this.args(),kind:'camera'});
      if (this.active!==call) return;
      const stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{
        width:{ideal:640},height:{ideal:360},frameRate:{ideal:24,max:30},
        ...(this.cameraDevice?{deviceId:{exact:this.cameraDevice}}:{})}});
      if (this.active!==call) {stopStream(stream);return;}
      stopStream(previous);
      this.streams.set('camera',stream);
      stream.getVideoTracks()[0].addEventListener('ended',()=>{if(this.streams.get('camera')===stream)this.stopCapture('camera');},{once:true});
      await this.mesh?.setTrack('camera',stream.getVideoTracks()[0]);
    }
    this.updateTiles();this.renderControls();this.tick();
  }

  async chooseScreen() {
    const call=this.active;
    const catalog=await comms(this.hub,'displaySources',this.args());
    if (this.active!==call) return;
    const target=select(catalog.sources.map((item)=>[item.id,item.name]),catalog.sources[0]?.id);
    const quality=select(Object.keys(screenModes).map((item)=>[item,item.replace('p','p / ')+' FPS']),this.mode);
    const sound=field('',{type:'checkbox',disabled:!catalog.audio});
    const preview=el('div',{class:'fh-call-source'});
    const refresh=()=>{
      const selected=catalog.sources.find((source)=>source.id===target.value);
      sound.disabled=!catalog.audio || !selected?.screen;
      if (sound.disabled) sound.checked=false;
      preview.replaceChildren(selected?.preview?el('img',{src:selected.preview,alt:selected.name}):muted('Предпросмотр недоступен'));
    };
    target.addEventListener('change',refresh);
    refresh();
    const stage=row();
    const prepare=button('Подтвердить источник',()=>this.run(async()=>{
      if (!target.value || !this.active) return;
      const call=this.active;
      const mode=quality.value;
      const shareAudio=sound.checked;
      await comms(this.hub,'displayGrant',{...this.args(),token:catalog.token,source:target.value,audio:shareAudio});
      if (this.active!==call || !stage.isConnected) return;
      const [width,height,frameRate]=screenModes[mode];
      target.disabled=true;quality.disabled=true;sound.disabled=true;
      const launch=button('Начать демонстрацию',()=>{
        if (this.active!==call || this.pendingControls.has('screen')) return;
        launch.disabled=true;
        // Chromium requires activation from this click, so call capture before awaiting anything.
        const capture=navigator.mediaDevices.getDisplayMedia({video:{width:{ideal:width},height:{ideal:height},
          frameRate:{ideal:frameRate,max:frameRate}},audio:shareAudio});
        void this.performControl('screen',async()=>{
          let stream;
          try {stream=await capture;} catch(error) {
            this.panel.querySelector('.fh-call-picker')?.remove();
            throw error;
          }
          if (this.active!==call) {stopStream(stream);return;}
          stopStream(this.streams.get('screen'));
          this.streams.set('screen',stream);
          this.mode=mode;
          const track=stream.getVideoTracks()[0];
          track.contentHint='detail';
          track.addEventListener('ended',()=>{if(this.streams.get('screen')===stream)this.stopCapture('screen');},{once:true});
          if (this.mesh) this.mesh.mode=this.mode;
          await this.mesh?.setTrack('screen',track);
          await this.mesh?.setTrack('system',stream.getAudioTracks()[0]||null);
          this.panel.querySelector('.fh-call-picker')?.remove();
          this.updateTiles();this.renderControls();this.tick();
        });
      },true);
      stage.replaceChildren(launch,cancel());
    }),true,{disabled:!catalog.sources.length});
    const cancel=()=>button('Отмена',()=>{
      this.panel.querySelector('.fh-call-picker')?.remove();
      void comms(this.hub,'displayCancel').catch(()=>{});
    });
    stage.append(prepare,cancel());
    this.panel.querySelector('.fh-call-picker')?.remove();
    this.panel.append(el('div',{class:'fh-call-picker'},stack(el('h3',null,'Источник демонстрации'),
      label('Экран или окно',target),preview,label('Запрашиваемое качество',quality),
      el('label',null,sound,'Передать системный звук'),stage)));
  }

  async stopCapture(kind) {
    stopStream(this.streams.get(kind));
    this.streams.delete(kind);
    await this.mesh?.setTrack(kind,null);
    if (kind==='screen') await this.mesh?.setTrack('system',null);
    this.updateTiles();this.renderControls();this.tick();
  }

  async invite() {
    const {room}=this.args();
    const members=await comms(this.hub,'members',{room});
    if (room!==this.active?.room_id) return;
    const available=members.filter((item)=>item.id!==this.hub.member.id && !this.peers.some((peer)=>peer.member_id===item.id));
    const pick=select(available.map((item)=>[item.id,item.name]),available[0]?.id);
    this.panel.querySelector('.fh-call-picker')?.remove();
    this.panel.append(el('div',{class:'fh-call-picker'},stack(el('h3',null,'Пригласить в звонок'),
      available.length ? label('Сотрудник',pick) : muted('Все доступные сотрудники уже подключились.'),row(
        available.length>0&&button('Пригласить',()=>this.run(async()=>{
          await comms(this.hub,'inviteCall',{...this.args(),member:pick.value});this.panel.querySelector('.fh-call-picker')?.remove();
        }),true),button('Закрыть',()=>this.panel.querySelector('.fh-call-picker')?.remove())))));
  }

  async settings() {
    const call=this.active;
    const devices=await navigator.mediaDevices.enumerateDevices();
    if (!call || this.active!==call) return;
    const picker=(filter,value,change)=>select([['','По умолчанию'],...devices.filter((entry)=>entry.kind===filter && entry.deviceId)
      .map((entry,index)=>[entry.deviceId,entry.label || `Устройство ${index+1}`])],value||'',{onchange:(event)=>this.run(()=>change(event.target.value))});
    const actions=stack(el('h3',null,'Устройства звонка'),
      label('Микрофон',picker('audioinput',this.input,async(value)=>{this.input=value;if(this.streams.has('microphone'))await this.mic(true);})),
      label('Динамики',picker('audiooutput',this.output,async(value)=>{
        this.output=value;
        for (const media of this.remote.values()) if (media.setSinkId) await media.setSinkId(value);
      })),
      label('Камера',picker('videoinput',this.cameraDevice,async(value)=>{this.cameraDevice=value;if(this.streams.has('camera'))await this.camera(true);})),
      ...Object.entries({echoCancellation:'Эхоподавление',noiseSuppression:'Шумоподавление',autoGainControl:'Автоматическое усиление'})
        .map(([key,title])=>el('label',null,field('',{type:'checkbox',checked:this.filters[key],onchange:(e)=>this.run(async()=>{
          this.filters[key]=e.target.checked;
          if(this.streams.has('microphone')) await this.streams.get('microphone').getAudioTracks()[0].applyConstraints(this.filters);
        })}),title)),
      label('Ctrl+Shift + клавиша микрофона',select(['M','K','U','V'].map((value)=>['Key'+value,value]),this.hotkey,
        {onchange:(event)=>{this.hotkey=event.target.value;}})),
      callMicrophoneSetting(this.hub.member.id),
      muted('Активность микрофона отображается у вашего имени.'),
      row(button('Включить микрофон для проверки',()=>this.performControl('mic',()=>this.mic(true))),button('Закрыть',()=>this.panel.querySelector('.fh-call-picker')?.remove())));
    this.panel.querySelector('.fh-call-picker')?.remove();
    this.panel.append(el('div',{class:'fh-call-picker'},actions));
  }

  setRemote(id,slot,stream) {
    const key=id+':'+slot;
    const previous=this.remote.get(key);
    if (!stream) {if(previous){previous.srcObject=null;previous.remove();this.remote.delete(key);}this.updateTiles();return;}
    const media=previous || el(slot==='microphone'||slot==='system'?'audio':'video',{autoplay:true,playsInline:true});
    media.srcObject=stream;
    if ('setSinkId' in media && this.output) media.setSinkId(this.output).catch(()=>{});
    if (media.tagName==='AUDIO') {
      media.volume=this.volume.get(id)??1;
      media.muted=Boolean(this.deaf);
      media.hidden=true;
      this.root.append(media);
    } else {
      media.addEventListener('dblclick',()=>media.requestFullscreen().catch(()=>{}));
    }
    this.remote.set(key,media);
    this.updateTiles();
  }

  updateTiles() {
    if (!this.active) return;
    const myself=this.hub.member.id;
    const roster=this.peers.filter((item)=>item.member_id!==myself);
    roster.unshift({member_id:myself,media:this.flags()});
    const keys=new Set();
    for (const person of roster) {
      const id=person.member_id,self=id===myself;
      for (const slot of ['screen','camera']) {
        const available=Boolean(person.media?.[slot]);
        if (slot==='screen'&&!available) continue;
        const key=id+':'+slot;
        keys.add(key);
        let tile=this.tiles.get(key);
        if (!tile) {
          const info=el('div',{class:'fh-call-person-label'});
          const image=el('div',{class:'fh-call-feed'});
          const volume=!self && slot==='camera' && field(String(this.volume.get(id)??1),{type:'range',min:0,max:1,step:0.05,
            'aria-label':'Громкость '+this.hub.memberName(id),oninput:(event)=>{
              const gain=Number(event.target.value);this.volume.set(id,gain);
              for (const audio of ['microphone','system']) {
                const media=this.remote.get(id+':'+audio);if(media) media.volume=gain;
              }
            }});
          const node=el('article',{class:'fh-call-person'},image,info,volume);
          tile={node,info,image};
          this.grid.append(node);this.tiles.set(key,tile);
        }
        let video=this.remote.get(key);
        if (self && available) {
          video=tile.local ||= el('video',{autoplay:true,muted:true,playsInline:true});
          if (video.srcObject!==this.streams.get(slot)) video.srcObject=this.streams.get(slot);
        }
        if (available && video) {
          if (tile.image.firstChild!==video) tile.image.replaceChildren(video);
        } else if (tile.image.firstElementChild?.localName!=='strong') {
          tile.image.replaceChildren(el('strong',null,this.hub.memberName(id).slice(0,2).toUpperCase()));
        }
        tile.node.classList.toggle('speaking',Boolean(person.media?.speaking));
        tile.info.replaceChildren(...[el('strong',null,this.hub.memberName(id)),slot==='screen'&&badge('Экран'),
          badge(person.media?.mic?'Микрофон':'Без микрофона'),person.media?.deaf&&badge('Без звука'),
          !self&&badge(({connected:'На связи',failed:'Повторное соединение',connecting:'Подключение'})[this.states.get(id)]||'Соединяем'),
          available&&video&&button('На весь экран',()=>this.run(()=>video.requestFullscreen()))].filter(Boolean));
      }
    }
    for (const [key,tile] of this.tiles) if(!keys.has(key)){tile.node.remove();this.tiles.delete(key);}
  }

  refreshClock() {
    if(!this.active)return;
    const seconds=Math.max(0,Math.floor((Date.now()-Date.parse(this.active.started_at))/1000))||0;
    const clock=`${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
    if(this.clock)this.clock.textContent=clock;
    if(this.miniClock)this.miniClock.textContent=clock;
  }
  render() {
    this.clock=el('span',null);
    this.top.replaceChildren(stack(el('h2',null,this.room.title || 'Звонок FHub'),
      row(el('span', { class:'fh-call-connection', role:'status' }, 'Звонок FHub'),this.clock)),
      button('Свернуть',()=>this.minimize()),button('На весь экран',()=>this.run(()=>this.panel.requestFullscreen())));
    this.updateTiles();this.renderControls();this.refreshClock();
  }
  createControls() {
    this.mediaControls=new Map();
    const make=(key,title,icon,change)=>{
      const state=el('span',{class:'fh-media-state'});
      const control=button([el('span',{class:'fh-media-icon','aria-hidden':'true'},icon),
        el('span',{class:'fh-media-title'},title),state],change,false,{class:'fh-media-control','aria-label':title});
      this.mediaControls.set(key,{control,state});
      return control;
    };
    const mic=make('mic','Микрофон','◉',()=>void this.performControl('mic',()=>this.mic()));
    const sound=make('sound','Звук','♪',()=>{
      this.deaf=!this.deaf;
      for(const media of this.remote.values()) if(media.tagName==='AUDIO') media.muted=this.deaf;
      this.renderControls();this.tick();
    });
    const camera=make('camera','Камера','▣',()=>void this.performControl('camera',()=>this.camera()));
    const screen=make('screen','Демонстрация','▤',()=>void this.performControl('screen',()=>{
      if (this.flags().screen) return this.stopCapture('screen');
      return this.chooseScreen();
    }));
    this.changeScreen=button('Сменить источник',()=>void this.performControl('screen',()=>this.chooseScreen()));
    const leave=button('Завершить звонок',()=>this.stop(true),false,{class:'fh-button fh-call-end'});
    this.actions.append(el('div',{class:'fh-call-media','aria-label':'Управление медиа',role:'group'},mic,sound,camera,screen),
      el('div',{class:'fh-call-extra'},this.changeScreen,button('Пригласить',()=>this.run(()=>this.invite())),
        button('Устройства',()=>this.run(()=>this.settings())),leave));

    this.miniTitle=el('strong',null,'Звонок FHub');
    this.miniClock=el('span',null);
    this.miniMic=button('Микрофон',()=>void this.performControl('mic',()=>this.mic()));
    this.miniScreen=button('Стоп экран',()=>void this.performControl('screen',()=>this.stopCapture('screen')));
    this.openCallButton=button('Открыть',()=>this.open());
    this.miniBar.append(this.miniTitle,this.miniClock,this.miniMic,this.miniScreen,this.openCallButton,
      button('Завершить',()=>this.stop(true),false,{class:'fh-button fh-call-end'}));
  }

  renderControls() {
    const flags=this.flags();
    const values={mic:flags.mic,sound:!flags.deaf,camera:flags.camera,screen:flags.screen};
    for (const [key,{control,state}] of this.mediaControls) {
      const active=values[key], busy=this.pendingControls.has(key), error=this.controlErrors.get(key);
      control.dataset.state=error?'error':active?'on':'off';
      control.setAttribute('aria-pressed',String(active));
      control.setAttribute('aria-busy',String(busy));
      control.disabled=busy;
      if (error) control.title=error;
      else control.removeAttribute('title');
      state.textContent=busy?'Подождите…':error?'Ошибка':active?'Включено':'Выключено';
    }
    this.changeScreen.hidden=!flags.screen;
    this.changeScreen.disabled=this.pendingControls.has('screen');
    this.miniTitle.textContent=flags.screen?'● Экран передаётся':'Звонок FHub';
    this.miniMic.setAttribute('aria-pressed',String(flags.mic));
    this.miniMic.disabled=this.pendingControls.has('mic');
    this.miniScreen.hidden=!flags.screen;
    this.miniScreen.disabled=this.pendingControls.has('screen');
    this.refreshClock();
  }

  stop(notify=true) {
    const args=this.active && this.args();
    const returnFocus=this.root.contains(document.activeElement);
    this.active=null;
    this.pendingControls.clear();
    this.controlErrors.clear();
    this.mesh?.close();this.mesh=null;
    for (const stream of this.streams.values()) stopStream(stream);
    this.streams.clear();
    for (const media of this.remote.values()) {media.srcObject=null;media.remove();}
    this.remote.clear();
    this.tiles.clear();
    this.peers=[];
    this.states.clear();
    this.grid.replaceChildren();
    this.audioContext?.close().catch(()=>{});
    this.audioContext=null;this.analyser=null;
    this.panel.querySelector('.fh-call-picker')?.remove();
    this.panel.hidden=true;this.mini.hidden=true;
    this.root.hidden=this.incoming.hidden;
    if (returnFocus && this.returnControl?.isConnected && this.returnControl.getClientRects().length) this.returnControl.focus({preventScroll:true});
    this.returnControl=null;
    if (document.fullscreenElement && this.panel.contains(document.fullscreenElement)) document.exitFullscreen().catch(()=>{});
    void comms(this.hub,'captureClear').catch(()=>{});
    if(notify && args) void comms(this.hub,'leaveCall',args).catch(()=>{});
    void this.onChange?.();
  }
  dispose() {
    this.destroyed=true;
    this.onChange=null;
    this.stop(true);
    clearInterval(this.watcher);
    document.removeEventListener('keydown',this.keydown,true);
    this.root.remove();
  }
}
