'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { runLocalGit } = require('./github-local.cjs');

const mutations = new Set(['createBranch','createPull','livePublish']);
const live = new Set(['liveList','liveCreate','liveJoin','liveLeave','liveEnd','liveInvite','liveTree','liveSearch','liveSearchText',
  'liveOpen','liveAdd','liveMove','liveRemove','livePoll','liveAppend','liveHistory','liveSnapshot','liveSnapshotRead',
  'liveDiff','livePatch','livePublish']);
const runtimeReads=new Set(['liveIntelligenceApply','liveRuntimeTree','liveRuntimeBlobs','liveRuntimeState','liveRuntimeDraft','liveRuntimeSnapshots']);
const remote = new Set(['account','installations','discover','linked','bind','teamSettings','teamUnbind','repo','setPrimary','unbind','head','tree','search','file',
  'branches','history','commit','compare','pulls','pull','sync','taskLinks','relatedTasks','linkTask','unlinkTask','journal','createBranch','createPull']);
const repositoryId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function makeGitHubBridge({ dialog, shell, safeStorage, userDir, getWindow, filename, preview }) {
  const storageDir = path.join(userDir, 'fhub-github');
  const credentials = new Map();
  const devices = new Map();
  const runningRefresh = new Map();
  const keyOf = (session) => createHash('sha256').update(`${session.config.url}\n${session.member.id}`).digest('hex');
  const statePath = (key, name) => path.join(storageDir, key, name);
  const secure = () => safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text';

  async function write(key, name, data) {
    const file = statePath(key, name);
    const tmp = file + '.' + randomUUID();
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
      await fs.rename(tmp, file);
    } finally { await fs.rm(tmp, { force: true }); }
  }

  async function credential(key) {
    if (credentials.has(key)) return credentials.get(key);
    if (!secure()) return null;
    try {
      const decoded = JSON.parse(safeStorage.decryptString(await fs.readFile(statePath(key,'credential'))));
      credentials.set(key, decoded);
      return decoded;
    } catch { return null; }
  }

  async function retain(key, value) {
    credentials.set(key, value);
    if (secure()) await write(key, 'credential', safeStorage.encryptString(JSON.stringify(value)));
  }
  async function forget(key) {
    credentials.delete(key);
    devices.delete(key);
    await fs.rm(statePath(key,'credential'), { force: true });
  }

  async function invoke(session, body) {
    const { data, error } = await session.client.functions.invoke('fhub-github', { body, timeout: 26000 });
    if (!error) return data;
    let message;
    let details;
    try { details = await error.context?.json(); } catch { /* Functions gateway returned a non-JSON response. */ }
    if (typeof details?.error === 'string') message = details.error;
    if (typeof details?.retryAfter === 'number') message += `. Повторите через ${Math.ceil(details.retryAfter)} с`;
    const failure = new Error(message || 'Сервис GitHub FHub недоступен. Проверьте подключение и настройку Edge Function');
    failure.status = error.context?.status;
    throw failure;
  }

  async function authorize(session, key) {
    const saved = await credential(key);
    if (!saved) return null;
    if (saved.expires > Date.now() + 30000) return saved;
    if (runningRefresh.has(key)) return runningRefresh.get(key);
    const refresh = (async () => {
      try {
        const value = await invoke(session, { op: 'refreshCredential', refresh: saved.refresh, refreshReceipt: saved.refreshReceipt });
        await retain(key, value);
        return value;
      } catch (error) {
        if (error.status !== 401) throw error;
        await forget(key);
        return null;
      }
    })();
    runningRefresh.set(key, refresh);
    try { return await refresh; } finally { runningRefresh.delete(key); }
  }

  async function call(session, key, input) {
    const ownAccount = ['account','installations','discover','bind','disconnect'].includes(input.op);
    const mixed = ['linked','journal','taskLinks'].includes(input.op);
    if (!ownAccount && !mixed) {
      try { return await invoke(session, input); }
      catch (error) { if (error.status !== 428) throw error; }
    }
    const saved = mixed ? await authorize(session, key).catch(() => null) : await authorize(session, key);
    if (!saved) {
      if (mixed) return invoke(session, input);
      if (input.op === 'account') return { connected: false, persistent: secure() };
      throw Object.assign(new Error('Подключите личный GitHub-аккаунт'), { status: 428 });
    }
    try { return await invoke(session, { ...input, token: saved.token, receipt: saved.receipt }); }
    catch (error) {
      if (error.status === 401) await forget(key);
      throw error;
    }
  }

  async function localAction(session, key, input, isCurrent) {
    const { project, repository, op, ref } = input;
    if (!repositoryId.test(repository)) throw new Error('Репозиторий не выбран');
    const repo = await call(session, key, { op: 'repo', project, repository });
    if (repo.team && repo.private && ['localClone','localUpdate'].includes(op) && !await authorize(session, key)) {
      throw new Error('Для локального Git приватного репозитория подключите личный GitHub-аккаунт');
    }
    let paths = {};
    try { paths = JSON.parse(await fs.readFile(statePath(key, 'paths.json'), 'utf8')); } catch { /* First local opening. */ }
    if (op === 'localPath') return paths[repo.id] || '';
    const action = { localChoose: 'open', localOpen: 'open', localClone: 'clone', localUpdate: 'update' }[op];
    let root = paths[repo.id];
    if (op === 'localChoose' || op === 'localClone' || !root) {
      const choice = await dialog.showOpenDialog(getWindow(), { title: action === 'clone' ? 'Выберите пустую папку для клонирования' : 'Выберите папку репозитория',
        properties: ['openDirectory', 'createDirectory'] });
      if (choice.canceled) return root || '';
      [root] = choice.filePaths;
    }
    if (action !== 'open') {
      const confirmation = await dialog.showMessageBox(getWindow(), { type: 'question', buttons: ['Отмена', 'Подтвердить'],
        defaultId: 0, cancelId: 0, message: action === 'clone' ? `Клонировать ${repo.name}?` : `Обновить локальную ветку ${ref}?`,
        detail: root });
      if (confirmation.response !== 1) return root || '';
    }
    if (!isCurrent()) throw new Error('Сеанс FHub завершён');
    const selected = await runLocalGit({ action, root, repo, ref: ref || repo.primaryBranch || repo.defaultBranch,
      token: (await authorize(session, key))?.token, appFolder: statePath(key, 'local') });
    paths[repo.id] = selected;
    await write(key,'paths.json', JSON.stringify(paths));
    return selected;
  }

  return async (session, input, isCurrent, internal=false) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || JSON.stringify(input).length > (input.op === 'liveAppend' || input.op === 'liveOutboxPut' || (internal && input.op==='liveIntelligenceApply') ? 360000 : 16000)) throw new Error('Некорректный запрос GitHub');
    const key = keyOf(session);
    const { op } = input;
    if (op === 'deviceStart') {
      const current = devices.get(key);
      if (current?.expires > Date.now()) return { userCode: current.userCode, expires: current.expires, persistent: secure() };
      const device = await invoke(session, { op });
      devices.set(key, { ...device, next: Date.now() + device.interval * 1000 });
      await shell.openExternal('https://github.com/login/device');
      return { userCode: device.userCode, expires: device.expires, persistent: secure() };
    }
    if (op === 'deviceCancel') {
      devices.delete(key);
      return null;
    }
    if (op === 'devicePoll') {
      const current = devices.get(key);
      if (!current || current.expires <= Date.now()) throw new Error('Код GitHub истёк. Запросите новый');
      if (current.next > Date.now()) return { pending: true };
      current.next = Date.now() + current.interval * 1000;
      const value = await invoke(session, { op, deviceCode: current.deviceCode, receipt: current.receipt });
      if (devices.get(key) !== current) return { canceled: true };
      if (value.pending) {
        if (value.slow) {
          current.interval += 5;
          current.next = Date.now() + current.interval * 1000;
        }
        return { pending: true };
      }
      devices.delete(key);
      await retain(key,value);
      return { connected: true };
    }
    if (op === 'disconnect') {
      if (runningRefresh.has(key)) await runningRefresh.get(key).catch(() => {});
      try { if (await credential(key)) await call(session,key,{ op }); }
      finally { await forget(key); }
      return { disconnected: true };
    }
    if (['localPath','localChoose','localOpen','localClone','localUpdate'].includes(op)) return localAction(session,key,input,isCurrent);
    if (['liveOutboxRead','liveOutboxPut'].includes(op)) {
      if (!repositoryId.test(input.session) || !repositoryId.test(input.document)) throw new Error('Некорректный черновик');
      const name = `live-${input.session}-${input.document}`;
      if (!secure()) return { persistent:false };
      if (op === 'liveOutboxRead') {
        try {
          return { persistent:true, payload:safeStorage.decryptString(await fs.readFile(statePath(key,name))) };
        } catch (error) {
          if (error.code === 'ENOENT') return { persistent:true, payload:'' };
          throw new Error('Не удалось восстановить локальный черновик');
        }
      }
      if (!isCurrent()) throw new Error('Сеанс FHub завершён');
      if (typeof input.payload !== 'string' || (input.payload && !/^[A-Za-z0-9+/]+={0,2}$/.test(input.payload))) {
        throw new Error('Некорректный черновик');
      }
      if (input.payload) {
        const entries=await fs.readdir(path.dirname(statePath(key,name))).catch((error)=>{
          if (error.code==='ENOENT') return [];
          throw error;
        });
        if (!entries.includes(name) && entries.filter((entry)=>/^live-[a-f0-9-]{73}$/i.test(entry)).length>=80) {
          throw new Error('Лимит локальных черновиков. Подключитесь к серверу и синхронизируйте правки');
        }
        if (!isCurrent()) throw new Error('Сеанс FHub завершён');
        await write(key,name,safeStorage.encryptString(input.payload));
      } else await fs.rm(statePath(key,name),{force:true});
      return { persistent:true };
    }
    if (!remote.has(op) && !live.has(op) && !(internal && runtimeReads.has(op))) throw new Error('Неизвестная операция GitHub');
    // Credentials and consent come from this process, never from renderer input.
    const { token: _token, receipt: _receipt, confirm: _confirm, ...args } = input;
    if (internal && op==='liveIntelligenceApply' && _confirm===true) args.confirm=true;
    if (mutations.has(op)) {
      const repo = await call(session, key, { op: 'repo', project: args.project, repository: args.repository });
      const detail = op === 'createBranch' ? `${args.base} → ${args.branch}` :
        op === 'livePublish' ? `${args.output} · ${args.files?.length || 0} файлов\n${args.message}` : `${args.head} → ${args.base}\n${args.title}`;
      const confirmation = await dialog.showMessageBox(getWindow(), { type: 'question', buttons: ['Отмена','Подтвердить'],
        defaultId: 0, cancelId: 0, message: op === 'createBranch' ? `Создать ветку в ${repo.name}?` :
        op === 'livePublish' ? `Опубликовать выбранные изменения в новой ветке ${repo.name}?` : `Создать Pull Request в ${repo.name}?`, detail });
      if (confirmation.response !== 1) return { canceled: true };
      if (!isCurrent()) throw new Error('Сеанс FHub завершён');
      args.confirm = true;
    }
    const data = await call(session,key,args);
    if (op === 'file') {
      const basename = path.posix.basename(data.path);
      const bytes = Buffer.from(data.content, 'base64');
      if (bytes.length !== data.size || bytes.length > 5 * 1024 * 1024) throw new Error('GitHub вернул файл неверного размера');
      const info = { sha: data.sha, size: data.size, path: data.path };
      if (!args.download) return { ...info, preview: preview(bytes, basename) };
      const selected = await dialog.showSaveDialog(getWindow(), { title: 'Сохранить файл GitHub', defaultPath: filename(basename) });
      if (selected.canceled || !selected.filePath) return false;
      if (!isCurrent()) throw new Error('Сеанс FHub завершён');
      await fs.writeFile(selected.filePath, bytes);
      return true;
    }
    return data;
  };
}

module.exports = { makeGitHubBridge };
