// Run with Electron and a locally built TCG dist. TatNet is simulated in this test process.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { app, BrowserWindow } = require('electron');

const tcgDist = process.env.FRAKTUM_QA_TCG_DIR;
const scratch = process.env.FRAKTUM_QA_SCRATCH;
assert(tcgDist && scratch, 'Provide the TCG dist and an isolated scratch folder.');
const root = fs.mkdtempSync(path.join(scratch, 'launcher-acceptance-'));
app.setPath('appData', root);
app.commandLine.appendSwitch('disable-background-networking');

const { TATNET_URL } = require('../fhub/launcher-auth.cjs');
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const users = ids.map((id, i) => ({
  id, aud: 'authenticated', role: 'authenticated', email: 'tcg-qa-' + i + '@example.test',
  app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z',
}));
const profiles = users.map((user, i) => ({
  id: user.id, username: 'qa_' + i, display_name: 'Тестовый аккаунт ' + (i + 1),
  avatar_url: '/vite.svg?account=' + (i + 1),
}));

const tokens = new Map();
const profileReads = [];
const avatarUploads = [];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+2u8AAAAASUVORK5CYII=', 'base64');
const unexpectedRequests = [];
let tokenNumber = 0;
const json = (object, status = 200) => Response.json(object, { status });
const installedSessions = new Set();
const fetchLocal = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === '127.0.0.1') return fetchLocal(input, init);
  return Promise.resolve(json({}, 401));
};

app.on('web-contents-created', (_event, contents) => {
  const { session } = contents;
  contents.on('console-message', (_event, level, message, line, source) => {
    if (level >= 2 && contents.getURL().startsWith('http://127.0.0.1:')) console.error('Game browser:', message, source, line);
  });
  if (installedSessions.has(session)) return;
  installedSessions.add(session);
  void session.protocol.handle('https', async request => {
    const url = new URL(request.url);
    if (url.origin !== TATNET_URL) return new Response('', { status: 404 });
    if (url.pathname === '/auth/v1/verify') {
      const { email } = await request.json();
      const user = users.find(entry => entry.email === email);
      if (!user) return json({ message: 'Test account required' }, 400);
      const token = 'qa.test.' + (++tokenNumber);
      tokens.set(token, user);
      return json({ access_token: token, refresh_token: 'qa-fixture-refresh-only',
        expires_in: 3600, token_type: 'bearer', user });
    }
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
    const user = tokens.get(token);
    if (url.pathname === '/auth/v1/user') return user ? json(user) : json({}, 401);
    if (url.pathname === '/auth/v1/logout') {
      tokens.delete(token);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/rest/v1/profiles' && request.method === 'GET') {
      if (!user || url.searchParams.get('id') !== 'eq.' + user.id) return json([], 403);
      profileReads.push(user.id);
      const profile = profiles.find(row => row.id === user.id);
      return json(request.headers.get('accept')?.includes('vnd.pgrst.object') ? profile : [profile]);
    }
    if (url.pathname === '/rest/v1/profiles' && request.method === 'PATCH') {
      if (!user || url.searchParams.get('id') !== 'eq.' + user.id) return json([], 403);
      const { avatar_url } = await request.json();
      const profile = profiles.find(row => row.id === user.id);
      profile.avatar_url = avatar_url;
      return json({ id: user.id });
    }
    if (url.pathname === '/rest/v1/rpc/fraktum_ui_current') return json(null);
    if (url.pathname === '/rest/v1/rpc/fraktum_lobby_history') return json([]);
    if (url.pathname.startsWith('/storage/v1/object/avatars/') && request.method === 'POST') {
      if (!user || url.pathname !== '/storage/v1/object/avatars/' + user.id + '/avatar.png') return json({}, 403);
      avatarUploads.push({
        id: user.id,
        mime: request.headers.get('content-type'),
        bytes: Buffer.from(await request.arrayBuffer()),
      });
      return json({ Key: url.pathname.slice('/storage/v1/object/'.length) });
    }
    if (url.pathname.startsWith('/storage/v1/object/public/avatars/') && request.method === 'GET') {
      return new Response(png, { headers: { 'content-type': 'image/png' } });
    }
    if (request.method !== 'GET') unexpectedRequests.push([request.method, url.pathname]);
    return json([], 404);
  });
});

require('../main.js');

function inventory(dir, relative = '') {
  return fs.readdirSync(path.join(dir, relative), { withFileTypes: true })
    .flatMap(entry => {
      const name = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) return inventory(dir, name);
      return [[name, createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex')]];
    });
}

async function waitFor(operation, message) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    const result = await operation();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

const getGame = () => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('http://127.0.0.1:'));
const key = 'fraktum-game-store';

async function readGame(game, source) {
  return game.webContents.executeJavaScript(source);
}

const profileSelector = '.frProfilePage';

