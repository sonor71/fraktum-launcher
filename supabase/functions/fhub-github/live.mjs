import { applyAi } from './ai-patch.mjs';
import { runtimeSource } from './runtime-source.mjs';
import { branch, checked, enc, Failure, filePath, sha, uuid } from './api.mjs';

const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const fail = (status, message) => { throw new Failure(status, message); };
const id = (value) => checked(value, uuid, 'Некорректный идентификатор FHub Live');
const read = (response) => {
  if (response.error) {
    const code = /^PT(400|403|404|409)$/.exec(response.error.code);
    fail(code ? Number(code[1]) : 503, code ? response.error.message : 'Хранилище FHub Live временно недоступно');
  }
  return response.data;
};

export function livePath(value) {
  const clean = filePath(value);
  if (clean.length > 512 || clean.split('/').length > 20 || clean.split('/').some((part) => /^\.git$/i.test(part) || part.length > 255 || /[<>:"|?*]|[. ]$/.test(part))) {
    fail(400, 'Недопустимый путь рабочего дерева');
  }
  return clean;
}

export const excludedPath = (path) => /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|ed25519)|(?:secrets?|credentials)(?:\.[^/]*)?)$|\.(?:pem|pfx|p12|key)$/i.test(path);

export function encodeUpdate(bytes) {
  const chunks = [];
  for (let index = 0; index < bytes.length; index += 8192) chunks.push(String.fromCharCode(...bytes.subarray(index, index + 8192)));
  return btoa(chunks.join(''));
}

export function decodeUpdate(value, limit = 350000) {
  if (typeof value !== 'string' || value.length > limit || value.length < 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    fail(400, 'Некорректное обновление Yjs');
  }
  try { return Uint8Array.from(atob(value), (char) => char.charCodeAt(0)); }
  catch { fail(400, 'Некорректное обновление Yjs'); }
}

export function materialize(Y, row, updates = [], extra) {
  const doc = new Y.Doc();
  try {
    const text = doc.getText('source');
    if (row.state) Y.applyUpdate(doc, decodeUpdate(row.state, 525000));
    for (const update of updates) Y.applyUpdate(doc, decodeUpdate(update.payload ?? update));
    if (extra) Y.applyUpdate(doc, decodeUpdate(extra));
    if (doc.store.pendingStructs || doc.store.pendingDs) fail(409, 'Обновление зависит от ещё не полученных правок');
    if (doc.share.size !== 1 || text.toDelta().some(({ insert, attributes }) => typeof insert !== 'string' || attributes)) {
      fail(400, 'Совместный документ поддерживает только исходный текст');
    }
    const value = text.toString();
    const state = encodeUpdate(Y.encodeStateAsUpdate(doc));
    if (encoder.encode(value).length > 96000 || state.length > 500000) fail(413, 'Документ достиг лимита совместного редактора');
    return { text: value, state };
  } catch (error) {
    if (error instanceof Failure) throw error;
    fail(400, 'Не удалось прочитать обновление Yjs');
  } finally { doc.destroy(); }
}

function initialState(Y, value) {
  const doc = new Y.Doc();
  try {
    const text = doc.getText('source');
    if (value) text.insert(0, value);
    return encodeUpdate(Y.encodeStateAsUpdate(doc));
  } finally { doc.destroy(); }
}

const names = new Map();
export function limitLive(user, now) {
  const current = names.get(user);
  const window = current && now - current.since < 60000 ? current : { since: now, calls: 0 };
  if (window.calls >= 130) throw new Failure(429, 'Слишком много запросов FHub Live', 10);
  if (names.size >= 256 && !names.has(user)) names.delete(names.keys().next().value);
  window.calls += 1;
  names.set(user, window);
}

const fields = 'id,session_id,path,original_path,kind,deleted,version,state_version';
const pathURL = (path) => path.split('/').map(enc).join('/');
const changeType = (item) => item.deleted ? (item.original_path ? 'deleted' : '') :
  item.kind !== 'file' ? '' : !item.original_path ? 'new' : item.path !== item.original_path ? 'moved' : item.version ? 'modified' : '';

