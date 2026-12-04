'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { readFHubConfig } = require('../fhub/config.cjs');
const { filename, preview } = require('../fhub/main.cjs');

const config = { url: 'https://hub.example.org', publishableKey: 'sb_publishable_for_test' };

test('FHub accepts a configured public key and URL, with local loopback for development', () => {
  assert.deepEqual(readFHubConfig(config, {}), { url: config.url, key: config.publishableKey });
  assert.equal(readFHubConfig({}, {}), null);
});

test('FHub environment configuration rejects unsafe URL and secrets', () => {
  assert.equal(readFHubConfig(config, { FHUB_SUPABASE_URL: 'http://127.0.0.1:54321' }).url, 'http://127.0.0.1:54321');
  for (const url of ['http://example.org', 'file:///server', 'https://user:pass@server', 'https://server/?token=0']) {
    assert.throws(() => readFHubConfig({ ...config, url }, {}));
  }
  assert.throws(() => readFHubConfig({ ...config, publishableKey: 'sb_secret_for_test' }, {}));
  const servicePayload = Buffer.from('{"role":"service_role"}').toString('base64url');
  assert.throws(() => readFHubConfig({ ...config, publishableKey: `header.${servicePayload}.signature` }, {}));
});

test('File names remain within a single portable path component', () => {
  for (const name of ['', '.', '..', '../file', '..\\file', 'file/name', 'file:stream', 'CON.txt', 'LPT²', 'trailing.', 'x\n']) {
    assert.throws(() => filename(name), name);
  }
  assert.equal(filename('Спрайт 12.png'), 'Спрайт 12.png');
});

test('Preview handles safe image formats and treats markup as source text', () => {
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  assert.equal(preview(png, 'texture.png').mime, 'image/png');
  assert.deepEqual(preview(Buffer.from('<html><body>Source</body></html>'), 'source.html'),
    { text: '<html><body>Source</body></html>' });
  assert.equal(preview(Buffer.from([0x50, 0x4b, 0, 0xff]), 'data.zip'), null);
});

test('Launcher CSP authorizes the checked-in inline script via its exact hash', () => {
  const page = fs.readFileSync(require.resolve('../index.html'), 'utf8');
  const source = page.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\r\n?/g, '\n');
  const hash = createHash('sha256').update(source).digest('base64');
  assert.match(page.match(/script-src[^;]+/)[0], new RegExp(hash.replace(/[+]/g, '\\+')));
  assert.ok(!page.match(/script-src[^;]+/)[0].includes('unsafe-inline'));
});

test('Project progress and filters are derived from persisted task state', async () => {
  const { progress, visibleTasks, projectContext } = await import('../fhub/domain.mjs');
  const entries = [
    { kind: 'task', project_id: 'p1', title: 'Review', body: 'Review work', attrs: { assignee: 'u1', status: 'done', priority: 'high' } },
    { kind: 'task', project_id: 'p1', title: 'Finish', body: '', attrs: { assignee: 'u2', status: 'working', priority: 'normal' } },
    { kind: 'task', project_id: 'p2', title: 'Private project task', body: '', attrs: { status: 'done', priority: 'high' } },
  ];
  assert.equal(progress([], () => true), null);
  const scope = visibleTasks(entries, { project: 'p1' });
  assert.equal(progress(scope, (item) => item.attrs.status === 'done'), 50);
  assert.deepEqual(visibleTasks(entries, { project: 'p1', member: 'u1', status: 'done', priority: 'high' }), [entries[0]]);
  const context = projectContext({ id: 'p1', title: 'Test', attrs: { status: 'active', version: '0.1' } }, entries);
  assert.ok(context.includes('Review work'));
  assert.ok(!context.includes('Private project task'));
});

test('Configured Auth, Storage and Realtime routes stay on the selected services', () => {
  const { serviceUrl } = require('../fhub/config.cjs');
  const routed = readFHubConfig(config, {
    FHUB_SUPABASE_AUTH_URL: 'https://auth.example.org/auth/v1',
    FHUB_SUPABASE_STORAGE_URL: 'https://store.example.org/storage/v1',
    FHUB_SUPABASE_REALTIME_URL: 'https://events.example.org/realtime/v1',
  });
  assert.equal(serviceUrl('https://hub.example.org/auth/v1/token?grant_type=refresh_token', routed, 'auth'),
    'https://auth.example.org/auth/v1/token?grant_type=refresh_token');
  assert.equal(serviceUrl('wss://hub.example.org/realtime/v1/websocket?vsn=1.0.0', routed, 'realtime'),
    'wss://events.example.org/realtime/v1/websocket?vsn=1.0.0');
  assert.equal(serviceUrl('https://elsewhere.example.org/auth/v1/token', routed, 'auth'),
    'https://elsewhere.example.org/auth/v1/token');
  assert.throws(() => readFHubConfig({ ...config, storageUrl: 'https://store.example.org?token=0' }, {}));
});

