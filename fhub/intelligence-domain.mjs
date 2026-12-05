export const modeInstructions = Object.freeze({
  Ask:'Объясни код, архитектуру или ответь на вопрос. Ответ текстом.',
  Plan:'Предложи план. Верни JSON {"summary":"описание","tasks":[{"title":"заголовок","body":"описание и критерии"}]}.',
  Edit:'Верни JSON {"summary":"объяснение","edits":[{"path":"путь","before":"один точный существующий фрагмент из контекста","after":"новый фрагмент"}]}. Один фрагмент на выбранный файл. Сохрани отступы. Только существующие файлы.',
  Debug:'Объясни причину ошибки, неопределённость, способ диагностики и исправления. Ответ текстом.',
  Review:'Проверь выбранные изменения. Верни JSON {"summary":"вывод","findings":[{"category":"категория","severity":"серьёзность","path":"файл","line":null,"explanation":"обоснование","suggestion":"предложение","confidence":"степень уверенности"}]}. Не выдумывай строки. Отметь предположения.',
  Documentation:'Составь текст документации и укажи предположения. Ответ текстом.',
});

export function safeContextPath(value) {
  return typeof value==='string' && value.length>0 && value.length<=300 &&
    !/[\\:\x00-\x1f]/.test(value) && value.split('/').every((part)=>
      part && part!=='.' && part!=='..' &&
      !/^(?:\.env(?:$|[.-])|\.git$|\.npmrc$|\.netrc$|\.ssh$|\.aws$|\.pypirc$|node_modules$|vendor$|dist$|build$|\.cache$|\.next$|id_(?:rsa|dsa|ecdsa|ed25519)|secrets?(?:$|[._-])|credentials?(?:$|[._-]))/i.test(part) &&
      !/\.(?:pem|key|p12|pfx|sqlite3?|db|jks|keystore)$/i.test(part));
}

export function clean(value) {
  return String(value??'')
    .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$)/gi,'[скрыто]')
    .replace(/\b(?:sb_secret_|sb_publishable_|github_pat_|gh[pousr]_|sk_(?:live|test)_|sk-(?:proj-)?|AKIA)[A-Za-z0-9_-]{12,}/g,'[скрыто]')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}/g,'[скрыто]')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{12,}/gi,'Bearer [скрыто]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi,'$1[скрыто]@')
    .replace(/([a-z0-9_.-]*(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|private[_-]?key|service[_-]?role|access[_-]?key)[a-z0-9_.-]*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\n,;}]+)/gi,'$1[скрыто]');
}

export function context(items, budget=16000) {
  let used=0;
  const seen=new Set(), output=[];
  for(const item of Array.isArray(items)?items.slice(0,30):[]) {
    if(!item||!['project','task','document','memory','github','draft','runtime','selection'].includes(item.kind)) continue;
    if(item.path && !safeContextPath(item.path)) continue;
    const label=clean(item.label).slice(0,160);
    const text=clean(item.text).slice(0,item.kind==='runtime'?6000:16000);
    if(!text.trim()||seen.has(text)) continue;
    used+=label.length+text.length+32;
    if(used>budget) throw new Error(`Выбранный контекст превышает лимит ${budget} символов`);
    seen.add(text);
    output.push({kind:item.kind,label,text,path:item.path||null});
  }
  return output;
}

export function parseProposal(mode,text) {
  if(!['Edit','Plan','Review'].includes(mode)) return null;
  try {
    const proposal=JSON.parse(text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''));
    if(!proposal||typeof proposal!=='object') return null;
    const summary=typeof proposal.summary==='string'?proposal.summary.slice(0,4000):'';
    if(mode==='Plan'&&Array.isArray(proposal.tasks)) return {summary,tasks:proposal.tasks.slice(0,12)
      .filter((task)=>typeof task?.title==='string'&&task.title.trim()&&typeof task.body==='string')
      .map((task)=>({title:clean(task.title).slice(0,180),body:clean(task.body).slice(0,10000)}))};
    if(mode==='Review'&&Array.isArray(proposal.findings))return {summary,findings:proposal.findings.slice(0,20)
      .filter((item)=>item&&typeof item.explanation==='string'&&item.explanation.trim()).map((item)=>({
        category:clean(item.category||'Ревью').slice(0,120),severity:clean(item.severity||'не указана').slice(0,80),
        path:safeContextPath(item.path)?item.path:null,line:Number.isSafeInteger(item.line)&&item.line>0?item.line:null,
        explanation:clean(item.explanation).slice(0,3000),suggestion:clean(item.suggestion).slice(0,3000),
        confidence:clean(item.confidence).slice(0,400),
      }))};
    if(mode==='Edit'&&Array.isArray(proposal.edits)) return {summary,edits:proposal.edits.slice(0,6).filter((edit)=>
      safeContextPath(edit?.path)&&typeof edit.before==='string'&&typeof edit.after==='string'&&edit.before.length>0&&
      edit.before.length<=16000&&edit.after.length<=20000&&edit.before!==edit.after&&
      clean(edit.before)===edit.before&&clean(edit.after)===edit.after)};
  } catch { /* The unstructured text remains available for review. */ }
  return null;
}

export function plannedTask(project, suggestion) {
  return {kind:'task',project_id:project,title:suggestion.title,body:suggestion.body,
    attrs:{status:'planned',priority:'normal'}};
}
