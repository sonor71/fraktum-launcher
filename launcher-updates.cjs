'use strict';

function releaseNotes(value) {
  const values=Array.isArray(value)?value.slice(0,8).map((item)=>item?.note):[value];
  return values.filter((item)=>typeof item==='string').join('\n\n').slice(0,20000)
    .replace(/<\/(?:p|div|li|h[1-6])>|<br\s*\/?>/gi,'\n').replace(/<[^>]*>/g,'').trim().slice(0,3000);
}

function createUpdates({updater,dialog,getWindow,getWork,emit,log}) {
  let downloaded, checking, installing;
  let state={state:'idle'};
  const publish=(value)=>{state=value;emit(value);};
  const release=(info)=>({version:typeof info?.version==='string'?info.version.slice(0,80):'',notes:releaseNotes(info?.releaseNotes)});
  const failure=()=>{
    publish({state:'error',downloaded:Boolean(downloaded),...downloaded});
    log.warn('[Updates] check or download failed');
  };
  if(updater) {
    updater.autoDownload=true;
    updater.autoInstallOnAppQuit=false;
    updater.on('checking-for-update',()=>publish({state:'checking',downloaded:Boolean(downloaded)}));
    updater.on('update-available',(info)=>publish({state:'available',...release(info)}));
    updater.on('update-downloaded',(info)=>{
      downloaded=release(info);
      publish({state:'downloaded',downloaded:true,...downloaded});
    });
    updater.on('update-not-available',()=>publish(downloaded?{state:'downloaded',downloaded:true,...downloaded}:{state:'none'}));
    updater.on('download-progress',(progress)=>publish({state:'downloading',version:state.version,notes:state.notes,
      percent:Number.isFinite(progress?.percent)?Math.max(0,Math.min(100,Math.round(progress.percent))):0}));
    updater.on('error',failure);
  }
  return {
    status:()=>state,
    async check(){
      if(!updater)return {ok:false,message:'Проверка обновлений доступна в установленном приложении.'};
      if(!checking)checking=Promise.resolve().then(()=>updater.checkForUpdates())
        .then(()=>({ok:true}),()=>{if(state.state!=='error')failure();return {ok:false};})
        .finally(()=>{checking=null;});
      return checking;
    },
    async install(){
      if(!updater||!downloaded)return {ok:false,message:'Сначала дождитесь загрузки обновления.'};
      if(installing)return {ok:false,message:'Подтверждение установки уже открыто.'};
      const current=getWindow();
      if(!current||current.isDestroyed())return {ok:false,message:'Откройте окно лаунчера.'};
      installing=true;
      try {
        const work=getWork();
        if(work.pending) return {ok:false,message:'Дождитесь серверного сохранения правок Live перед перезапуском.'};
        const detail=[work.live?'Открыта рабочая сессия Live.':'',work.runtime?'Активен Runtime.':'',
          work.fhub?'Перед перезапуском завершите звонок и проверьте, что правки сохранены.':''].filter(Boolean).join('\n');
        const result=await dialog.showMessageBox(current,{type:'question',buttons:['Позже','Установить и перезапустить'],
          defaultId:0,cancelId:0,message:`Установить Fraktum Launcher ${downloaded.version}?`,detail});
        if(result.response!==1)return {ok:false,canceled:true};
        if(getWindow()!==current||getWork().pending) return {ok:false,message:'Состояние лаунчера изменилось. Проверьте сохранение и повторите.'};
        await getWork().stopRuntime?.();
        if(getWindow()!==current||getWork().pending) return {ok:false,message:'Появились несохранённые правки. Дождитесь серверного сохранения и повторите.'};
        updater.quitAndInstall();
        return {ok:true};
      }catch{log.warn('[Updates] restart failed');return {ok:false,message:'Не удалось перезапустить лаунчер.'};}
      finally{installing=false;}
    },
  };
}

module.exports={ createUpdates, releaseNotes };
