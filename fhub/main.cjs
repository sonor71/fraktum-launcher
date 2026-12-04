'use strict';

const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');
const fs = require('node:fs/promises');
const { fileURLToPath } = require('node:url');
const path = require('node:path');
const { readFHubConfig } = require('./config.cjs');

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_PREVIEW = 5 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const tables = ['fhub_entries', 'fhub_members', 'fhub_project_members'];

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
  if (response.error) throw new Error(response.error.message);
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

function registerFHub({ ipcMain, dialog, getWindow, getConfig, launcherFile }) {
  let connection;
  let generation = 0;
  let serial = Promise.resolve();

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
    const previous = connection;
    connection = undefined;
    if (previous) {
      void previous.client.removeAllChannels().catch(() => {});
      previous.client.auth.stopAutoRefresh();
    }
  }

  async function connect(token, requestGeneration) {
    if (requestGeneration !== generation) return null;
    if (!token) return null;
    const config = readFHubConfig(getConfig().fhub);
    if (!config) return null;
    if (connection?.token === token) return connection.member;
    clear(false);

    const response = await fetch(`${config.url}/functions/v1/fhub-session`, {
      method: 'POST',
      headers: { apikey: config.key, 'X-FHub-Launcher-Token': token },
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
    const memberId = id(identity.id);
    const client = createClient(config.url, config.key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      realtime: { transport: WebSocket },
      global: { fetch: (url, opts = {}) => fetch(url, {
        ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
        redirect: 'error',
      }) },
    });
    const data = result(await client.auth.verifyOtp({ token_hash: string(identity.token_hash, 256), type: 'magiclink' }));
    if (data.user?.id !== memberId || requestGeneration !== generation) return null;
    const member = result(await client.from('fhub_members').select('id,name,role').eq('id', memberId).eq('active', true).maybeSingle());
    if (!member || requestGeneration !== generation) return null;
    clear(false);
    const current = { client, member, token };
    connection = current;
    client.auth.startAutoRefresh();
    const channel = client.channel('fhub-data');
    for (const table of tables) {
      for (const event of ['INSERT', 'UPDATE']) {
        channel.on('postgres_changes', { schema: 'public', table, event }, () => {
          if (connection === current) notify('data');
        });
      }
    }
    channel.subscribe((status) => {
      if (connection === current) notify(status === 'SUBSCRIBED' ? 'live' : 'offline');
    });
    return member;
  }

  async function ensureAccess(client) {
    if (!result(await client.rpc('fhub_touch'))) {
      clear();
      notify('denied');
      throw new Error('Доступ к FHub отозван');
    }
  }

  async function snapshot(client) {
    await ensureAccess(client);
    const [entries, members, grants, activity, timeline, attachmentNames] = await Promise.all([
      listAll(client.from('fhub_entries').select('*').eq('removed', false).order('id')),
      listAll(client.from('fhub_members').select('*').order('id')),
      listAll(client.from('fhub_project_members').select('*').eq('active', true).order('project_id').order('member_id')),
      client.from('fhub_activity').select('id,project_id,entry_id,actor,event,created_at,detail').order('id', { ascending: false }).limit(50),
      client.from('fhub_activity').select('id,project_id,entry_id,actor,event,created_at,detail')
        .in('event', ['task_done', 'file_uploaded', 'file_restored']).order('id', { ascending: false }).limit(100),
      listAll(client.from('fhub_versions').select('id,fhub_entries!fhub_versions_entry_id_fkey(title)').eq('status', 'ready').order('id')),
    ]);
    return { entries, members, grants, activity: result(activity), timeline: result(timeline), attachmentNames };
  }

  async function fileVersion(client, versionId) {
    return result(await client.from('fhub_versions').select('*,fhub_entries!fhub_versions_entry_id_fkey(title)').eq('id', id(versionId)).eq('status', 'ready').single());
  }

  const handlers = {
    snapshot,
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
      result(await client.storage.from('fhub-files').upload(reservation.object_key, Buffer.from(value.bytes), {
        contentType: 'application/octet-stream',
        upsert: false,
      }));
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
    async download(client, versionId) {
      const version = await fileVersion(client, versionId);
      const name = filename(version.fhub_entries.title);
      const selected = await dialog.showSaveDialog(getWindow(), { title: 'Сохранить файл FHub', defaultPath: path.basename(name) });
      if (selected.canceled || !selected.filePath) return false;
      const blob = result(await client.storage.from('fhub-files').download(version.object_key));
      await fs.writeFile(selected.filePath, Buffer.from(await blob.arrayBuffer()));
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
    if (!trusted(event) || !Object.hasOwn(handlers, operation) || !connection) throw new Error('Нет доступа к FHub');
    const current = connection;
    const output = await handlers[operation](current.client, value);
    if (current !== connection) throw new Error('Сеанс FHub завершён');
    return output;
  });

  return { clear };
}

module.exports = { registerFHub, filename, preview };
