'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { gitEnvironment, runLocalGit, validRepositoryUrl } = require('../fhub/github-local.cjs');

const project = 'f9000000-0000-4000-8000-000000000001';
const repo = 'f9000000-0000-4000-8000-000000000002';
const task = 'f9000000-0000-4000-8000-000000000003';
const actor = 'f9000000-0000-4000-8000-000000000004';
const commit = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const token = 'ghu_' + 't'.repeat(36);
const rotated = 'ghu_' + 'u'.repeat(36);
const refresh = 'ghr_' + 'r'.repeat(36);
const now = Date.parse('2026-12-05T00:00:00Z');

function memoryQuery(records, resultOverride) {
  let matches = () => true;
  let mutation;
  let singleton = false;
  const narrow = (fn) => {
    const prior = matches;
    matches = (entry) => prior(entry) && fn(entry);
    return query;
  };
  const query = {
    select() { return this; },
    eq(key,value) { return narrow((row) => row[key] === value); },
    in(key,values) { return narrow((row) => values.includes(row[key])); },
    order() { return this; },
    limit() { return this; },
    maybeSingle() { singleton = true; return this; },
    single() { singleton = true; return this; },
    update(value) { mutation = { value }; return this; },
    upsert(value, options) { mutation = { rows: Array.isArray(value) ? value : [value], options }; return this; },
    delete() { mutation = { remove: true }; return this; },
    then(resolve,reject) {
      return Promise.resolve().then(() => {
        if (resultOverride) return resultOverride();
        let data = records.filter(matches);
        if (mutation?.value) for (const row of data) Object.assign(row, mutation.value);
        if (mutation?.remove) for (const row of data) records.splice(records.indexOf(row), 1);
        if (mutation?.rows) {
          const keys = mutation.options.onConflict.split(',');
          data = mutation.rows.map((row) => {
            const found = records.find((item) => keys.every((key) => item[key] === row[key]));
            if (found) { if (!mutation.options.ignoreDuplicates) Object.assign(found, row); return found; }
            const result = { id: crypto.randomUUID(), ...row };
            records.push(result);
            return result;
          });
        }
        return { data: singleton ? data[0] || null : data, count: data.length, error: null };
      }).then(resolve,reject);
    },
  };
  return query;
}