export async function publishWorkingCopy({ get, write, room, output, message, entries }) {
  const branchHead = () => get('/git/ref/heads/' + pathURL(room.branch), false);
  const checkHead = async () => {
    const actual = (await branchHead()).object.sha;
    if (actual !== room.base_sha) fail(409, 'Рабочая ветка обновилась. Черновики сохранены. Сравните с GitHub и перенесите изменения в новую сессию');
  };
  await checkHead();
  const baseCommit = await get('/git/commits/' + room.base_sha);
  const tree = await write('/git/trees', { base_tree: baseCommit.tree.sha, tree: entries });
  const commit = await write('/git/commits', { message, tree: tree.sha, parents: [room.base_sha] });
  await checkHead();
  await write('/git/refs', { ref: 'refs/heads/' + output, sha: commit.sha });
  return commit.sha;
}

export async function handleLive({ Y, admin, input, user, permissions, repo, get, write, saveJournal, checkTask, now }) {
  if (!Y) fail(503, 'Сервер FHub Live не настроен');
  const op = input.op;
  const project = input.project;
  const roomID = input.session == null ? null : id(input.session);
  const actor = user.id;
  const clients = () => admin.from('fhub_live_members');
  const sessions = () => admin.from('fhub_live_sessions');
  const documents = () => admin.from('fhub_live_documents');
  const history = () => admin.from('fhub_live_history');
  const snapshots = () => admin.from('fhub_live_snapshots');
  const presence = () => admin.from('fhub_live_presence');
  const members = () => admin.from('fhub_members');
  const mutate = async (operation, args = {}) => read(await admin.rpc('fhub_live_mutate', {
    operation, actor, project, repository: repo.id, room: roomID, args: { ...args, canWrite: permissions.can_write },
  }));
  const loadDocument = async (document, extended = false) => {
    const row = read(await documents().select(extended ? fields + ',state,original_text' : fields)
      .eq('session_id', roomID).eq('id', id(document)).maybeSingle());
    if (!row) fail(404, 'Документ сессии не найден');
    return row;
  };
  const deltas = async (row, after = row.state_version) => read(await admin.from('fhub_live_updates')
    .select('version,payload').eq('document_id', row.id).gt('version', after).lte('version', row.version).order('version'));
  const loadState = async (row, after = -1) => {
    const state = after < row.state_version ? row.state : undefined;
    const start = after < row.state_version ? row.state_version : after;
    const updates = await deltas(row, start);
    // Compaction can advance while the document and its deltas are fetched separately.
    if (updates.length !== Math.max(0, row.version - start)) return null;
    return { document: row.id, version: row.version, ...(state ? { state } : {}), updates: updates.map((item) => item.payload) };
  };
  async function githubContents(path, ref, allowMissing = false) {
    try { return await get('/contents/' + pathURL(path) + '?ref=' + enc(ref), false); }
    catch (error) { if (allowMissing && error.status === 404) return null; throw error; }
  }
  async function checkDestination(path) {
    if (excludedPath(path) || await githubContents(path,room.base_sha,true)) {
      fail(409,'Путь недоступен или занят в GitHub');
    }
    const parts=path.split('/');
    parts.pop();
    while (parts.length) {
      const entry=await githubContents(parts.join('/'),room.base_sha,true);
      if (Array.isArray(entry)) break;
      if (entry) fail(409,'Один из компонентов пути уже является файлом в GitHub');
      parts.pop();
    }
  }
  const metadata = (entry) => ({
    name: entry.name, path: entry.path, type: entry.type === 'dir' ? 'dir' : 'file', size: entry.size, sha: entry.sha,
  });

  if (op === 'liveList') {
    const rooms = read(await sessions().select('*').eq('project_id', project).eq('repository_id', repo.id)
      .order('created_at', { ascending: false }).limit(50));
    if (!rooms.length) return rooms;
    const ids = rooms.map((item)=>item.id);
    const [active, invited] = await Promise.all([
      presence().select('session_id,member_id').in('session_id',ids).gte('updated_at',new Date(now()-25000).toISOString()),
      clients().select('session_id,invited_by').in('session_id',ids).eq('member_id',actor),
    ]);
    const roster=read(active), invites=read(invited);
    return rooms.map((item)=>({...item,
      online:new Set(roster.filter((person)=>person.session_id===item.id).map((person)=>person.member_id)).size,
      invited:invites.some((invite)=>invite.session_id===item.id && invite.invited_by),
    }));
  }
  if (op === 'liveCreate') {
    if (!permissions.can_write) fail(403, 'Нет прав на создание сессии');
    const name = branch(input.branch);
    const head = await get('/git/ref/heads/' + pathURL(name), false);
    if (input.task) await checkTask(id(input.task));
    return mutate('create', { branch: name, sha: checked(head.object.sha, sha, 'Некорректный SHA GitHub'),
      title: checked(input.title?.trim(), /^.{1,120}$/u, 'Введите имя сессии'), task: input.task || null });
  }
  const room = read(await sessions().select('*').eq('project_id', project).eq('repository_id', repo.id)
    .eq('id', id(roomID)).maybeSingle());
  if (!room) fail(404, 'Сессия не найдена');
  if (op === 'liveJoin') return mutate('join');
  const access = read(await clients().select('joined_at').eq('session_id', roomID).eq('member_id', actor).maybeSingle());
  const archival = room.ended_at && ['liveHistory','liveSnapshotRead'].includes(op);
  if (!access?.joined_at) {
    const attended = archival && read(await history().select('id').eq('session_id',roomID).eq('member_id',actor)
      .in('action',['created','joined']).limit(1));
    if (!attended?.length) fail(403,'Войдите в рабочую сессию');
  }
  if (room.ended_at && !archival) fail(410, 'Сессия завершена');

  if (op==='liveIntelligenceApply') return applyAi({input,Y,room,user,permissions,admin,
    loadDocument,deltas,read,materialize,decodeUpdate,encodeUpdate});
  if (op==='liveRuntimeSnapshots') return read(await snapshots().select('id,created_at').eq('session_id',roomID)
    .order('created_at',{ascending:false}).limit(25));
  if (op.startsWith('liveRuntime')) return runtimeSource({input,room,get,documents,snapshots,deltas,read,
    materialize:(row,updates)=>materialize(Y,row,updates)});
  switch (op) {
    case 'liveLeave': return mutate('leave', { client: id(input.client) });
    case 'liveEnd': return mutate('end');
    case 'liveInvite': {
      const member = id(input.member);
      const target = read(await members().select('id,role').eq('id', member).eq('active', true).maybeSingle());
      if (!target || (!['owner','admin'].includes(target.role) && !read(await admin.from('fhub_project_members')
        .select('member_id').eq('project_id', project).eq('member_id', member).eq('active', true).maybeSingle()))) {
        fail(403, 'Сотрудник не имеет доступа к проекту');
      }
      return mutate('invite', { member });
    }
    case 'liveTree': {
      const path = input.path === '' ? '' : livePath(input.path);
      const data = await githubContents(path, room.base_sha, true);
      return Array.isArray(data) ? data.filter((entry) => ['dir','file'].includes(entry.type)).map(metadata) : [];
    }
    case 'liveSearch': {
      const term = checked(input.term?.trim(), /^.{2,100}$/u, 'Введите от 2 до 100 символов').toLowerCase();
      const commit = await get('/git/commits/' + room.base_sha);
      const data = await get('/git/trees/' + commit.tree.sha + '?recursive=1');
      return { limited: data.truncated, items: data.tree.filter((item) => item.type === 'blob' &&
        ['100644','100755'].includes(item.mode) && item.path.toLowerCase().includes(term)).slice(0, 100).map((item) =>
        metadata({ ...item, name: item.path.split('/').at(-1) })) };
    }
    case 'liveSearchText': {
      const term=checked(input.term?.trim(),/^.{2,100}$/u,'Введите от 2 до 100 символов').toLowerCase();
      const folder=input.path===''?'':livePath(input.path);
      const prefix=folder ? folder+'/' : '';
      const adjacent=(path)=>path.startsWith(prefix) && !path.slice(prefix.length).includes('/');
      const entries=await githubContents(folder,room.base_sha,true);
      const metadata=Array.isArray(entries)?entries:[];
      const drafts=read(await documents().select(fields + ',state,original_text').eq('session_id',roomID).limit(300));
      const paths=new Map(metadata.filter((entry)=>entry.type==='file' && entry.size<=96000 && !excludedPath(entry.path))
        .map((entry)=>[entry.path,null]));
      for (const draft of drafts) {
        if (draft.original_path) paths.delete(draft.original_path);
        if (!draft.deleted && draft.kind==='file' && adjacent(draft.path) && !excludedPath(draft.path)) paths.set(draft.path,draft);
      }
      const searchable=[...paths].slice(0,20);
      const found=[];
      for (let index=0;index<searchable.length;index+=5) {
        const batch=await Promise.all(searchable.slice(index,index+5).map(async ([path,draft])=>{
          let text;
          if (draft) text=materialize(Y,draft,await deltas(draft)).text;
          else {
            const file=await githubContents(path,room.base_sha,true);
            if (file?.encoding!=='base64' || !file.content || file.target || file.submodule_git_url) return null;
            try { text=utf8.decode(decodeUpdate(file.content.replace(/\s/g,''),135000)); }
            catch { return null; }
          }
          if (text.includes('\0')) return null;
          const line=text.split('\n').findIndex((value)=>value.toLowerCase().includes(term));
          return line>=0 ? {path,line:line+1} : null;
        }));
        found.push(...batch.filter(Boolean));
      }
      return {items:found,limited:paths.size>20};
    }
    case 'liveOpen': {
      const path = livePath(input.path);
      const item = read(await documents().select(fields + ',state,original_text').eq('session_id',roomID).eq('path',path)
        .eq('deleted',false).maybeSingle());
      if (item) {
        if (item.kind !== 'file') fail(400, 'Откройте файл');
        return { row: { ...item, state: undefined, original_text: undefined }, original: item.original_text, data: await loadState(item) };
      }
      const reserved = read(await documents().select('id,path,deleted').eq('session_id',roomID).eq('original_path',path).limit(1));
      if (reserved.length) fail(409, 'Файл перемещён или удалён в этой сессии');
      if (excludedPath(path)) fail(403, 'Файл с учётными данными исключён из совместного редактора');
      const file = await githubContents(path, room.base_sha);
      if (file.type !== 'file' || file.target || file.submodule_git_url) fail(400, 'Этот тип файла недоступен в редакторе');
      if (file.size > 96000 || file.encoding !== 'base64') return { binary: true, size: file.size };
      let value;
      try {
        value = utf8.decode(decodeUpdate(file.content.replace(/\s/g,''), 135000));
      } catch {
        if (!file.size && file.content === '') value = '';
        else if (/\.(png|jpe?g|gif|webp)$/i.test(path)) return { binary: true, image: file.content.replace(/\s/g,''), size: file.size };
        else return { binary: true, size: file.size };
      }
      if (value.includes('\0')) return { binary: true, size: file.size };
      const row = await mutate('open', { path, kind:'file', state: initialState(Y,value.replace(/\r\n?/g,'\n')), originalText:value });
      return { row: { ...row, state: undefined, original_text: undefined }, original: row.original_text, data: await loadState(row) };
    }
    case 'liveAdd': {
      const path = livePath(input.path);
      const kind = input.kind === 'folder' ? 'folder' : 'file';
      await checkDestination(path);
      const row = await mutate('add', { path, kind, ...(kind === 'file' ? { state: initialState(Y,'') } : {}) });
      return { ...row, state: undefined };
    }
    case 'liveMove':
    case 'liveRemove': {
      const row = await loadDocument(input.document);
      const args = { document:row.id, path:livePath(input.path), version: input.version };
      if (op === 'liveRemove') return mutate('remove',args);
      const destination = livePath(input.destination);
      await checkDestination(destination);
      return mutate('move',{ ...args,destination });
    }
    case 'livePoll': {
      if (!Array.isArray(input.docs) || input.docs.length > 6) fail(400, 'Можно синхронизировать до шести вкладок');
      const cursor = input.cursor;
      if (cursor && (typeof cursor !== 'object' || JSON.stringify(cursor).length > 2600)) fail(400, 'Некорректный курсор');
      const docs = input.docs.map(({ id: doc, version }) => ({ doc: id(doc), version: Number.isInteger(version) && version >= 0 ? version : -1 }));
      await mutate('presence', { client:id(input.client), cursor: cursor || null });
      const [tree, others, changes] = await Promise.all([
        documents().select(fields).eq('session_id',roomID).limit(300),
        presence().select('member_id,client_id,updated_at,cursor_data').eq('session_id',roomID)
          .gte('updated_at',new Date(now()-25000).toISOString()).limit(50),
        Promise.all(docs.map(async ({doc,version}) => {
          const row = await loadDocument(doc,true).catch((error) => { if (error.status === 404) return null; throw error; });
          return row && !row.deleted && row.version !== version ? loadState(row,version) : null;
        })),
      ]);
      return { tree:read(tree), members:read(others), changes:changes.filter(Boolean), writable: permissions.can_write };
    }
    case 'liveAppend': {
      if (!permissions.can_write) fail(403, 'Нет прав на редактирование');
      const payload = input.payload;
      const batch = id(input.batch);
      const document = id(input.document);
      for (let attempt = 0; attempt < 5; attempt++) {
        const row = await loadDocument(document,true);
        if (row.deleted || row.kind !== 'file') fail(409, 'Файл удалён из рабочей сессии');
        const updates = await deltas(row);
        if (updates.length !== row.version-row.state_version) continue;
        const { state } = materialize(Y,row,updates,payload);
        try {
          return await mutate('append',{ document, batch, version:row.version, payload,
            ...(row.version-row.state_version >= 23 ? { state } : {}) });
        } catch (error) { if (error.status !== 409 || attempt===4) throw error; }
      }
      fail(409, 'Документ обновляется. Повторите отправку');
      break;
    }
    case 'liveHistory': return read(await history().select('*').eq('session_id',roomID).order('id',{ascending:false}).limit(75));
    case 'liveSnapshot': return mutate('snapshot');
    case 'livePatch': return mutate('patch',{document:id(input.document)});
    case 'liveSnapshotRead': {
      const snapshot = read(await snapshots().select('contents').eq('session_id',roomID).eq('id',id(input.snapshot)).maybeSingle());
      const saved = snapshot?.contents.find((entry) => entry.id === id(input.document));
      if (!saved) fail(404, 'Документ отсутствует в снимке');
      return { path:saved.path, version:saved.version, text:materialize(Y,saved,saved.updates).text };
    }
    case 'liveDiff': {
      const row = await loadDocument(input.document,true);
      const updates = await deltas(row);
      if (updates.length !== row.version-row.state_version) fail(409,'Документ обновился. Откройте сравнение повторно');
      return { ...row, state:undefined, original:row.original_text || '', draft:row.deleted ? '' : materialize(Y,row,updates).text,
        change:changeType(row), original_text:undefined };
    }
    case 'livePublish': {
      if (!permissions.can_write || !repo.canPush || repo.archived) fail(403,'GitHub или FHub не разрешает запись');
      if (input.confirm !== true) fail(400,'Подтвердите публикацию');
      const output = branch(input.output);
      const message = checked(input.message?.trim(), /^.{1,160}$/u,'Введите заголовок коммита до 160 символов');
      if (!output.startsWith('fhub-live/') || output === room.branch) fail(400,'Укажите новую ветку в пространстве fhub-live/');
      if (!Array.isArray(input.files) || input.files.length < 1 || input.files.length > 30) fail(400,'Выберите от одного до 30 файлов');
      const entries = new Map();
      for (const selected of input.files) {
        const row = await loadDocument(selected.id,true);
        if (row.version!==selected.version || row.path!==selected.path || row.deleted!==selected.deleted || !changeType(row)) {
          fail(409,'Набор изменений обновился. Проверьте diff повторно');
        }
        const originalPath = row.original_path && livePath(row.original_path);
        if (originalPath && (row.deleted || row.path!==originalPath)) entries.set(originalPath, {path:originalPath,mode:'100644',type:'blob',sha:null});
        if (!row.deleted) {
          const updates = await deltas(row);
          if (updates.length !== row.version-row.state_version) fail(409,'Файл обновился. Проверьте diff повторно');
          let content = materialize(Y,row,updates).text;
          if (row.original_text?.includes('\r\n') && !/(^|[^\r])\n/.test(row.original_text)) content=content.replace(/\n/g,'\r\n');
          const path = livePath(row.path);
          if (excludedPath(path) || entries.has(path)) fail(409,'Пути выбранных файлов конфликтуют');
          let mode = '100644';
          if (originalPath) {
            const original = await get('/git/commits/' + room.base_sha);
            const tree = await get('/git/trees/' + original.tree.sha + '?recursive=1');
            const blob = tree.tree.find((entry) => entry.path === originalPath);
            if (!blob || !['100644','100755'].includes(blob.mode)) fail(409,'Не удалось подтвердить тип исходного файла GitHub');
            mode = blob.mode;
          }
          entries.set(path,{ path, mode, type:'blob', content });
        }
      }
      const commit = await publishWorkingCopy({ get, write, room, output, message, entries:[...entries.values()] });
      const publication = { commit, branch:output, message };
      let recorded = true;
      try { await mutate('published',{publication}); await saveJournal(publication); }
      catch { recorded=false; }
      return { ...publication, recorded };
    }
    default: fail(400,'Неизвестная операция FHub Live');
  }
}
