'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { compareVersion, maxArchive, readNotes, readPublicRelease } = require('./catalog.cjs');
const { downloadArchive, remoteJson } = require('./download.cjs');
const { extractArchive, verifyFiles } = require('./archive.cjs');

const stateName = 'distribution.json';
const managedBuild = /^build-[0-9a-f-]{36}$/;
const ttl = 120000;

function createGameManager({ game, userDir, defaultRoot, legacy, emit, getDeveloperBuilds = async () => [],
  json = remoteJson, download = downloadArchive, extract = extractArchive, fileSystem = fs }) {
  const statePath = path.join(userDir, game.id + '-' + stateName);
  let currentOperation;
  let catalog;
  let checking;
  let checkedAt = 0;
  let status = { state: 'idle' };
  let transfer;

  async function state() {
    try {
      const data = JSON.parse(await fileSystem.readFile(statePath, 'utf8'));
      return { installations: [], ...data };
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Не удалось прочитать состояние установки игры');
      return { installations: [] };
    }
  }

  async function store(data) {
    await fileSystem.mkdir(userDir, { recursive: true });
    const temp = statePath + '.' + randomUUID();
    try {
      await fileSystem.writeFile(temp, JSON.stringify(data), { flag: 'wx' });
      await fileSystem.rename(temp, statePath);
    } finally { await fileSystem.rm(temp, { force: true }); }
  }

  function buildPath(record) {
    if (!record || !path.isAbsolute(record.root) || !managedBuild.test(record.name)) throw new Error('Некорректная запись установки');
    return path.join(record.root, record.name);
  }

  async function selected(data, project) {
    const active = project ? data.developerActive?.[project] : data.active;
    const record = data.installations.find(item => item.name === active);
    if (record) {
      const dir = buildPath(record);
      try { await fileSystem.access(path.join(dir, game.entry)); }
      catch { return null; }
      return { ...record, dir };
    }
    return !project && !data.hideLegacy ? legacy() : null;
  }

  function activate(data, build) {
    return build.project ? { ...data, developerActive: { ...data.developerActive, [build.project]: build.name } }
      : { ...data, active: build.name, hideLegacy: false };
  }

  function listPublic(force = false) {
    if (!force && catalog && Date.now() - checkedAt < ttl) return Promise.resolve(catalog);
    checking ||= (async () => {
      const releases = await json('https://api.github.com/repos/' + game.repository + '/releases?per_page=15');
      const records = releases.map(release => readPublicRelease(release, game)).filter(Boolean)
        .sort((a, b) => compareVersion(b.version, a.version)).slice(0, 7);
      await Promise.all(records.map(async (record, index) => {
        if (!record.manifest) return;
        try {
          const metadata = await json(record.manifest.url, { limit: 65536, digest: record.manifest.sha256 });
          records[index] = readNotes(metadata, record, game);
        } catch (error) {
          records[index].metadataError = 'Манифест этого выпуска недоступен или повреждён';
        }
      }));
      catalog = records;
      checkedAt = Date.now();
      return records;
    })().finally(() => { checking = null; });
    return checking;
  }

  function update(payload) {
    status = payload;
    emit('game:status', payload);
  }

  function run(action, work) {
    if (currentOperation) throw new Error('Дождитесь завершения операции с игрой');
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => work(controller.signal)).catch(error => {
      const message = controller.signal.aborted ? 'Операция отменена' : error.message;
      update({ state: 'error', error: message });
      throw new Error(message);
    }).finally(() => { currentOperation = null; });
    currentOperation = { action, promise, controller };
    return promise;
  }

  async function transferArchive(record, archive, signal) {
    const controls = transfer = { paused: false, wake: undefined, attempt: undefined };
    const wake = () => controls.wake?.();
    signal.addEventListener('abort', wake);
    let resume = false;
    try {
      for (;;) {
        signal.throwIfAborted();
        controls.attempt = new AbortController();
        update({ state: 'downloading', version: record.version });
        try {
          const source = record.resolveDownload ? { ...record, ...await record.resolveDownload() } : record;
          await download(source, archive, { resume, signal: AbortSignal.any([signal, controls.attempt.signal, AbortSignal.timeout(30 * 60000)]),
            allowed: source.allowDownload, report: progress => emit('game:progress', progress) });
          return;
        } catch (error) {
          if (!controls.paused || signal.aborted) throw error;
          update({ state: 'paused', version: record.version });
          await new Promise(resolve => { controls.wake = resolve; if (signal.aborted) resolve(); });
          controls.paused = false;
          controls.wake = undefined;
          resume = true;
        }
      }
    } finally { transfer = null; signal.removeEventListener('abort', wake); }
  }

  async function install({ version, developerProject, repair = false } = {}) {
    return run('install', async signal => {
      update({ state: 'checking' });
      const data = await state();
      const list = developerProject ? (await getDeveloperBuilds(developerProject)).filter(item => item.result === 'success') : await listPublic();
      const record = version ? list.find(item => item.version === version) : list[0];
      if (!record) throw new Error('Подходящая проверенная сборка пока недоступна');
      if (record.metadataError) throw new Error(record.metadataError);
      signal.throwIfAborted();
      const existing = data.installations.find(item => item.sha256 === record.sha256 && item.project === developerProject &&
        item.channel === record.channel);
      if (existing && !repair) {
        try {
          await verifyFiles(buildPath(existing), existing.inventory);
          signal.throwIfAborted();
          await store(activate(data, existing));
          update({ state: 'ready', version: existing.version });
          return { ok: true, version: existing.version, cached: true };
        } catch { signal.throwIfAborted(); /* Redownload damaged files. */ }
      }
      const root = data.root || defaultRoot;
      await fileSystem.mkdir(root, { recursive: true });
      const reserve = 32 * 1024 * 1024;
      async function availableBytes() {
        const { bsize, bavail } = await fileSystem.statfs(root, { bigint: true });
        return Number(bsize * bavail);
      }
      if (await availableBytes() < (record.unpacked || 0) + record.size + reserve) throw new Error('Недостаточно места для скачивания и распаковки игры');
      const staging = await fileSystem.mkdtemp(path.join(root, '.staging-'));
      const dir = path.join(staging, 'payload');
      const archive = path.join(staging, 'game.zip');
      let installed;
      try {
        await fileSystem.mkdir(dir);
        await transferArchive(record, archive, signal);
        update({ state: 'extracting', version: record.version });
        const space = await availableBytes() - reserve;
        if (space <= 0 || (record.unpacked && space < record.unpacked)) throw new Error('Недостаточно места для распаковки игры');
        const inventory = await extract(archive, dir, { maxBytes: Math.min(space, record.unpacked || 4 * maxArchive), signal, entry: game.entry });
        signal.throwIfAborted();
        const build = { name: 'build-' + randomUUID(), root, version: record.version, tag: record.tag, project: developerProject,
          channel: record.channel, sha256: record.sha256, inventory, installedAt: new Date().toISOString() };
        installed = buildPath(build);
        await fileSystem.rename(dir, installed);
        if (developerProject && !(await getDeveloperBuilds(developerProject)).some(item => item.sha256 === build.sha256)) {
          throw new Error('Доступ к закрытой сборке отозван');
        }
        signal.throwIfAborted();
        await store(activate({ ...data, installations: [build, ...data.installations] }, build));
        installed = null;
        update({ state: 'ready', version: build.version });
        return { ok: true, version: build.version };
      } finally {
        if (installed) await fileSystem.rm(installed, { recursive: true, force: true });
        await fileSystem.rm(staging, { recursive: true, force: true });
      }
    });
  }

  return {
    install,
    cancel() { currentOperation?.controller.abort(); },
    pause() {
      if (!transfer || transfer.paused) return false;
      transfer.paused = true;
      transfer.attempt.abort();
      return true;
    },
    resume() {
      if (!transfer?.wake) return false;
      transfer.wake();
      return true;
    },
    async status(checkLatest, force = false) {
      const data = await state();
      const local = await selected(data);
      let releases = catalog || [];
      let latestError;
      try { if (checkLatest) releases = await listPublic(force); }
      catch (error) { latestError = error.message; }
      const latest = releases[0];
      return { installed: Boolean(local), version: local?.version || null, latestVersion: latest?.version || null,
        latestSize: latest?.size || 0, latestPublishedAt: latest?.publishedAt || null,
        updateAvailable: Boolean(local && local.channel !== 'developer' && latest &&
          (!local.version || !/^(?:game-v)?\d+\.\d+\.\d+$/.test(local.version) || compareVersion(latest.version, local.version) > 0)),
        latestError, busy: Boolean(currentOperation), state: status.state, root: data.root || defaultRoot,
        canRollback: data.installations.some(item => item.name !== data.active && item.channel === 'public-beta') ||
          Boolean(local && !local.legacy && legacy()),
        releases: releases.map(({ version, title, size, publishedAt, notes }) => ({ version, title, size, publishedAt, notes })) };
    },
    setRoot(root) {
      return run('location', async () => {
        if (!path.isAbsolute(root)) throw new Error('Выберите папку установки');
        await store({ ...await state(), root: path.join(root, 'Fraktum Games', game.id) });
        update({ state: 'idle' });
      });
    },
    verify() {
      return run('verify', async () => {
        const local = await selected(await state());
        if (!local?.inventory) throw new Error('Для этой версии нужен повторный импорт сборки');
        update({ state: 'verifying', version: local.version });
        await verifyFiles(local.dir, local.inventory);
        update({ state: 'ready', version: local.version });
        return { ok: true };
      });
    },
    rollback() {
      return run('rollback', async () => {
        const data = await state();
        for (const other of data.installations.filter(item => item.name !== data.active && item.channel === 'public-beta')) {
          try { await verifyFiles(buildPath(other), other.inventory); }
          catch { continue; }
          await store({ ...data, active: other.name });
          update({ state: 'ready', version: other.version });
          return { ok: true };
        }
        if (!data.active || !legacy()) throw new Error('Предыдущая исправная сборка не найдена');
        await store({ ...data, active: null, hideLegacy: false });
        update({ state: 'ready', version: legacy().version });
        return { ok: true };
      });
    },
    remove() {
      return run('remove', async () => {
        const data = await state();
        const kept = data.installations.filter(record => record.channel === 'developer');
        await store({ ...data, active: null, installations: kept, hideLegacy: true });
        for (const record of data.installations.filter(record => record.channel === 'public-beta')) {
          await fileSystem.rm(buildPath(record), { recursive: true, force: true });
        }
        update({ state: 'idle' });
        return { ok: true };
      });
    },
    async launchPath(project, checkDeveloper) {
      const record = await selected(await state(), project);
      if (!record) throw new Error('Сначала установите игру');
      if (record.channel === 'developer') await checkDeveloper(record);
      return record;
    },
  };
}

module.exports = { createGameManager };
