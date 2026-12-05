'use strict';

const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { fileURLToPath } = require('node:url');
const path = require('node:path');
const { createDiagnostics }=require('./diagnostics.cjs');
const { createRuntime } = require('./runtime-main.cjs');
const { createComms } = require('./comms-main.cjs');
const { createIntelligence } = require('./intelligence-main.cjs');
const { makeGitHubBridge } = require('./github-main.cjs');
const { resolveFHubConfig, serviceUrl } = require('./config.cjs');

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_PREVIEW = 5 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const tables = ['fhub_entries', 'fhub_members', 'fhub_project_members', 'fhub_notifications'];

function id(value, optional = false) {
  if (optional && value == null) return null;
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw new Error('Некорректный идентификатор');
  return value;
}

function string(value, max) {
  if (typeof value !== 'string' || value.length > max) throw new Error('Недопустимый размер текста');
  return value;
}

function filename(value) {
  const name = string(value, 160);
  if (!name || name !== name.trim() || /[\x00-\x1f\x7f<>:"/\\|?*]|\.$/.test(name)
    || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
    throw new Error('Некорректное имя файла');
  }
  return name;
}

function result(response) {
  if (response.error) {
    if (response.error.code === '42501') throw new Error('Доступ к записи ограничен или отозван');
    if (response.error.code === '40001') throw new Error('Запись изменилась. Скопируйте свой черновик и откройте актуальную версию');
    throw new Error(response.error.message);
  }
  return response.data;
}

async function listAll(query) {
  const rows = [];
  const pageSize = 250;
  for (let offset = 0; ; offset += pageSize) {
    const page = result(await query.range(offset, offset + pageSize - 1));
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

function preview(bytes, name) {
  const hex = bytes.subarray(0, 12).toString('hex');
  let mime;
  if (hex.startsWith('89504e470d0a1a0a')) mime = 'image/png';
  if (hex.startsWith('ffd8ff')) mime = 'image/jpeg';
  if (/^474946383[79]61/.test(hex)) mime = 'image/gif';
  if (/^52494646........57454250/.test(hex)) mime = 'image/webp';
  if (mime) return { mime, bytes: Uint8Array.from(bytes) };
  if (/\.(svg|html?|xhtml|xml)$/i.test(name) || !bytes.includes(0)) {
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    } catch { /* Offer download for binary and non-UTF-8 files. */ }
  }
  return null;
}

function registerFHub({ ipcMain, dialog, getWindow, getConfig, launcherFile, shell, safeStorage, userDir, desktopCapturer, Notification, BrowserView, electronSession, getVersion = () => require('../package.json').version }) {
  const github = makeGitHubBridge({ dialog, shell, safeStorage, userDir, getWindow, filename, preview });
  const comms = createComms({dialog,getWindow,launcherFile,desktopCapturer,Notification,getConfig});
  let connection;
  let work={live:false,pending:false};
  let realtime={state:'offline',checkedAt:null};
  const searchLast=new WeakMap();
  let generation = 0;
  let serial = Promise.resolve();
  const runtime=createRuntime({dialog,BrowserView,session:electronSession,getWindow,getCurrent:()=>connection,
    query:(current,op,args)=>github(current,{...args,op},()=>current===connection,true),emit:notify});


  const intelligence=createIntelligence({dialog,safeStorage,userDir,getWindow,getCurrent:()=>connection,emit:notify,
    query:(current,op,args)=>github(current,{...args,op},()=>current===connection,true)});

  const diagnostics=createDiagnostics({getRealtime:()=>realtime,getRuntime:runtime.activity,getVersion,
    github:(current)=>github(current,{op:'account'},()=>current===connection),
    intelligence:(current)=>intelligence.handle(current,{op:'state'})});

  function trusted(event) {
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame) return false;
    try {
      return fileURLToPath(event.senderFrame.url) === launcherFile;
    } catch {
      return false;
    }
  }

  function notify(message) {
    const window = getWindow();
    if (!window || window.isDestroyed()) return;
    try {
      if (fileURLToPath(window.webContents.getURL()) === launcherFile) {
        window.webContents.send('fhub:change', message);
      }
    } catch { /* Launcher is navigating. */ }
  }

  function clear(invalidate = true) {
    if (invalidate) generation += 1;
    comms.clear({sameAccount:!invalidate});
    if(invalidate){work={live:false,pending:false};runtime.clear();intelligence.clear();}
    const previous = connection;
    connection = undefined;
    realtime={state:'offline',checkedAt:null};
    if (previous) {
      void previous.client.removeAllChannels().catch(() => {});
      if (!previous.sharedAuth) previous.client.auth.stopAutoRefresh();
      previous.client.realtime.disconnect();
    }
  }

  async function connect(token, requestGeneration) {
    if (requestGeneration !== generation) return null;
    if (!token) return null;
    const config = resolveFHubConfig(getConfig().fhub);
    if (connection) {
      let subject;
      try { subject = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).sub; } catch { /* Invalid tokens must not retain an old account. */ }
      if (subject !== connection.member.id) {runtime.clear();intelligence.clear();clear(false);}
      else if (!config.sharedAuth && !connection.sharedAuth && connection.token === token && (await connection.client.auth.getSession()).data.session) return connection.member;
    }

    const response = await fetch(config.sharedAuth
      ? `${config.url}/auth/v1/user`
      : `${config.url}/functions/v1/fhub-session`, {
      method: config.sharedAuth ? 'GET' : 'POST',
      headers: { apikey: config.key, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(18000),
      redirect: 'error',
    });
    if (requestGeneration !== generation) return null;
    if ([401, 403].includes(response.status)) {
      clear();
      return null;
    }
    if (!response.ok) throw new Error('Сервис входа FHub недоступен');
    const identity = await response.json();
    if (config.sharedAuth && (!identity.id || identity.is_anonymous || !identity.email_confirmed_at)) {
      clear();
      return null;
    }
    const memberId = id(identity.id);
    const client = createClient(config.url, config.key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      ...(config.sharedAuth ? { accessToken: async () => token } : {}),
      realtime: { transport: class extends WebSocket {
        constructor(url, ...args) { super(serviceUrl(url, config, 'realtime'), ...args); }
      } },
      global: { fetch: (url, opts = {}) => fetch(serviceUrl(serviceUrl(url, config, 'auth'), config, 'storage'), {
        ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
        redirect: 'error',
      }) },
    });
    if (config.sharedAuth) {
      await client.realtime.setAuth(token);
    } else {
      const data = result(await client.auth.verifyOtp({ token_hash: string(identity.token_hash, 256), type: 'magiclink' }));
      if (data.user?.id !== memberId) return null;
    }
    if (requestGeneration !== generation) return null;
    const member = result(await client.from('fhub_members').select('id,name,role').eq('id', memberId).eq('active', true).maybeSingle());
    if (requestGeneration !== generation) return null;
    if (!member) { clear(); return null; }
    clear(false);
    const current = { client, member, token, config, sharedAuth: config.sharedAuth };
    connection = current;
    if (!config.sharedAuth) client.auth.startAutoRefresh();
    const channel = client.channel('fhub-data');
    for (const table of tables) {
      for (const event of ['INSERT', 'UPDATE']) {
        const filter = table === 'fhub_notifications' ? `recipient=eq.${memberId}` : undefined;
        channel.on('postgres_changes', { schema: 'public', table, event, filter }, () => {
          if (connection === current) notify('data');
        });
      }
    }
    for (const event of ['INSERT','UPDATE']) {
      channel.on('postgres_changes',{schema:'public',table:'fhub_comms_wake',event,filter:`recipient=eq.${memberId}`}, ({new: payload})=>{
        if (connection!==current) return;
        notify({type:'comms',room:payload.room_id,reason:payload.reason});
        comms.alert(current,payload,()=>connection===current);
      });
    }
    channel.subscribe((status) => {
      if (connection === current) {
        realtime={state:status==='SUBSCRIBED'?'ok':'offline',checkedAt:new Date().toISOString()};
        notify(status === 'SUBSCRIBED' ? 'live' : 'offline');
      }
    });
    return member;
  }

  async function ensureAccess(client) {
    if (!result(await client.rpc('fhub_touch'))) {
      if(connection?.client===client) {
        clear();
        notify('denied');
      }
      throw new Error('Доступ к FHub отозван');
    }
  }

  async function snapshot(client) {
    await ensureAccess(client);
    const [entries, members, grants, activity, timeline, attachmentNames, notifications, unread, fileLimit, trash] = await Promise.all([
      listAll(client.from('fhub_entries').select('*').eq('removed', false).order('id')),
      listAll(client.from('fhub_members').select('*').order('id')),
      listAll(client.from('fhub_project_members').select('*').eq('active', true).order('project_id').order('member_id')),
      client.from('fhub_activity').select('id,project_id,entry_id,actor,event,created_at,detail').order('id', { ascending: false }).limit(50),
      listAll(client.from('fhub_activity').select('id,project_id,entry_id,actor,event,created_at,detail')
        .in('event', ['task_done', 'file_uploaded', 'file_restored']).order('id', { ascending: false })),
      listAll(client.from('fhub_versions').select('id,size_bytes,ready_at,version_no,fhub_entries!fhub_versions_entry_id_fkey(title)').eq('status', 'ready').order('id')),
      client.from('fhub_notifications').select('*').order('created_at', { ascending: false }).order('id').limit(100),
      client.from('fhub_notifications').select('id', { head: true, count: 'exact' }).is('read_at', null),
      client.rpc('fhub_file_limit'),
      listAll(client.from('fhub_entries').select('*').eq('removed', true).or('kind.eq.folder,and(kind.eq.file,attrs->>current_version.not.is.null)').order('id')),
    ]);
    result(unread);
    return { entries, members, grants, activity: result(activity), timeline, attachmentNames, trash,
      notifications: result(notifications), unread: unread.count, fileLimit: result(fileLimit) };

  }

  async function fileVersion(client, versionId) {
    return result(await client.from('fhub_versions').select('*,fhub_entries!fhub_versions_entry_id_fkey(title)').eq('id', id(versionId)).eq('status', 'ready').single());
  }

  const handlers = {
    snapshot,
    async entry(client, target) {
      return result(await client.from('fhub_entries').select('*').eq('id', id(target)).eq('removed', false).maybeSingle());
    },
    async search(client, query) {
      query=string(query,120).trim();
      if(query.length<2)return [];
      const now=Date.now();
      if(now-(searchLast.get(client)||0)<350)throw new Error('Подождите перед следующим поиском');
      searchLast.set(client,now);
      const [entries,messages]=await Promise.all([
        client.rpc('fhub_search',{query}).then(result),
        client.rpc('fhub_comms',{op:'search',args:{query:query.slice(0,100)}}).then(result).catch(()=>[]),
      ]);
      return entries.concat(messages.slice(0,20).map((item)=>({kind:'message',id:item.id,title:item.text.slice(0,120),room:item.room_id,seq:item.seq})));
    },
    async memoryRecord(client,target) {
      return result(await client.from('fhub_project_memory').select('id,project_id,title,body,kind,category,stale')
        .eq('id',id(target)).maybeSingle());
    },
    async readNotification(client, target) {
      return result(await client.rpc('fhub_mark_notifications', { target: id(target, true) }));
    },
    async restoreDeleted(client, value) {
      if (!Number.isSafeInteger(value.revision)) throw new Error('Некорректная ревизия файла');
      return result(await client.rpc('fhub_restore_deleted_file', { target: id(value.id), expected_revision: value.revision }));
    },
    async codexResult(client, value) {
      return result(await client.rpc('fhub_save_codex_result', { task: id(value.task), result: string(value.result, 30000) }));
    },
    async memberActivity(client, person) {
      return result(await client.from('fhub_activity').select('id,entry_id,project_id,actor,event,created_at,detail')
        .eq('actor', id(person)).order('id', { ascending: false }).limit(25));
    },
    async access(client) {
      const current = connection;
      if (!current || current.client !== client) return null;
      const member = result(await client.from('fhub_members').select('id,name,role').eq('id', current.member.id)
        .eq('active', true).maybeSingle());
      if (!member && current === connection) {
        clear();
        notify('denied');
      }
      return member;
    },
    async save(client, value) {
      const fields = value.attrs || {};
      if (typeof fields !== 'object' || Array.isArray(fields) || Buffer.byteLength(JSON.stringify(fields)) > 120000) {
        throw new Error('Недопустимые поля записи');
      }
      return result(await client.rpc('fhub_save_entry', {
        entry_kind: string(value.kind, 20),
        entry_project: id(value.project_id, true),
        entry_parent: id(value.parent_id, true),
        entry_title: string(value.title, 180),
        entry_body: string(value.body || '', 100000),
        entry_attrs: fields,
        entry_id: id(value.id, true),
        expected_revision: Number.isSafeInteger(value.revision) ? value.revision : null,
        remove_entry: value.removed === true,
      }));
    },
    async history(client, entry) {
      return listAll(client.from('fhub_activity').select('*').eq('entry_id', id(entry)).order('id', { ascending: false }));
    },
    async member(client, value) {
      return result(await client.rpc('fhub_set_member', {
        member_id: id(value.id), member_name: string(value.name, 100),
        member_role: string(value.role, 12), member_active: value.active === true,
      }));
    },
    async grant(client, value) {
      return result(await client.rpc('fhub_set_project_member', {
        target_project: id(value.project), target_member: id(value.member), granted: value.granted === true,
      }));
    },
    async versions(client, entry) {
      return listAll(client.from('fhub_versions').select('*').eq('entry_id', id(entry)).eq('status', 'ready').order('ready_at', { ascending: false }).order('id'));
    },
    async restore(client, version) {
      return result(await client.rpc('fhub_restore_file', { version_id: id(version) }));
    },
    async upload(client, value) {
      const name = filename(value.name);
      if (!(value.bytes instanceof Uint8Array) || value.bytes.byteLength > MAX_BYTES) throw new Error('Допустимый размер файла до 25 МиБ');
      const reservation = result(await client.rpc('fhub_reserve_file', {
        target_project: id(value.project), target_folder: id(value.folder, true),
        filename: name, bytes: value.bytes.byteLength, message: string(value.note || '', 2000),
      }));
      const transfer = id(value.transfer, true);
      const bytes = Buffer.from(value.bytes);
      let sent = 0;
      const progress = (phase) => {
        if (transfer && connection?.client === client) notify({ transfer, sent, total: bytes.length, phase });
      };
      progress('sending');
      const body = new ReadableStream({
        pull(controller) {
          if (sent === bytes.length) {
            controller.close();
            return;
          }
          const end = Math.min(sent + 256 * 1024, bytes.length);
          controller.enqueue(bytes.subarray(sent, end));
          sent = end;
          progress('sending');
        },
      });
      result(await client.storage.from('fhub-files').upload(reservation.object_key, body, {
        contentType: 'application/octet-stream',
        upsert: false,
        duplex: 'half',
      }));
      progress('finalizing');
      // A retry after a transient response can use the same staged version safely.
      const finish = () => client.rpc('fhub_finish_file', { version_id: reservation.id });
      let finalized = await finish();
      if (finalized.error && (!finalized.error.code || finalized.error.code === '57014')) finalized = await finish();
      return result(finalized);
    },
    async preview(client, versionId) {
      const version = await fileVersion(client, versionId);
      if (version.size_bytes > MAX_PREVIEW) return null;
      const blob = result(await client.storage.from('fhub-files').download(version.object_key));
      return preview(Buffer.from(await blob.arrayBuffer()), version.fhub_entries.title);
    },
    async download(client, input) {
      const transfer = id(typeof input === 'object' && input ? input.transfer : null, true);
      const version = await fileVersion(client, typeof input === 'string' ? input : input?.version);
      const name = filename(version.fhub_entries.title);
      const selected = await dialog.showSaveDialog(getWindow(), { title: 'Сохранить файл FHub', defaultPath: path.basename(name) });
      if (selected.canceled || !selected.filePath) return false;
      if (connection?.client !== client) throw new Error('Сеанс FHub завершён');
      const stream = result(await client.storage.from('fhub-files').download(version.object_key).asStream());
      const temp = await fs.mkdtemp(path.join(path.dirname(selected.filePath), '.fhub-'));
      const partial = path.join(temp, 'download');
      let sent = 0;
      let last = 0;
      try {
        await pipeline(Readable.fromWeb(stream), new Transform({
          transform(chunk, _encoding, callback) {
            sent += chunk.length;
            if (sent > version.size_bytes || connection?.client !== client) {
              callback(new Error('Полученный файл превышает ожидаемый размер или сеанс завершён'));
              return;
            }
            if (transfer && (Date.now() - last >= 100 || sent === version.size_bytes)) {
              last = Date.now();
              notify({ transfer, sent, total: version.size_bytes, phase: 'receiving' });
            }
            callback(null, chunk);
          },
        }), createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
        if (sent !== version.size_bytes || connection?.client !== client) throw new Error('Скачивание не завершилось');
        await fs.rename(partial, selected.filePath);
      } finally { await fs.rm(temp, { recursive: true, force: true }); }
      return true;
    },
  };

  ipcMain.handle('fhub:auth', (event, token) => {
    if (!trusted(event) || (token !== null && (typeof token !== 'string' || token.length > 8192))) {
      throw new Error('Недопустимый запрос FHub');
    }
    if (!token) {
      clear();
      return null;
    }
    const request = generation;
    const pending = serial.then(() => connect(token, request));
    serial = pending.catch(() => {});
    return pending;
  });

  ipcMain.handle('fhub:command', async (event, operation, value) => {
    if (!trusted(event) || (!['github','comms','runtime','intelligence','workState','diagnostics'].includes(operation) && !Object.hasOwn(handlers, operation)) || !connection) throw new Error('Нет доступа к FHub');
    const current = connection;
    const requestGeneration=generation;
    let output;
    try {
      if(operation==='workState') {
        if(typeof value?.live!=='boolean'||typeof value?.pending!=='boolean')throw new Error('Некорректное состояние Live');
        work={live:value.live,pending:value.live&&value.pending};
        return null;
      }
      if (operation==='runtime') output=await runtime.handle(current,value);
      else if (operation==='diagnostics') output=await diagnostics(current,work);
      else if (operation==='intelligence') output=await intelligence.handle(current,value);
      else if (operation==='comms') output=await comms.handle(current,value,event.senderFrame,()=>connection===current);
      else output = operation === 'github' ? await github(current, value, () => current === connection) : await handlers[operation](current.client, value);
    } catch (error) {
      if (current === connection && (['github','comms'].includes(operation) && Number.isInteger(error?.status) || operation==='intelligence')) {
        return { [operation+'Failure']: { status: error.status, message: error.message } };
      }
      throw error;
    }
    if (requestGeneration!==generation || (!connection || (current!==connection &&
        (operation!=='intelligence'||connection.member.id!==current.member.id||connection.config.url!==current.config.url)))) {
      throw new Error('Сеанс FHub завершён');
    }
    return output;
  });

  return { clear, activity:()=>({fhub:Boolean(connection),...work,runtime:runtime.activity(),stopRuntime:runtime.shutdown}), allowMedia:comms.allowMedia, checkMedia:comms.checkMedia, checkDisplay:comms.checkDisplay, fullscreen:comms.fullscreen, share:comms.share };
}

module.exports = { registerFHub, filename, preview };
