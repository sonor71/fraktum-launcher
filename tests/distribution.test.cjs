'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const { games, readPublicRelease, readNotes } = require('../distribution/catalog.cjs');
const { createGameManager } = require('../distribution/manager.cjs');
const { downloadArchive } = require('../distribution/download.cjs');
const { extractArchive, validPath } = require('../distribution/archive.cjs');
const { developerBuilds, visibleDeveloperBuilds } = require('../distribution/developer.cjs');

const game = games.cards;
const hash = data => createHash('sha256').update(data).digest('hex');
const zip = Buffer.from('UEsDBBQAAAAAAJ0BjF2z+omKDAAAAAwAAAAKAAAAaW5kZXguaHRtbDxoMT5UQ0c8L2gxPlBLAQIUAxQAAAAAAJ0BjF2z+omKDAAAAAwAAAAKAAAAAAAAAAAAAACAAQAAAABpbmRleC5odG1sUEsFBgAAAAABAAEAOAAAADQAAAAAAA==', 'base64');
const newZip = Buffer.from('UEsDBBQAAAAAAJ0BjF3x4PQHDAAAAAwAAAAKAAAAaW5kZXguaHRtbDxoMT5ORVc8L2gxPlBLAQIUAxQAAAAAAJ0BjF3x4PQHDAAAAAwAAAAKAAAAAAAAAAAAAACAAQAAAABpbmRleC5odG1sUEsFBgAAAAABAAEAOAAAADQAAAAAAA==', 'base64');
const makeRelease = (version, bytes = zip, fields = {}) => ({
  tag_name: 'game-v' + version, assets: [{ name: `fraktum-game-v${version}.zip`, size: bytes.length, digest: 'sha256:' + hash(bytes),
    browser_download_url: `https://github.com/${game.repository}/releases/download/game-v${version}/fraktum-game-v${version}.zip` }], ...fields,
});

test('public registry pins the source and rejects drafts, pre-releases and archives without digests', () => {
  assert.ok(readPublicRelease(makeRelease('0.1.60'), game));
  assert.equal(readPublicRelease(makeRelease('0.1.60', zip, { draft: true }), game), null);
  assert.equal(readPublicRelease(makeRelease('0.1.60', zip, { prerelease: true }), game), null);
  const hostile = makeRelease('0.1.60');
  hostile.assets[0].browser_download_url = hostile.assets[0].browser_download_url.replace('Fraktum-tcg-alfa', 'fraktum-tcg');
  assert.equal(readPublicRelease(hostile, game), null);
  const version = readPublicRelease(makeRelease('0.1.60'), game);
  assert.throws(() => readNotes({ schema: 1, game: game.id, version: version.version, archive: { sha256: 'wrong', size: zip.length } }, version, game));
});

test('download verifies digest and bytes and blocks redirect to another origin', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tcg-dl-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const record = readPublicRelease(makeRelease('0.1.60'), game);
  const opts = { signal: new AbortController().signal, report() {}, fetcher: async () => new Response(zip) };
  await downloadArchive(record, path.join(dir,'good'), opts);
  assert.deepEqual(await fs.readFile(path.join(dir,'good')), zip);
  await assert.rejects(downloadArchive({ ...record, sha256: '0'.repeat(64) }, path.join(dir,'bad'), opts), /контрольная сумма/i);
  await assert.rejects(downloadArchive(record, path.join(dir,'redirect'),
    { ...opts, fetcher: async () => Response.redirect('https://example.net/archive') }), /недопустимый адрес/);
  const partial = path.join(dir, 'part');
  await fs.writeFile(partial, zip.subarray(0, 20));
  await downloadArchive(record, partial, { ...opts, resume: true, fetcher: async (_url, init) => {
    assert.equal(init.headers.Range, 'bytes=20-');
    return new Response(zip.subarray(20), { status: 206, headers: { 'Content-Range': `bytes 20-${zip.length - 1}/${zip.length}` } });
  } });
  assert.deepEqual(await fs.readFile(partial), zip);
  await fs.writeFile(partial, zip.subarray(0, 20));
  await downloadArchive(record, partial, { ...opts, resume: true });
  assert.deepEqual(await fs.readFile(partial), zip, 'full responses restart the temporary archive');
});

test('install and update leave the previous version intact after failed staging and allow rollback', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tcg-install-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const states = [];
  let latest = makeRelease('0.1.60');
  let interrupted = false;
  const manager = createGameManager({ game, userDir: dir, defaultRoot: path.join(dir, 'builds'), legacy: () => null,
    emit: (_, state) => states.push(state.state), json: async () => [latest],
    download: async (record, file) => {
      if (interrupted) throw new Error('offline');
      await fs.writeFile(file, record.version === '0.1.60' ? zip : newZip);
    } });
  assert.equal((await manager.status(true)).installed, false);
  await manager.install();
  const first = await manager.launchPath();
  assert.equal(first.version, '0.1.60');
  assert.match(await fs.readFile(path.join(first.dir, 'index.html'), 'utf8'), /TCG/);
  latest = makeRelease('0.1.61', newZip);
  assert.equal((await manager.status(true, true)).installed, true);
  interrupted = true;
  await assert.rejects(manager.install({ version: '0.1.61' }), /offline/);
  assert.equal((await manager.launchPath()).version, '0.1.60');
  interrupted = false;
  await manager.install({ version: '0.1.61' });
  await manager.verify();
  assert.equal((await manager.launchPath()).version, '0.1.61');
  await manager.rollback();
  assert.equal((await manager.launchPath()).version, '0.1.60');
  assert(states.includes('verifying'));
  await manager.remove();
  assert.equal((await manager.status()).installed, false);
});

test('archive paths exclude traversal, workstation files and reserved Windows names', () => {
  for (const name of ['../run.js','C:/run.js','dir\\file','dir/NUL.txt','file:stream','dir/.env','node_modules/a','../index.html']) assert(!validPath(name));
  assert(validPath('assets/game-022.js'));
  assert.equal(typeof extractArchive, 'function');
});

test('developer reads require an authenticated project scope before accessing private storage', async () => {
  const project = 'f9000000-0000-4000-8000-000000000001';
  let reads = 0;
  const connection = { config: { url: 'https://example.org' }, client: {
    rpc: async () => ({ data: false }), storage: { from: () => ({ download: async () => {
      reads++;
      return { data: new Blob([JSON.stringify({ schema: 1, runs: [{id:'123', sha:'a'.repeat(40),
        branch:'main', result:'success', builtAt:'2026-12-10', archive:{size:20,unpacked:20,sha256:'a'.repeat(64)} }] })]) };
    } }) },
  } };
  await assert.rejects(developerBuilds(connection, project), /недоступен/);
  assert.equal(reads, 0);
  connection.client.rpc = async () => ({ data: true });
  const result = await developerBuilds(connection, project);
  assert.equal(visibleDeveloperBuilds(result)[0].resolveDownload, undefined);
  assert.equal(result[0].version, 'dev-123');
});
