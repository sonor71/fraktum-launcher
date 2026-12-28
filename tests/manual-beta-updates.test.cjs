'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { latestManualBeta, startManualBetaUpdates } = require('../fhub/manual-beta-updates.cjs');

function release(version, { draft = false, foreign = false } = {}) {
  const tag = 'launcher-' + version + '-beta';
  const file = 'Fraktum-Launcher-Setup-' + version + '.exe';
  return { tag_name: tag, draft, prerelease: true, name: 'Public Beta', assets: [{
    name: file, state: 'uploaded', size: 10,
    browser_download_url: 'https://' + (foreign ? 'example.test' : 'github.com') +
      '/sonor71/fraktum-launcher/releases/download/' + tag + '/' + file,
  }] };
}

test('chooses the newest public beta with an official installer', () => {
  const releases = [release('1.5.9'), release('1.5.10'), release('2.0.0', { draft: true }),
    release('3.0.0', { foreign: true }), { tag_name: '1.5.1', draft: false, assets: [] }];
  assert.equal(latestManualBeta(releases).version, '1.5.10');
  assert.throws(() => latestManualBeta([release('1.5.1', { foreign: true })]), /No downloadable/);
});

test('checks on startup and manually, only opens the official installer after a request', async t => {
  const states = [];
  const opens = [];
  let latest = release('1.5.0');
  let calls = 0;
  const client = startManualBetaUpdates({
    currentVersion: '1.5.1',
    request: async (url, init) => {
      assert.equal(new URL(url).pathname, '/repos/sonor71/fraktum-launcher/releases');
      assert.equal(init.redirect, 'error');
      calls++;
      return Response.json([latest]);
    },
    notify: status => states.push(status),
    open: url => opens.push(url),
    report: t.mock.fn(),
  });
  t.after(client.dispose);
  await client.check();
  assert.equal(calls, 1);
  assert.deepEqual(states.map(s => s.state), ['checking', 'none']);
  await client.download();
  assert.deepEqual(opens, []);
  latest = release('1.5.2');
  await client.check();
  assert.equal(calls, 2);
  assert.deepEqual([states.at(-1).state, states.at(-1).version, states.at(-1).manual], ['available', '1.5.2', true]);
  assert.deepEqual(opens, []);
  await client.download();
  assert.deepEqual(opens, [latest.assets[0].browser_download_url]);
});

test('reports feed errors and allows retry', async t => {
  let status;
  let response = new Response('', { status: 429 });
  const client = startManualBetaUpdates({
    currentVersion: '1.5.1', request: async () => response, notify: value => { status = value; },
    open: () => assert.fail('Unexpected download'), report: t.mock.fn(),
  });
  t.after(client.dispose);
  await client.check();
  assert.equal(status.state, 'error');
  response = Response.json([release('1.5.1')]);
  await client.check();
  assert.equal(status.state, 'none');
});
