'use strict';

const {executable}=require('./github-local.cjs');
const {dockerBinary,command}=require('./runtime-docker.cjs');

const timestamp=()=>new Date().toISOString();
function bounded(action, timeout=8000) {
  let timer;
  return Promise.race([
    Promise.resolve().then(action),
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('timeout')),timeout);}),
  ]).finally(()=>clearTimeout(timer));
}

function createDiagnostics({getRealtime,getRuntime,github,intelligence,getVersion}) {
  const events=[];
  let lastCheck;
  const append=(component,state,summary)=>{
    events.push({component,state,summary,checkedAt:timestamp(),level:state==='error'?'ERROR':state==='unknown'?'WARN':'INFO'});
    if(events.length>120)events.shift();
    return events.at(-1);
  };
  async function check(component,action,success,failure){
    try {return append(component,'ok',await bounded(action).then(()=>success));}
    catch {return append(component,'error',failure);}
  }
  async function perform(current,work) {
    const client=current.client;
    const checks=await Promise.all([
      check('Авторизация',async()=>{const {data,error}=await client.from('fhub_members').select('id').eq('id',current.member.id).eq('active',true).maybeSingle();
        if(error||!data)throw new Error('member');},'Членство в FHub подтверждено','Проверьте вход и приглашение в FHub'),
      check('Supabase',async()=>{const {error}=await client.rpc('fhub_file_limit');if(error)throw error;},'RPC отвечает','Проверьте сеть и миграции FHub'),
      check('Storage',async()=>{const {error}=await client.storage.from('fhub-files').list('',{limit:1});if(error)throw error;},
        'Приватный API списка ответил','API списка недоступен. Политики и операции загрузки проверяются отдельно'),
      check('GitHub Integration',()=>github(current),'GitHub подтвердил подключение','Подключите GitHub App или проверьте доступность GitHub'),
      check('Docker',async()=>{const {code}=await command(await dockerBinary(),['version','--format','{{.Server.Os}}'],{timeout:5000,max:1024});
        if(code!==0)throw new Error('docker');},'Демон ответил','Установите и запустите Docker с Linux-контейнерами'),
      check('Git',()=>executable('git'),'Исполняемый файл найден','Установите Git и перезапустите лаунчер'),
      check('VS Code',()=>executable('code'),'Исполняемый файл найден','Проверьте установку VS Code и PATH'),
    ]);
    let models;
    try{models=await bounded(()=>intelligence(current));}catch{/* Reports contain only predefined summaries. */}
    checks.push(append('ИИ-провайдеры',models?'ok':'unknown',models?
      `Настроено моделей: ${models.profiles.length}. Доступность проверяется во вкладке «Модели»`:'Настройки моделей недоступны'));
    const realtime=getRealtime();
    checks.push({...append('Realtime',realtime.state==='ok'?'ok':'unknown',
      realtime.state==='ok'?'Подписка подтверждена сервером':'Подписка пока не подтверждена'),checkedAt:realtime.checkedAt});
    checks.push(append('FHub Live',work.live?'ok':'unknown',work.live?
      (work.pending?'Открыта сессия с неподтверждённым черновиком':'Рабочая сессия открыта'):'Откройте сессию для проверки'));
    checks.push(append('Runtime',getRuntime()?'ok':'unknown',getRuntime()?'Runtime занят':'Запустите профиль для проверки проекта'));
    checks.push(append('WebRTC','unknown','Для проверки нужен звонок с другим участником'));
    checks.push(append('TURN','unknown','Проверьте пару ICE relay в звонке между сетями'));
    checks.push(append('Версия лаунчера','ok',getVersion()));
    return {checkedAt:timestamp(),checks,events:events.slice(-40)};
  }
  return (current,work)=>{
    if(lastCheck?.account===current.member.id&&Date.now()-lastCheck.started<3000)return lastCheck.promise;
    const promise=perform(current,work);
    lastCheck={account:current.member.id,started:Date.now(),promise};
    return promise;
  };
}
module.exports={ createDiagnostics };