test('Kanban filters overdue and archived tasks and detects dependent blockers', async () => {
  const { visibleTasks, blockers } = await import('../fhub/domain.mjs');
  const task = { id: 'a', kind: 'task', project_id: 'p', title: 'Review', attrs: {
    status: 'working', priority: 'urgent', assignee: 'me', due: '2026-12-01', dependencies: ['b', 'missing'],
  } };
  const predecessor = { id: 'b', kind: 'task', project_id: 'p', title: 'Plan', attrs: { status: 'done', archived: true } };
  const data = [task, predecessor];
  assert.deepEqual(visibleTasks(data, { project: '*', overdue: true, query: 'review', member: 'me' }, new Date(2026, 11, 4)), [task]);
  assert.deepEqual(visibleTasks(data, { archived: true }), [predecessor]);
  assert.deepEqual(blockers(task, data), ['Связанная задача недоступна']);
});

test('Codex preview and copied output omit recognizable credentials and unselected sections', async () => {
  const { taskContext, redactContext } = await import('../fhub/collaboration.mjs');
  const marker = 'credential-that-should-be-hidden';
  const text = taskContext({
    task: { title: 'Task', body: `Do the work\nПароль: ${marker}` },
    project: 'Unchecked confidential paragraph',
    model: 'Reasoner',
    files: `https://user:${marker}@example.org/file?token=${marker}`,
  }, new Set(['task', 'model', 'files']), 'normal');
  assert(text.includes('Do the work'));
  assert(text.includes('Reasoner'));
  assert(!text.includes(marker));
  assert(!text.includes('Unchecked confidential'));
  assert(!redactContext('{"database_password":"token-in-json"}').includes('token-in-json'));
  assert(!redactContext('-----BEGIN PRIVATE KEY-----\nkey material\n-----END PRIVATE KEY-----').includes('key material'));
});


test('FHub defaults to existing Launcher Auth and forbids shared-token service overrides', () => {
  const { resolveFHubConfig } = require('../fhub/config.cjs');
  const { SUPABASE_URL } = require('../fhub/launcher-auth.cjs');
  const defaultConfig = resolveFHubConfig(undefined, {});
  assert.equal(defaultConfig.url, SUPABASE_URL);
  assert.equal(defaultConfig.sharedAuth, true);
  assert.equal(resolveFHubConfig(config, {}).sharedAuth, false);
  assert.throws(() => resolveFHubConfig({ url: SUPABASE_URL, publishableKey: defaultConfig.key,
    storageUrl: 'https://other.example.org/storage/v1' }, {}));
});

test('FHub restores only a known section and available project for the same account', async () => {
  const { restoreNavigation, saveNavigation } = await import('../fhub/preferences.mjs');
  const storage = new Map();
  storage.setItem = storage.set.bind(storage);
  storage.getItem = storage.get.bind(storage);
  const sections = ['overview', 'tasks', 'repositories'];
  saveNavigation(storage, 'first', { section: 'tasks', projectId: 'project', ignored: 'unused' });
  assert.deepEqual(restoreNavigation(storage, 'first', sections, ['project']), { section: 'tasks', projectId: 'project' });
  assert.deepEqual(restoreNavigation(storage, 'first', sections, []), { section: 'tasks', projectId: '' });
  assert.deepEqual(restoreNavigation(storage, 'second', sections, ['project']), { section: 'overview', projectId: '' });
  saveNavigation(storage, 'first', { section: 'removed', projectId: '' });
  assert.deepEqual(restoreNavigation(storage, 'first', sections, []), { section: 'overview', projectId: '' });
  assert.deepEqual(restoreNavigation(null, 'first', sections, []), { section: 'overview', projectId: '' });
});

test('GitHub shortcuts accept repository URLs and exclude other hosts, credentials and extra paths', async () => {
  const { githubRepositoryUrl } = await import('../fhub/ui.mjs');
  assert.equal(githubRepositoryUrl('https://github.com/sonor71/fraktum-launcher'), 'https://github.com/sonor71/fraktum-launcher');
  for (const url of ['http://github.com/a/b', 'https://github.com.example.org/a/b', 'https://user@github.com/a/b',
    'https://github.com/a/..', 'https://github.com/a/b/issues', 'https://github.com/a/b?token=abc']) {
    assert.equal(githubRepositoryUrl(url), null);
  }
});

test('FHub explains network errors without masking an actionable permission error', async () => {
  const { workspaceError } = await import('../fhub/preferences.mjs');
  assert.match(workspaceError(new Error("Error invoking remote method 'fhub:command': Error: fetch failed")), /подключение/);
  assert.match(workspaceError(new Error('Request timed out')), /вовремя/);
  assert.equal(workspaceError(new Error('Файл недоступен')), 'Файл недоступен');
});