async function fixture() {
  const { makeGitHubService } = await import('../supabase/functions/fhub-github/service.mjs');
  const records = {
    fhub_github_repositories: [{ id: repo, project_id: project, github_id: '42', primary_branch: 'main', active: true }],
    fhub_github_events: [],
    fhub_github_task_links: [],
  };
  const permissions = { member: true, workspace: true, write: true, github: true, push: true };
  const bodyFor = { id: 42, full_name: 'studio/repo', private: true, default_branch: 'main', permissions: { push: true } };
  const calls = [];
  const credential = { access_token: token, refresh_token: refresh, expires_in: 28800, refresh_token_expires_in: 15897600 };
  const fetcher = async (target, options) => {
    const url = new URL(target);
    calls.push({ path: url.pathname, method: options.method, search: url.search, body: options.body });
    if (url.pathname === '/login/device/code') return Response.json({
      user_code: 'ABCDE', device_code: 'd'.repeat(40), verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900,
    });
    if (url.pathname === '/login/oauth/access_token') {
      return Response.json(options.body.get('grant_type') === 'refresh_token' ? { ...credential, access_token: rotated } : credential);
    }
    if (url.pathname === '/repositories/42') return permissions.github ?
      Response.json({ ...bodyFor, permissions: { push: permissions.push } }) : Response.json({}, { status: 404 });
    if (url.pathname === '/user') return Response.json({ login: 'developer' });
    if (url.pathname === '/user/installations') return Response.json({ installations: [{ id: 71, account: { login: 'studio' } }] });
    if (url.pathname === '/user/installations/71/repositories') return Response.json({ repositories: [bodyFor, { ...bodyFor, id: 43, full_name: 'studio/public', private: false }] });
    if (url.pathname.endsWith('/git/refs')) return Response.json({ object: { sha: commit } }, { status: 201 });
    if (url.pathname.endsWith('/pulls') && options.method === 'POST') return Response.json({
      number: 2, title: 'Review', user: { login: 'developer' }, state: 'open', created_at: new Date(now).toISOString(),
    }, { status: 201 });
    if (url.pathname.endsWith('/pulls')) return Response.json([]);
    if (url.pathname.endsWith('/releases')) return Response.json([]);
    if (url.pathname.endsWith('/contents/')) return Response.json([{ path: 'src', name: 'src', type: 'dir' }]);
    if (url.pathname.endsWith('/contents/src/file.js')) return Response.json({
      type: 'file', sha: tree, size: 2, encoding: 'base64', content: 'b2s=',
    });
    if (url.pathname.includes('/branches/')) return Response.json({ name: 'test/branch', commit: { sha: commit } });
    if (url.pathname.includes('/compare/')) return Response.json({ ahead_by: 1, behind_by: 0, files: [{ filename: 'src/file.js', patch: '+ok' }] });
    const data = { sha: commit, commit: { message: 'Test commit', tree: { sha: tree }, author: { date: new Date(now).toISOString() } },
      parents: [], files: [{ filename: 'src/file.js', patch: '+ok' }] };
    if (url.pathname.endsWith('/commits')) return Response.json([data]);
    if (url.pathname.includes('/commits/')) return Response.json(data);
    assert.fail('Unexpected GitHub route ' + url.pathname);
  };
  const service = makeGitHubService({ admin: { from: (name) => memoryQuery(records[name]) },
    authenticate: async (jwt) => ({ user: { id: jwt === 'second' ? task : actor, email_confirmed_at: 'confirmed' }, client: {
      from: (name) => memoryQuery(name === 'fhub_members' ? (permissions.member ? [{ id: jwt === 'second' ? task : actor, active: true }] : []) :
        [{ id: task, project_id: project, kind: 'task', removed: false }]),
      rpc: () => memoryQuery([], () => ({ data: permissions.workspace ? { can_write: permissions.write } : null })),
    } }), settings: { clientId: 'client', clientSecret: 'app-secret', sessionKey: 's'.repeat(32), webhookSecret: 'hook-secret' },
    fetcher, now: () => now,
  });
  async function send(input, identity = 'first') {
    const response = await service(new Request('https://fhub.example/functions/v1/fhub-github', { method: 'POST',
      headers: { Authorization: 'Bearer ' + identity }, body: JSON.stringify(input) }));
    return { status: response.status, data: await response.json() };
  }
  async function connect() {
    const start = await send({ op: 'deviceStart' });
    assert.equal(start.status, 200);
    const approved = await send({ op: 'devicePoll', deviceCode: start.data.deviceCode, receipt: start.data.receipt });
    assert.equal(approved.status, 200);
    return approved.data;
  }
  return { permissions, calls, records, service, send, connect };
}

test('device grant, refresh and repository privacy require the same FHub account and live GitHub access', async () => {
  const f = await fixture();
  const credentials = await f.connect();
  const refreshed = await f.send({ op: 'refreshCredential', ...credentials });
  assert.equal(refreshed.data.token, rotated);
  assert.equal((await f.send({ op: 'account', ...credentials }, 'second')).status, 401);
  assert.equal((await f.send({ op: 'discover', installation: '71', ...credentials })).data.length, 2);
  assert.equal((await f.send({ op: 'linked', project, ...credentials })).data[0].private, true);
  f.permissions.github = false;
  assert.deepEqual((await f.send({ op: 'linked', project, ...credentials })).data, []);
  f.permissions.workspace = false;
  assert.equal((await f.send({ op: 'journal', project, ...credentials })).status, 403);
});

test('tree, file, comparisons, task links and confirmed remote writes use bounded GitHub routes', async () => {
  const f = await fixture();
  const credentials = await f.connect();
  const input = { project, repository: repo, ...credentials };
  const send = (args) => f.send({ ...input, ...args });
  assert.equal((await send({ op: 'tree', path: '', ref: commit })).data.items[0].name, 'src');
  assert.equal((await send({ op: 'file', path: 'src/file.js', ref: commit })).data.content, 'b2s=');
  assert.equal((await send({ op: 'file', path: '../private' })).status, 400);
  assert.equal((await send({ op: 'compare', base: 'main', head: 'test/branch' })).data.files[0].patch, '+ok');
  assert.equal((await send({ op: 'linkTask', task, kind: 'file', target: 'src/file.js', revision: commit })).status, 200);
  assert.equal((await send({ op: 'taskLinks', task })).data.length, 1);
  assert.equal((await send({ op: 'createBranch', branch: 'test/branch', base: 'main' })).status, 400);
  f.permissions.push = false;
  assert.equal((await send({ op: 'createBranch', branch: 'test/branch', base: 'main', confirm: true })).status, 403);
  f.permissions.push = true;
  f.permissions.write = false;
  assert.equal((await send({ op: 'createPull', head: 'test/branch', base: 'main', title: 'Review', confirm: true })).status, 403);
  f.permissions.write = true;
  const created = await send({ op: 'createBranch', branch: 'test/branch', base: 'main', confirm: true });
  assert.equal(created.data.name, 'test/branch');
  assert.equal((await send({ op: 'createPull', head: 'test/branch', base: 'main', title: 'Review', confirm: true })).data.number, 2);
  await send({ op: 'sync' });
  await send({ op: 'sync' });
  assert.equal(f.records.fhub_github_events.filter((event) => event.event_key === 'commit:' + commit).length, 1);
  assert(f.calls.every((call) => ['POST','GET'].includes(call.method)));
});

