const launcher=window.launcher;
const button=document.querySelector('#launcherUpdates');
const dialog=document.querySelector('#launcherUpdateDialog');
const status=document.querySelector('#launcherUpdateStatus');
const notes=document.querySelector('#launcherUpdateNotes');
const check=document.querySelector('#launcherUpdateCheck');
const install=document.querySelector('#launcherUpdateInstall');

function render(value={}) {
  const version=value.version? ` ${value.version}`:'';
  const messages={idle:'Нажмите «Проверить».',checking:'Проверяем обновления…',available:`Доступна версия${version}.`,
    downloading:`Загрузка версии${version} · ${value.percent ?? 0}%`,downloaded:`Версия${version} готова к установке.`,
    none:'Установлена последняя версия.',error:'Проверка или загрузка не удалась. Проверьте соединение и повторите.'};
  status.textContent=messages[value.state]||messages.idle;
  notes.textContent=value.notes||'';
  notes.hidden=!value.notes;
  install.hidden=!value.downloaded;
  check.disabled=['checking','available','downloading'].includes(value.state);
  button.classList.toggle('has-update',Boolean(value.downloaded));
  button.textContent=value.downloaded?'Готово обновление':'Обновления';
}
if(launcher?.getUpdateStatus) {
  let revision=0;
  launcher.onUpdateStatus((value)=>{revision+=1;render(value);});
  const read=async()=>{
    const requested=revision;
    const value=await launcher.getUpdateStatus();
    if(requested===revision)render(value);
  };
  button.addEventListener('click',()=>{dialog.showModal();void read().catch(()=>render({state:'error'}));});
  check.addEventListener('click',async()=>{
    try {
      const result=await launcher.checkForUpdates();
      if(!result.ok&&result.message)status.textContent=result.message;
    } catch {render({state:'error'});}
  });
  install.addEventListener('click',async()=>{
    try {
      const result=await launcher.quitAndInstallUpdate();
      if(result.message)status.textContent=result.message;
    }catch{status.textContent='Не удалось запросить установку.';}
  });
  void read().catch(()=>render({state:'error'}));
}
