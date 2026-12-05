import { Failure, checked, sha, uuid } from './api.mjs';

export const runtimeLimits = { tree:500, file:512*1024, source:12*1024*1024, batch:8 };
const blocked = /(?:^|\/)(?:\.git[^/]*|node_modules|dist|\.next|\.env(?:[._-][^/]*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.pypirc|\.yarnrc[^/]*|(?:secrets?|credentials)(?:\.[^/]*)?|id_(?:rsa|ed25519)|[^/]+\.(?:pem|pfx|p12|key))(?:\/|$)/i;
export function runtimePath(value) {
  return typeof value==='string' && value.length<=512 && !blocked.test(value) &&
    value.split('/').every((part)=>part.length<=160 && /^[^\u0000-\u001f\\:*?"<>|]+$/u.test(part) &&
      !/[. ]$/.test(part) && !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}

export function runtimeTree(entries, truncated) {
  if (truncated || !Array.isArray(entries)) throw new Failure(413,'Дерево репозитория усечено, запуск отменён');
  const files=entries.filter((item)=>item.type==='blob'&&['100644','100755'].includes(item.mode)&&runtimePath(item.path));
  let total=0;
  const visited=new Set();
  for (const file of files) {
    if (!Number.isSafeInteger(file.size) || file.size<0 || file.size>runtimeLimits.file) throw new Failure(413,'Файл превышает лимит Runtime: '+file.path);
    if (visited.has(file.path.toLowerCase())) throw new Failure(409,'В репозитории есть конфликт имён Runtime: '+file.path);
    visited.add(file.path.toLowerCase());
    total+=file.size;
  }
  if (files.length>runtimeLimits.tree || total>runtimeLimits.source) throw new Failure(413,'Репозиторий превышает лимит локального Runtime');
  return files.map(({path,sha,size})=>({path,sha,size}));
}

const documentFields='id,path,original_path,kind,deleted,version,state_version';
const eligible=(item)=>item.kind==='file' && (item.deleted ? item.original_path : (!item.original_path || item.version || item.path!==item.original_path)) &&
  (runtimePath(item.path)||runtimePath(item.original_path));
const identity=(value)=>checked(value,uuid,'Некорректный идентификатор Runtime');
const revision=(value)=>checked(value,sha,'Выберите полный SHA коммита');

export async function runtimeSource({input, room, get, documents, snapshots, deltas, read, materialize}) {
  const operation=input.op;
  const snapshotId=input.snapshot==null?null:identity(input.snapshot);
  const commit=input.commit==null?room.base_sha:revision(input.commit);
  if (snapshotId && (commit!==room.base_sha || input.mode==='commit')) throw new Failure(400,'Снимок относится к исходному SHA сессии');
  const draftMode=input.mode!=='commit';
  if (draftMode && commit!==room.base_sha) throw new Failure(400,'Живой черновик относится к исходному SHA сессии');
  async function snapshot() {
    const row=read(await snapshots().select('contents').eq('id',snapshotId).eq('session_id',room.id).maybeSingle());
    if (!row) throw new Failure(404,'Снимок не найден в этой сессии');
    return row.contents;
  }
  async function draft() {
    if (!draftMode) return [];
    if (snapshotId) return (await snapshot()).filter(eligible);
    return read(await documents().select(documentFields).eq('session_id',room.id).limit(301)).filter(eligible);
  }
  const projectsTree=async()=>{
    const source=await get('/git/commits/'+commit);
    const tree=await get('/git/trees/'+revision(source.tree.sha)+'?recursive=1');
    return runtimeTree(tree.tree,tree.truncated);
  };
  if(operation==='liveRuntimeState') {
    const rows=await draft();
    return {base:commit,branch:room.branch,changes:rows.map(({id,path,original_path,deleted,version})=>({id,path,original_path,deleted,version}))
      .sort((a,b)=>a.id.localeCompare(b.id))};
  }
  if(operation==='liveRuntimeTree') return {base:commit,branch:room.branch,files:await projectsTree()};
  if(!Array.isArray(input.items) || input.items.length<1 || input.items.length>runtimeLimits.batch) throw new Failure(400,'Недопустимый пакет файлов Runtime');
  if(operation==='liveRuntimeBlobs') {
    const available=new Map((await projectsTree()).map((entry)=>[entry.path,entry]));
    const targets=input.items.map((item)=>{
      const entry=available.get(item.path);
      if(!entry || entry.sha!==item.sha) throw new Failure(404,'Файл не входит в исходное дерево Runtime');
      return entry;
    });
    const output=await Promise.all(targets.map(async(entry)=>{
      const blob=await get('/git/blobs/'+revision(entry.sha));
      const data=blob.encoding==='base64' ? blob.content.replace(/\s/g,'') : '';
      if(blob.size!==entry.size || (entry.size && !data))throw new Failure(409,'GitHub не вернул содержимое файла Runtime');
      return {path:entry.path,content:data,size:entry.size};
    }));
    return output;
  }
  if(operation==='liveRuntimeDraft' && draftMode) {
    const saved=snapshotId?await snapshot():null;
    return Promise.all(input.items.map(async(item)=>{
      const id=identity(item.id);
      const row=saved ? saved.find((entry)=>entry.id===id) :
        read(await documents().select(documentFields+',state,original_text').eq('id',id).eq('session_id',room.id).maybeSingle());
      if(!row || !eligible(row) || row.version!==item.version || row.path!==item.path || row.deleted!==item.deleted) {
        throw new Failure(409,'Черновик изменился. Runtime повторит синхронизацию');
      }
      const removals=[];
      if(runtimePath(row.original_path)&&(row.deleted||row.original_path!==row.path))removals.push(row.original_path);
      if(row.deleted||!runtimePath(row.path))return {removals};
      const updates=saved?row.updates:await deltas(row);
      if(!saved && updates.length!==row.version-row.state_version) throw new Failure(409,'Хранилище уплотнило черновик. Повторите синхронизацию');
      return {removals,path:row.path,text:materialize(row,updates).text};
    }));
  }
  throw new Failure(400,'Неизвестная операция Runtime');
}