test('webhooks reject invalid signatures and deduplicate trusted deliveries', async () => {
  const f = await fixture();
  const body = JSON.stringify({ repository: { id: 42 }, ref_type: 'branch', ref: 'review', sender: { login: 'developer' } });
  const sign = 'sha256=' + createHmac('sha256','hook-secret').update(body).digest('hex');
  const send = (signature) => f.service(new Request('https://fhub.example/hook', { method: 'POST',
    headers: { 'x-github-event': 'create', 'x-hub-signature-256': signature }, body }));
  assert.equal((await send('invalid')).status, 401);
  assert.equal((await send(sign)).status, 200);
  assert.equal((await send(sign)).status, 200);
  assert.equal(f.records.fhub_github_events.length, 1);
});

test('GitHub API honors server limits and scopes revalidation cache by authorization', async () => {
  const { githubApi, clearGitHubCache } = await import('../supabase/functions/fhub-github/api.mjs');
  clearGitHubCache();
  let requests = 0;
  let ms = now;
  const api = githubApi(async () => {
    requests += 1;
    return new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '7' } });
  }, { token, now: () => ms });
  await assert.rejects(api('/user'), { status: 429, retryAfter: 7 });
  await assert.rejects(api('/user'), { status: 429 });
  assert.equal(requests, 1);
  ms += 8000;
  const read = githubApi(async () => { requests += 1; return Response.json({ ok: true }); }, { token, now: () => ms });
  await read('/repos/studio/repo/commits', { cacheable: true });
  await read('/repos/studio/repo/commits', { cacheable: true });
  assert.equal(requests, 2);
  const other = githubApi(async () => Response.json({ ok: false }), { token: rotated, now: () => ms });
  assert.equal((await other('/repos/studio/repo/commits', { cacheable: true })).ok, false);
});

test('local Git pins HTTPS, scopes credentials to GitHub and disables local execution hooks', () => {
  assert.equal(validRepositoryUrl('https://github.com/studio/repo'), 'https://github.com/studio/repo');
  for (const url of ['/tmp/local', 'https://user@github.com/studio/repo', 'https://github.com.evil/studio/repo', 'https://github.com/a/..', 'https://github.com/studio/repo\n']) {
    assert.throws(() => validRepositoryUrl(url));
  }
  const env = gitEnvironment('/empty/hooks', '/empty/config', token);
  const entries = new Map(Array.from({length: Number(env.GIT_CONFIG_COUNT)}, (_, index) =>
    [env['GIT_CONFIG_KEY_' + index], env['GIT_CONFIG_VALUE_' + index]]));
  assert.equal(entries.get('core.hooksPath'), '/empty/hooks');
  assert.equal(entries.get('credential.helper'), '');
  assert.equal(entries.get('http.followRedirects'), 'false');
  assert.equal(entries.get('http.https://github.com/.extraHeader'), 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64'));
});

test('local Git refuses to update a real worktree with uncommitted changes', async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'fhub-github-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const root = path.join(folder, 'repository');
  await fs.mkdir(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-b', 'main');
  const url = 'https://github.com/studio/repo';
  git('remote', 'add', 'origin', url + '.git');
  const file = path.join(root, 'uncommitted.txt');
  await fs.writeFile(file, 'local changes');
  await assert.rejects(runLocalGit({
    action: 'update', root, repo: { url }, ref: 'main', token, appFolder: path.join(folder, 'settings'),
  }), /есть локальные изменения/);
  assert.equal(await fs.readFile(file, 'utf8'), 'local changes');
});
