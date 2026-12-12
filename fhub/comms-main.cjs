'use strict';

const fs = require('node:fs/promises');
const { fileURLToPath } = require('node:url');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const roomId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const limit = 10 * 1024 * 1024;
const mediaKinds = new Set(['microphone','camera']);
const rpcOps = new Set(['list','status','search','create','members','history','files','mark','typing','manage','invite',
  'exclude','leave','inviteCall','send','edit','delete','react','pin','start','join','decline','leaveCall','callState','signal']);

function data(result) {
  if (result.error) {
    const status = /^PT(4\d\d)$/.exec(result.error.code);
    const error = new Error(status ? result.error.message : 'Операция общения недоступна. Проверьте конфигурацию FHub и соединение.');
    error.status = status ? Number(status[1]) : 503;
    throw error;
  }
  return result.data;
}

function safeNativeFile(name) {
  const clean = path.basename(name).replace(/[<>:"/\\|?*\p{Cc}]/gu,'_').replace(/^[. ]+|[. ]+$/g,'').slice(0,170);
  return /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(clean) ? '_'+clean : clean || 'attachment';
}

function mediaContext(value) {
  if (![value.room,value.call,value.device].every((item)=>typeof item==='string' && roomId.test(item))) {
    throw new Error('Войдите в звонок FHub');
  }
  return { room:value.room,call:value.call,device:value.device };
}

function createComms({ dialog, getWindow, launcherFile, desktopCapturer, Notification, getConfig }) {
  let media;
  let display;
  let catalog;
  const transfers = new Map();
  const notified = new Set();
  const call = (session,op,args={}) => session.client.rpc('fhub_comms',{op,args}).then(data);

  function isLauncher(frame, contents = getWindow()?.webContents) {
    const window=getWindow();
    if (!window || window.isDestroyed() || contents!==window.webContents || frame!==window.webContents.mainFrame) return false;
    try { return fileURLToPath(frame.url)===launcherFile; }
    catch { return false; }
  }

  function allowMedia(contents, details) {
    const grant=media;
    const types=details.mediaTypes;
    // Electron 28 routes display requests through 'media' with no device types.
    // The chosen source is released only by the separate, one-shot display handler.
    if (Array.isArray(types) && types.length===0) return checkDisplay(contents,details);
    const frame=contents?.mainFrame;
    if (!grant || grant.expires<Date.now() || frame!==grant.frame || !details.isMainFrame || !isLauncher(frame,contents)
      || !Array.isArray(types) || types.length!==1 || types[0]!==grant.type) return false;
    media=null;
    return true;
  }

  function checkMedia(contents,details) {
    if ((!details?.mediaType || details.mediaType==='unknown') && checkDisplay(contents,details)) return true;
    return Boolean(media && media.expires>Date.now() && details?.isMainFrame &&
      (!details.mediaType || details.mediaType==='unknown' || details.mediaType===media.type) &&
      contents?.mainFrame===media.frame && isLauncher(media.frame,contents));
  }

  function checkDisplay(contents,details) {
    return Boolean(display && display.expires>Date.now() && details?.isMainFrame &&
      contents?.mainFrame===display.frame && isLauncher(display.frame,contents));
  }
  function fullscreen(contents,details) {
    return Boolean(details?.isMainFrame && isLauncher(contents?.mainFrame,contents));
  }
  function share(request, accept) {
    const grant=display;
    display=null;
    if (!grant || grant.expires<Date.now() || request.frame!==grant.frame || !request.userGesture ||
      !request.videoRequested || !isLauncher(request.frame)) { accept({});return; }
    accept({video:grant.source,...(request.audioRequested && grant.audio ? {audio:'loopback'} : {})});
  }

  function throttle(state) {
    const window=getWindow();
    if (window && !window.isDestroyed()) window.webContents.setBackgroundThrottling?.(state);
  }

  function clear({sameAccount}={}) {
    throttle(true);
    media=null;
    display=null;
    catalog=null;
    for (const controller of transfers.values()) controller.abort();
    transfers.clear();
    if (!sameAccount) notified.clear();
  }

  function alert(session,payload,isCurrent) {
    const window=getWindow();
    const kind=payload.reason;
    if (!window || window.isDestroyed() || window.isFocused() || !Notification.isSupported()
      || !['direct','message','call','callInvite','invite','mention'].includes(kind)) return;
    const key=payload.room_id+':'+payload.updated_at;
    if (notified.has(key)) return;
    notified.add(key);
    if (notified.size>120) notified.delete(notified.values().next().value);
    void call(session,'list').then(async (current)=>{
      if (!isCurrent() || getWindow()?.isDestroyed() || getWindow()?.isFocused() || current.status?.status==='dnd') return;
      const room=current.rooms.find((item)=>item.id===payload.room_id);
      if (!room || room.mode==='muted' || (room.mode==='mentions' && !['mention','call','callInvite'].includes(kind))) return;
      let body={direct:'Новое личное сообщение',message:'Новое сообщение',call:'Входящий звонок',
        callInvite:'Приглашение в звонок',invite:'Приглашение в группу',mention:'Вас упомянули'}[kind];
      if (!current.status?.private_notifications && current.status?.private_notifications!==undefined &&
        ['direct','message','mention'].includes(kind)) {
        const messages=await call(session,'history',{room:room.id});
        const latest=messages.at(-1);
        if (latest?.author===payload.author && latest.text) body=latest.text.slice(0,110);
      }
      if (!isCurrent() || getWindow()?.isDestroyed() || getWindow()?.isFocused()) return;
      const notification=new Notification({title:'FHub',body,silent:Boolean(current.status?.quiet)});
      notification.on('click', () => {
        const window = getWindow();
        if (!window || window.isDestroyed()) return;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      });
      notification.show();
    }).catch(()=>{});
  }

  async function handle(session,input,frame,isCurrent) {
    if (!input || typeof input!=='object' || Array.isArray(input) || JSON.stringify(input).length>30000) throw new Error('Некорректный запрос общения');
    const {op,...args}=input;
    if (rpcOps.has(op)) return call(session,op,args);
    if (op==='captureClear') {media=null;display=null;catalog=null;throttle(true);return true;}
    if (op==='displayCancel') {display=null;catalog=null;return true;}
    if (op==='uploadCancel') {
      transfers.get(args.transfer)?.abort();
      return true;
    }
    if (op==='pickFile' || op==='saveFile' || op==='previewFile') {
      if (!roomId.test(args.room)) throw new Error('Откройте переписку');
      const bucket=session.client.storage.from('fhub-comms');
      if (op==='pickFile') {
        if (!roomId.test(args.transfer) || transfers.has(args.transfer) || transfers.size>=3) throw new Error('Передача уже начата или превышен лимит');
        const result=await dialog.showOpenDialog(getWindow(),{title:'Прикрепить файл к переписке FHub',properties:['openFile']});
        if (result.canceled || !isCurrent()) return null;
        const inputFile=result.filePaths[0];
        const size=(await fs.stat(inputFile)).size;
        if (!size || size>limit) throw new Error('Размер файла должен быть от 1 байта до 10 МиБ');
        const name=safeNativeFile(path.basename(inputFile));
        const controller=new AbortController();
        transfers.set(args.transfer,controller);
        try {
          const slot=await call(session,'reserve',{room:args.room,name,bytes:size});
          if (!isCurrent()) throw new Error('Сеанс FHub завершён');
          const file=await fs.open(inputFile,'r');
          try {
            const stream=file.createReadStream({start:0,end:size-1,autoClose:false});
            let count=0,last=0;
            const source=require('node:stream').Readable.toWeb(stream);
            const transformed=source.pipeThrough(new TransformStream({transform(chunk,out) {
              count+=chunk.length;
              if (Date.now()-last>150 || count===size) {
                last=Date.now();
                getWindow()?.webContents.send('fhub:change',{type:'commsProgress',transfer:args.transfer,count,size});
              }
              out.enqueue(chunk);
            }}));
            // The Supabase client uses an injected fetch; pass a body cancellation signal
            // through the stream so an aborted upload never becomes a message attachment.
            controller.signal.addEventListener('abort',()=>stream.destroy(new Error('Передача отменена')),{once:true});
            if (controller.signal.aborted) stream.destroy(new Error('Передача отменена'));
            data(await bucket.upload(slot.key,transformed,{contentType:'application/octet-stream',duplex:'half',upsert:false}));
            if (count!==size || controller.signal.aborted || !isCurrent()) throw new Error('Передача прервана');
            return {id:slot.id,name,bytes:size};
          } finally {await file.close();}
        } finally {transfers.delete(args.transfer);}
      }
      if (!roomId.test(args.file)) throw new Error('Выберите вложение');
      const record=await call(session,'download',{room:args.room,file:args.file});
      const name=safeNativeFile(record.name);
      if (op==='previewFile') {
        if (record.bytes>512*1024 || !/\.(?:png|jpe?g|gif|webp|txt|md|json|js|ts|css|csv|sql|py|log)$/i.test(name)) return null;
        const value=data(await bucket.download(record.key));
        const bytes=Buffer.from(await value.arrayBuffer());
        if (bytes.length!==record.bytes || !isCurrent()) throw new Error('Вложение недоступно');
        const image=/\.(png|jpe?g|gif|webp)$/i.exec(name);
        if (image) return {image:'data:image/'+image[1].toLowerCase().replace(/^jpg$/,'jpeg')+';base64,'+bytes.toString('base64')};
        try {return {text:new TextDecoder('utf-8',{fatal:true}).decode(bytes)};} catch {return null;}
      }
      const target=await dialog.showSaveDialog(getWindow(),{title:'Сохранить вложение FHub',defaultPath:name});
      if (target.canceled || !target.filePath || !isCurrent()) return null;
      const value=data(await bucket.download(record.key));
      const bytes=Buffer.from(await value.arrayBuffer());
      if (bytes.length!==record.bytes || !isCurrent()) throw new Error('Вложение недоступно');
      const temporary=target.filePath+'.fhub-'+randomUUID();
      try {await fs.writeFile(temporary,bytes,{flag:'wx',mode:0o600});await fs.rename(temporary,target.filePath);}
      finally {await fs.rm(temporary,{force:true});}
      return true;
    }

    const context=mediaContext(args);
    await call(session,'media',context);
    if (!isCurrent() || !isLauncher(frame)) throw new Error('Сеанс FHub завершён');
    if (op==='ice') {
      throttle(false);
      const stun=session.config?.commsStun || getConfig()?.fhub?.commsStun;
      const local=typeof stun==='string' && /^stuns?:[A-Za-z0-9.[\]:-]+$/.test(stun) ? [{urls:stun}] : [];
      const {data:servers,error}=await session.client.functions.invoke('fhub-comms-ice',{body:context,timeout:6000});
      if (error || !Array.isArray(servers?.iceServers)) return {iceServers:local,turn:false};
      return {iceServers:[...local,...servers.iceServers],turn:servers.iceServers.length>0};
    }
    if (op==='mediaGrant' && mediaKinds.has(args.kind)) {
      media={frame,type:args.kind==='microphone'?'audio':'video',expires:Date.now()+8000};
      return true;
    }
    if (op==='displaySources') {
      const sources=(await desktopCapturer.getSources({types:['screen','window'],thumbnailSize:{width:240,height:135},fetchWindowIcons:false})).slice(0,100);
      if (!isCurrent() || !isLauncher(frame)) throw new Error('Сеанс FHub завершён');
      const token=randomUUID();
      catalog={token,sources,frame,context,expires:Date.now()+90000};
      return {token,audio:process.platform==='win32',sources:sources.map((source)=>({
        id:source.id,name:source.name,screen:source.id.startsWith('screen:'),preview:source.thumbnail.isEmpty()?'':source.thumbnail.toDataURL(),
      }))};
    }
    if (op==='displayGrant') {
      const batch=catalog;
      catalog=null;
      if (!batch || batch.frame!==frame || batch.token!==args.token || batch.expires<Date.now()
        || Object.keys(context).some((key)=>context[key]!==batch.context[key])) throw new Error('Откройте выбор источника повторно');
      const source=batch.sources.find((item)=>item.id===args.source);
      if (!source) throw new Error('Источник уже недоступен');
      display={source,frame,audio:args.audio===true && process.platform==='win32',expires:Date.now()+8000};
      return true;
    }
    throw new Error('Неизвестная операция общения');
  }
  return {handle,clear,alert,allowMedia,checkMedia,checkDisplay,fullscreen,share};
}
module.exports={createComms,safeNativeFile,mediaContext};
