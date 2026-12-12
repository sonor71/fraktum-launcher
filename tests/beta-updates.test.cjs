'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { betaInterval, startBetaUpdates } = require('../fhub/beta-updates.cjs');

const wait = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, { validateInstall = async () => {}, failDownload = false } = {}) {
  const updater = new EventEmitter();
  const statuses = [], errors = [], answers = [];
  let downloads = 0, installs = 0;
  const release = { version: '1.5.1', releaseName: 'Новый выпуск',
    releaseDate: '2026-12-11T00:00:00Z', releaseNotes: '<p>Исправления</p>', files: [{ url: 'setup.exe', size: 400 }] };
  updater.checkForUpdates = async () => updater.emit('update-available', release);
  updater.downloadUpdate = async () => {
    downloads++;
    updater.emit('download-progress', { percent: 42, transferred: 168, total: 400, bytesPerSecond: 100 });
    if (failDownload) throw new Error('offline');
    updater.emit('update-downloaded', release);
  };
  updater.quitAndInstall = (...options) => { assert.deepEqual(options, [false, true]); installs++; };
  const controls = startBetaUpdates(updater, {
    notify: status => statuses.push(status), confirm: async () => answers.shift(), progress() {},
    validateInstall, report: error => errors.push(error.message),
  });
  t.after(() => controls.dispose());
  return { updater, statuses, errors, answers, controls, counts: () => [downloads, installs] };
}

test('launch checks in the background, exposes publication metadata, and respects Later', async t => {
  const f = fixture(t);
  await wait();
  assert.equal(betaInterval, 900000);
  assert.equal(f.updater.channel, 'public-beta');
  assert.equal(f.updater.allowDowngrade, false);
  assert.equal(f.updater.autoDownload, false);
  assert.equal(f.updater.autoInstallOnAppQuit, false);
  assert.deepEqual(f.statuses.at(-1), { title: 'Новый выпуск', state: 'available', version: '1.5.1',
    notes: 'Исправления', size: 400, releasedAt: '2026-12-11T00:00:00Z' });
  f.controls.defer();
  assert.equal(f.statuses.at(-1).state, 'deferred');
  assert.deepEqual(f.counts(), [0,0]);
  await f.controls.check();
  await f.controls.download();
  await wait();
  assert.equal(f.statuses.find(item => item.percent === 42).bytesPerSecond, 100);
  assert.deepEqual(f.counts(), [1,0]);
  f.answers.push(true);
  await f.controls.install();
  await f.controls.install();
  assert.deepEqual(f.counts(), [1,1]);
});

test('install refuses an untrusted cached download and keeps the existing app on interruption', async t => {
  const untrusted = fixture(t, { validateInstall: async () => { throw new Error('Untrusted installer'); } });
  await wait();
  untrusted.answers.push(true);
  await untrusted.controls.download();
  await wait();
  assert.deepEqual(untrusted.counts(), [1,0]);
  assert.deepEqual(untrusted.errors, ['Untrusted installer']);

  const interrupted = fixture(t, { failDownload: true });
  await wait();
  await interrupted.controls.download();
  assert.deepEqual(interrupted.counts(), [1,0]);
  assert.equal(interrupted.statuses.at(-1).state, 'error');
  assert.deepEqual(interrupted.errors, ['offline']);
});

test('Public Beta rejects a broken SHA-512 before consulting Windows trust', async () => {
  const { verifyBetaDownload } = require('../fhub/beta-signature.cjs');
  await assert.rejects(verifyBetaDownload({
    downloadedFile: __filename,
    files: [{ url: 'Fraktum-Launcher-Setup-1.5.0.exe', sha512: 'A'.repeat(86) + '==' }],
  }, 'CN=Fraktum Studio'), /Контрольная сумма установщика не совпадает/);
});