async function verifyGame(launcher, id, playerName, avatar, coins, owned) {
  assert.equal((await launcher('window.launcher.runGame({ gameId: "cards" })')).ok, true);
  const game = await waitFor(getGame, 'TCG window did not open');
  const url = new URL(game.webContents.getURL());
  assert.deepEqual([...url.searchParams], [['fraktumMode', 'tatnet']]);
  assert.equal(await readGame(game, 'typeof window.sb'), 'undefined');
  assert.deepEqual(await readGame(game, 'window.fraktumGameAuth.getConnection().then(v => Object.keys(v).sort())'),
    ['accessToken', 'expiresAt', 'publishableKey', 'url', 'userId']);
  assert.equal(await readGame(game, 'window.fraktumGameAuth.getConnection().then(v => v.userId)'), id);
  await readGame(game, 'location.hash = "/profile"');
  await waitFor(() => readGame(game, 'Boolean(document.querySelector(' + JSON.stringify(profileSelector) + '))'),
    'Profile page did not render for ' + playerName).catch(async error => {
      const state = await readGame(game, '({ url: location.href, title: document.title, body: document.body.outerHTML.slice(0, 420), scripts: [...document.scripts].map(script => script.src) })');
      throw new Error(error.message + ' ' + JSON.stringify(state));
    });
  assert.equal(await readGame(game, 'document.querySelector(".frFieldLabel input").value'), playerName);
  assert.equal(await readGame(game, 'document.querySelector(".frPlayerPortrait img").getAttribute("src")'), avatar);
  const save = await readGame(game, 'JSON.parse(localStorage.getItem(' + JSON.stringify(key) + ')).state');
  assert.deepEqual([save.coins, save.ownedCards.length], [coins, owned]);
  return game;
}

app.whenReady().then(async () => {
  const userDir = app.getPath('userData');
  const buildRoot = path.join(userDir, 'qa-builds');
  const name = 'build-' + randomUUID();
  const buildDir = path.join(buildRoot, name);
  fs.cpSync(tcgDist, buildDir, { recursive: true });
  const record = { root: buildRoot, name, channel: 'public-beta', version: '0.0.1', inventory: inventory(buildDir) };
  fs.writeFileSync(path.join(userDir, 'fraktum-tcg-distribution.json'), JSON.stringify({ active: name, installations: [record] }));

  const win = await waitFor(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/index.html')),
    'Launcher window did not open');
  const launcher = script => win.webContents.executeJavaScript(script);
  await waitFor(() => launcher('Boolean(window.sb && window.launcher)'), 'Launcher preload unavailable');
  const login = index => launcher('window.sb.verifyOtp(' + JSON.stringify(users[index].email) + ', "111111")');
  await assert.rejects(launcher('window.launcher.runGame({gameId: "cards"})'), /Войдите в Fraktum Launcher/);
  assert.equal(getGame(), undefined);

  await login(0);
  await launcher(`(() => {
    const input = document.getElementById("avatarFile");
    const bytes = Uint8Array.from(atob(${JSON.stringify(png.toString('base64'))}), c => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], "avatar.png", { type: "image/png" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  const uploadedAvatar = TATNET_URL + '/storage/v1/object/public/avatars/' + ids[0] + '/avatar.png?v=';
  await waitFor(() => profiles[0].avatar_url.startsWith(uploadedAvatar), 'Launcher did not save uploaded avatar');
  assert.deepEqual(avatarUploads, [{ id: ids[0], mime: 'image/png', bytes: png }]);
  const a = await verifyGame(launcher, ids[0], profiles[0].display_name, profiles[0].avatar_url, 300, 0);
  await readGame(a, `(() => {
    const key = ${JSON.stringify(key)};
    const data = JSON.parse(localStorage.getItem(key));
    data.state.coins = 719;
    data.state.ownedCards = [{baseId:"warlock",instanceId:"WRL-046-000001",obtainedAt:1}];
    localStorage.setItem(key, JSON.stringify(data));
  })()`);
  const previous = await readGame(a, 'window.fraktumGameAuth.getConnection().then(v => v.expiresAt)');
  assert(previous > 0);
  const tokenBefore = tokenNumber;
  await login(0);
  assert(!a.isDestroyed());
  assert.equal(await readGame(a, 'window.fraktumGameAuth.getConnection().then(v => v.accessToken.endsWith(".' + tokenNumber + '"))'), true);
  assert(tokenNumber > tokenBefore);

  await login(1);
  await waitFor(() => a.isDestroyed(), 'Account change must close the old game');
  const b = await verifyGame(launcher, ids[1], profiles[1].display_name, profiles[1].avatar_url, 300, 0);
  await launcher('window.sb.signOut()');
  await waitFor(() => b.isDestroyed(), 'Sign-out must close the game');

  await login(0);
  await verifyGame(launcher, ids[0], profiles[0].display_name, profiles[0].avatar_url, 719, 1);
  assert(ids.every(id => profileReads.includes(id)));
  assert.deepEqual(unexpectedRequests, []);
  console.log('PASS Electron avatar upload and TCG sync, IPC, no URL token, signed-out gate, token renewal, A/B/A storage and logout');
  app.exit(0);
}).catch(error => {
  console.error(error.message);
  app.exit(1);
});
