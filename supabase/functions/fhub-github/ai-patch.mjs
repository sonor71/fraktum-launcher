import { Failure, checked, uuid, filePath } from './api.mjs';
import { runtimePath } from './runtime-source.mjs';

export const safeEditPath=(path)=>runtimePath(path) &&
  !/(?:^|\/)(?:\.[^/]+|supabase|infra|auth|polic(?:y|ies)|secrets?|credentials?|production|deploy(?:ment)?|(?:package|docker-compose|dockerfile)[^/]*)(?:\/|$)/i.test(path) &&
  !/(?:^|\/)[^/]*(?:config|settings|migration|permission|secret|auth)[^/]*\.(?:[cm]?[jt]sx?|ya?ml|json|sql|toml)$/i.test(path) &&
  /\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|py|md|txt|json)$/i.test(path);

export function safeReplacement(before,after){
  return typeof before==='string' && typeof after==='string' && before.length>0 && before!==after &&
    before.length<=16000 && after.length<=20000 && !/[\x00]/.test(before+after) &&
    !/(?:-----BEGIN [^-]+PRIVATE KEY-----|\b(?:alter|drop|create)\s+policy\b|\bservice_role\s*[:=]|\bBearer\s+[A-Za-z0-9._-]{16,}|(?:sb_secret_|github_pat_|sk-proj-)[\w-]{12,})/i.test(after);
}

export async function applyAi({input,Y,room,user,permissions,admin,loadDocument,deltas,read,materialize,decodeUpdate,encodeUpdate}){
  if (!permissions.can_write || input.confirm!==true) throw new Failure(403,'Подтвердите правку в FHub с правом записи');
  if (!Array.isArray(input.items) || input.items.length<1 || input.items.length>6) throw new Failure(400,'Выберите от одного до шести файлов');
  const changes=[];
  const seen=new Set();
  for (const item of input.items) {
    const path=filePath(item.path);
    if (!safeEditPath(path) || !safeReplacement(item.before,item.after)) throw new Failure(400,'Путь или фрагмент закрыт для правок ассистента');
    const id=checked(item.document,uuid,'Неизвестный документ');
    if (seen.has(id)) throw new Failure(400,'Выберите один фрагмент на файл');
    seen.add(id);
    const row=await loadDocument(id,true);
    if(row.deleted||row.kind!=='file'||row.path!==path||row.version!==item.version||!row.state) {
      throw new Failure(409,'Ревизия или путь изменились. Подготовьте новый контекст');
    }
    const updates=await deltas(row);
    if(updates.length!==row.version-row.state_version) throw new Failure(409,'Редактор синхронизируется. Повторите проверку');
    const start=materialize(Y,row,updates);
    const at=start.text.indexOf(item.before);
    if(at<0||start.text.indexOf(item.before,at+1)>=0) throw new Failure(409,'Исходный фрагмент в текущей ревизии неоднозначен или изменён');
    const doc=new Y.Doc();
    try {
      const value=doc.getText('source');
      Y.applyUpdate(doc,decodeUpdate(start.state,525000));
      doc.transact(()=>{
        value.delete(at,item.before.length);
        if(item.after) value.insert(at,item.after);
      });
      const state=encodeUpdate(Y.encodeStateAsUpdate(doc));
      materialize(Y,{state});
      changes.push({document:id,path,version:row.version,state});
    } finally {doc.destroy();}
  }
  return read(await admin.rpc('fhub_intelligence_apply',{room_id:room.id,actor_id:user.id,changes}));
}
