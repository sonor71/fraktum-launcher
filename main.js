// main.js — Fraktum Launcher
// Clean Electron main process: window, IPC, local saves, game launch, downloads, auto-update.

const { safeStorage, app, BrowserWindow, BrowserView, ipcMain, dialog, shell, session, net, desktopCapturer, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const { URL, pathToFileURL } = require('url');
const { spawn } = require('child_process');
const { registerFHub } = require('./fhub/main.cjs');
const { resolveLauncherAuth, isMigrationBuild, isPublicBeta } = require('./fhub/launcher-auth.cjs');
const { startBetaUpdates, updateChannels } = require('./fhub/beta-updates.cjs');
const { startManualBetaUpdates } = require('./fhub/manual-beta-updates.cjs');
const { verifyBetaSignature, verifyBetaDownload } = require('./fhub/beta-signature.cjs');
const { diagnoseServers } = require('./fhub/diagnostics.cjs');
const { launcherDialogs } = require('./launcher-dialogs.cjs');
const { games } = require('./distribution/catalog.cjs');
const { createGameManager } = require('./distribution/manager.cjs');
const { developerBuilds, visibleDeveloperBuilds } = require('./distribution/developer.cjs');
const { verifyFiles } = require('./distribution/archive.cjs');
const { normalizeCredential, gameStoragePartition, trustedGameFrame, supportsGameAuth } = require('./distribution/game-auth.cjs');
const parentedDialogs = launcherDialogs(dialog, () => BrowserWindow.getFocusedWindow());
const isTatNet = resolveLauncherAuth().backend === 'tatnet';

// Russia/unstable-provider hardening: Electron/Chromium can break on HTTP/2/QUIC
// with Cloudflare/GitHub/Supabase routes. Node HTTPS still uses HTTP/1.1.
try {
  app.commandLine.appendSwitch('disable-http2');
  app.commandLine.appendSwitch('disable-quic');
} catch (_e) {}


// Profiles must be configured before reading app.getPath('userData').
const profileArg = (process.argv.find((a) => a.startsWith('--profile=')) || '').split('=')[1];
if (profileArg || isTatNet || isMigrationBuild) {
  const safeProfile = (profileArg || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'default';
  const base = path.join(app.getPath('appData'), 'Fraktum Launcher');
  const profileDir = path.join(isPublicBeta ? base + ' Public Beta' : (isTatNet || isMigrationBuild) ? base + ' TatNet' : base, safeProfile);
  app.setPath('userData', profileDir);
}

let log;
try {
  log = require('electron-log');
  log.initialize?.();
} catch (_e) {
  log = {
    info: console.log.bind(console, '[INFO]'),
    warn: console.warn.bind(console, '[WARN]'),
    error: console.error.bind(console, '[ERROR]'),
    debug: console.debug.bind(console, '[DEBUG]'),
    transports: { file: { level: 'info' } },
  };
}

let autoUpdater = null;
let betaUpdates;
let betaUpdateStatus;
function startPublicBetaUpdater() {
  const { fraktumBetaFeed, fraktumBetaPublisher } = require('./package.json');
  if (betaUpdates || !app.isPackaged || process.platform !== 'win32') return;
  const notify = status => { betaUpdateStatus = { ...status, currentVersion: app.getVersion() }; sendToRenderer('update:status', betaUpdateStatus); };
  const report = error => log.warn('[Public Beta updater]', error?.code || error?.name || 'failed');
  if (!fraktumBetaFeed && !fraktumBetaPublisher) {
    betaUpdates = startManualBetaUpdates({
      currentVersion: app.getVersion(), request: (...args) => net.fetch(...args), notify,
      open: url => shell.openExternal(url), report,
    });
    return;
  }
  if (!fraktumBetaFeed || !fraktumBetaPublisher) throw new Error('Неполная конфигурация Public Beta');
  const { NsisUpdater } = require('electron-updater');
  const updater = new NsisUpdater({ provider: 'generic', url: fraktumBetaFeed });
  const appUpdate = require('js-yaml').load(fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8'));
  const publisher = Array.isArray(appUpdate.publisherName) ? appUpdate.publisherName : [appUpdate.publisherName];
  if (appUpdate.url !== fraktumBetaFeed || publisher.length !== 1 || publisher[0] !== fraktumBetaPublisher) {
    throw new Error('Конфигурация подписи Public Beta не совпадает');
  }
  if (appUpdate.channel !== updateChannels.publicBeta) throw new Error('Неверный канал Public Beta');
  updater.verifyUpdateCodeSignature = verifyBetaSignature;
  const progress = percent => mainWin?.setProgressBar(percent === null ? -1 : percent / 100);
  betaUpdates = startBetaUpdates(updater, {
    notify, progress,
    validateInstall: info => verifyBetaDownload(info, fraktumBetaPublisher),
    async confirm(message, detail, action) {
      if (!mainWin || mainWin.isDestroyed()) return false;
      const result = await parentedDialogs.showMessageBox(mainWin, { type: 'question',
        buttons: [action, 'Позже'], defaultId: 1, cancelId: 1, message, detail });
      return result.response === 0;
    },
    report,
  });
}
try {
  if (!isTatNet && !isMigrationBuild) ({ autoUpdater } = require('electron-updater'));
  if (autoUpdater) autoUpdater.logger = log;
  if (autoUpdater?.logger?.transports?.file) autoUpdater.logger.transports.file.level = 'info';
  if (autoUpdater) log.info('[Updater] electron-updater initialized');
} catch (e) {
  log.warn('[Updater] electron-updater unavailable:', String(e?.message || e));
}

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
let mainWin = null;
let fhub;
const userDir = app.getPath('userData');
const cfgFile = path.join(userDir, 'config.json');
const savesDir = path.join(userDir, 'saves');
const gamesDir = path.join(userDir, 'games');

const cardGameExtractDir = path.join(gamesDir, 'fraktum-card-game', 'current');
const launcherUrl = pathToFileURL(path.join(__dirname, 'index.html')).href;
let cardGameServer;
let cardGameWindow;
let runningCardBuild;
let cardAuthContext;
const cards = createGameManager({
  game: games.cards, userDir, defaultRoot: path.join(gamesDir, games.cards.id),
  emit: (channel, payload) => sendToRenderer(channel, { gameId: 'cards', ...payload }),
  legacy: () => fs.existsSync(path.join(cardGameExtractDir, 'index.html'))
    ? { dir: cardGameExtractDir, version: getCfg().cardGameVersion || null, legacy: true } : null,
  getDeveloperBuilds: allowedDeveloperBuilds,
});

async function allowedDeveloperBuilds(project) {
  const connection = fhub?.distributionSession();
  const records = await developerBuilds(connection, project);
  if (fhub.distributionSession() !== connection) throw new Error('Сеанс FHub завершён');
  return records;
}

function trustedLauncher(event) {
  return mainWin && event.sender === mainWin.webContents &&
    event.senderFrame === mainWin.webContents.mainFrame && event.senderFrame.url === launcherUrl;
}

// Reusable HTTPS agent. GitHub/Supabase downloads are noticeably slower when
// every request opens a fresh TLS connection, especially through VPN.
const downloadAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 8,
  maxFreeSockets: 4,
  timeout: 300000,
});

function readJSON(file, def = {}) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_e) {
    return def;
  }
}

function writeJSON(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

function getCfg() {
  return readJSON(cfgFile, { exePath: null });
}

function setCfg(patch) {
  writeJSON(cfgFile, { ...getCfg(), ...patch });
}

const launcherCfgCandidates = [
  path.join(app.getPath('userData'), 'launcher.config.json'),
  path.join(path.dirname(process.execPath), 'launcher.config.json'),
  path.join(__dirname, 'launcher.config.json'),
];

const launcherCfgFile = launcherCfgCandidates[0];

function getLauncherConfig() {
  for (const file of launcherCfgCandidates) {
    const fileCfg = readJSON(file, null);
    if (fileCfg && typeof fileCfg === 'object') return fileCfg;
  }
  return {};
}

function safeBasename(value, fallback = 'file') {
  return String(value || fallback).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || fallback;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWin) return;
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.focus();
  });
}


function injectMouseSafetyCss() { 
    const currentUrl = mainWin?.webContents?.getURL?.() || '';
  if (!currentUrl.startsWith('file://') || currentUrl === pathToFileURL(path.join(__dirname, 'index.html')).href ||
      currentUrl.includes('/games/fraktum-card-game/')) {
    return;
  }

  // дальше старый код функции
  if (!mainWin || mainWin.isDestroyed()) return;

  // Emergency Electron UI fix:
  // If any page inside the launcher/game is accidentally marked as a draggable
  // region or has pointer-events disabled at the root, mouse clicks can stop
  // working while Tab/Enter still works. This restores mouse input for both the
  // launcher UI and the downloaded React game.
  const css = `
    html, body, #root, #app, .app, main,
    .shell, .fraktumShell, .demo-page, .profilePage, .playRoot,
    .matchPage, .matchArenaShell, .matchArenaFrame, .matchBoardPanel,
    .matchPlayerHandZone, .playerHandFan, .playerHandCard,
    .marketRoot, .deckRoot, .hubRoot, .collectionRoot {
      pointer-events: auto !important;
      -webkit-app-region: no-drag !important;
    }

    button, input, textarea, select, option, a, label, summary,
    [role="button"], [role="tab"], [role="link"], [tabindex], [onclick],
    [data-clickable], [data-slot-index], [data-card-id], [data-card-base-id],
    .clickable, .btn, .button, .nav-item, .tab, .card,
    .auth-card, .game-card, .profile-card, .friend-card, .menu-button,
    .launcher-button, .primary-button, .secondary-button,
    .playActionBtn, .matchGoldButton, .matchGhostButton, .matchBackButton,
    .matchCardView, .marketInventoryCard, .deckCard, .deckSlot {
      pointer-events: auto !important;
      -webkit-app-region: no-drag !important;
    }

    .titlebar, .window-drag, .drag-region, [data-drag-region="true"] {
      -webkit-app-region: drag;
    }

    .titlebar button, .window-drag button, .drag-region button,
    [data-drag-region="true"] button {
      -webkit-app-region: no-drag !important;
    }
  `;

  mainWin.webContents.insertCSS(css).catch((e) => {
    log.warn('[UI] mouse safety CSS inject failed:', String(e?.message || e));
  });

  mainWin.webContents.executeJavaScript(`
    try {
      document.documentElement.style.pointerEvents = 'auto';
      document.body.style.pointerEvents = 'auto';
      document.querySelectorAll('[inert]').forEach((el) => el.removeAttribute('inert'));
      window.dispatchEvent(new CustomEvent('fraktum:launcher-mouse-ready'));
    } catch (_) {}
  `, true).catch(() => {});
}

function createWindow() {
  mainWin = new BrowserWindow({
    width: 1280,
    height: 780,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#0c111a',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      devTools: !app.isPackaged,
    },
  });

  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWin.webContents.on('will-navigate', (event, url) => {
    const isLauncherFile = url.startsWith('file://');
    const isLocalGame = /^http:\/\/(127\.0\.0\.1|localhost):\d+\//i.test(url);
    if (!isLauncherFile && !isLocalGame) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  mainWin.on('closed', () => {
    mainWin = null;
  });

  mainWin.webContents.on('dom-ready', injectMouseSafetyCss);

  mainWin.webContents.on('before-input-event', (event, input) => {
    const key = String(input.key || '').toLowerCase();
    if (input.type !== 'keyDown') return;
    if (key === 'f12' || ((input.control || input.meta) && input.shift && key === 'i')) {
      event.preventDefault();
      mainWin.webContents.toggleDevTools();
    }
    if ((input.control || input.meta) && key === 'r') {
      event.preventDefault();
      mainWin.reload();
    }
  });

  mainWin.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      fhub?.clear();
      if (cardAuthContext) cardGameWindow?.close();
    }
  });
  mainWin.once('closed', () => {
    fhub?.clear();
    if (cardAuthContext) cardGameWindow?.close();
  });
  mainWin.loadFile(path.join(__dirname, 'index.html'));
  mainWin.once('ready-to-show', () => {
    try {
      mainWin.setIgnoreMouseEvents(false);
      mainWin.setFocusable(true);
      mainWin.focus();
    } catch (_e) {}
    mainWin?.show();
    if (isPublicBeta) {
      try { startPublicBetaUpdater(); } catch {
        betaUpdateStatus = { state: 'error' };
        sendToRenderer('update:status', betaUpdateStatus);
      }
    }
  });

  if (app.isPackaged && autoUpdater) {
    setupAutoUpdate();
    safeCheckForUpdates();
  }
}

function hardenSession() {
  const ses = session.defaultSession;

  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders || {};
    headers['X-Content-Type-Options'] = ['nosniff'];
    callback({ responseHeaders: headers });
  });

  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(permission==='clipboard-read' || (permission==='media' && Boolean(fhub?.allowMedia(contents,details)))
      || (permission==='display-capture' && Boolean(fhub?.checkDisplay(contents,details)))
      || (permission==='fullscreen' && Boolean(fhub?.fullscreen(contents,details))));
  });
  ses.setPermissionCheckHandler((contents,permission,_origin,details)=>
    permission==='clipboard-read' || (permission==='media' && Boolean(fhub?.checkMedia(contents,details)))
    || (permission==='display-capture' && Boolean(fhub?.checkDisplay(contents,details)))
    || (permission==='fullscreen' && Boolean(fhub?.fullscreen(contents,details))));
  ses.setDisplayMediaRequestHandler((request,callback)=>{
    if (fhub) fhub.share(request,callback);
    else callback({});
  });
}

function setupAutoUpdate() {
  if (!autoUpdater) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.removeAllListeners();

  autoUpdater.on('checking-for-update', () => {
    log.info('[Updater] checking');
    sendToRenderer('update:status', { state: 'checking' });
  });

  autoUpdater.on('update-downloaded', (info) => {
  log.info('[Updater] downloaded', info);
  sendToRenderer('update:status', { state: 'downloaded', version: info?.version || null });

  try {
    const res = parentedDialogs.showMessageBoxSync(mainWin, {
      type: 'question',
      buttons: ['Перезапустить сейчас', 'Позже'],
      defaultId: 0,
      cancelId: 1,
      message: `Доступна новая версия ${info?.version || ''}. Установить сейчас?`
    });

    if (res === 0) {
      autoUpdater.quitAndInstall();
    }
  } catch (e) {
    log.error('[Updater] update dialog failed', e);
  }
});

  autoUpdater.on('update-not-available', () => {
    log.info('[Updater] none');
    sendToRenderer('update:status', { state: 'none' });
  });

  autoUpdater.on('download-progress', (p) => {
    sendToRenderer('update:progress', {
      percent: Math.round(p.percent || 0),
      transferred: p.transferred || 0,
      total: p.total || 0,
    });
  });

  autoUpdater.on('error', (err) => {
    log.error('[Updater] error', err);
    sendToRenderer('update:status', { state: 'error', error: String(err?.message || err) });
  });
}

async function safeCheckForUpdates() {
  if (!autoUpdater) return { ok: false, reason: 'updater-disabled' };
  try {
    await autoUpdater.checkForUpdates();
    return { ok: true };
  } catch (e) {
    log.error('[Updater] check failed', e);
    sendToRenderer('update:status', { state: 'error', error: String(e?.message || e) });
    return { ok: false, error: String(e?.message || e) };
  }
}

function sendToRenderer(channel, payload) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, payload);
}

function downloadToFile(url, destination, { onProgress, headers = {}, redirectCount = 0, timeoutMs = 300000, expectedTotal = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//i.test(url)) {
      reject(new Error('Only HTTPS downloads are allowed'));
      return;
    }
    if (redirectCount > 8) {
      reject(new Error('Download failed: too many redirects'));
      return;
    }

    const target = new URL(url);
    const requestHeaders = {
      'User-Agent': 'FraktumLauncher/1.1.7',
      Accept: 'application/octet-stream, application/json, */*',
      ...headers,
    };

    const req = https.get(target, {
      agent: downloadAgent,
      highWaterMark: 1024 * 1024,
      headers: requestHeaders,
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        const nextHost = new URL(nextUrl).hostname;
        const currentHost = target.hostname;
        const nextHeaders = { ...headers };

        // GitHub private release assets usually redirect to a signed CDN URL.
        // The signed URL already contains access data. Authorization on the CDN
        // host can slow down or break the download on some VPN/proxy routes.
        if (nextHost !== currentHost) {
          delete nextHeaders.Authorization;
          delete nextHeaders.authorization;
          if (nextHeaders.Accept === 'application/octet-stream') delete nextHeaders.Accept;
        }

        downloadToFile(nextUrl, destination, {
          onProgress,
          headers: nextHeaders,
          redirectCount: redirectCount + 1,
          timeoutMs,
          expectedTotal,
        }).then(resolve, reject);
        return;
      }

      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8').slice(0, 300);
          const extra = res.statusCode === 404 && /github\.com/i.test(url)
            ? ' Для private GitHub Release нужна авторизация: проверь githubToken или используй API asset download.'
            : '';
          reject(new Error(`Download failed: HTTP ${res.statusCode} ${body}${extra}`));
        });
        return;
      }

      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const tmpDestination = `${destination}.part`;
      fs.rmSync(tmpDestination, { force: true });
      fs.rmSync(destination, { force: true });

      const file = fs.createWriteStream(tmpDestination, { highWaterMark: 1024 * 1024 });
      const headerTotal = Number(res.headers['content-length'] || 0);
      const total = headerTotal > 0 ? headerTotal : Number(expectedTotal || 0);
      let transferred = 0;
      let lastProgressAt = 0;
      let lastPercent = -1;

      const emitProgress = (force = false) => {
        if (typeof onProgress !== 'function') return;
        const now = Date.now();
        const percent = total > 0 ? Math.min(100, Math.round((transferred / total) * 100)) : 0;
        // IPC spam is a real slowdown in Electron. Send progress no more than
        // ~8 times per second, plus every percent change and final 100%.
        if (!force && percent === lastPercent && now - lastProgressAt < 125) return;
        lastProgressAt = now;
        lastPercent = percent;
        onProgress({ transferred, total, percent });
      };

      res.on('data', (chunk) => {
        transferred += chunk.length;
        emitProgress(false);
      });

      res.on('error', (err) => {
        file.destroy();
        fs.rm(tmpDestination, { force: true }, () => {});
        reject(err);
      });

      file.on('error', (err) => {
        res.destroy();
        fs.rm(tmpDestination, { force: true }, () => {});
        reject(err);
      });

      file.on('finish', () => {
        file.close((err) => {
          if (err) {
            fs.rm(tmpDestination, { force: true }, () => {});
            reject(err);
            return;
          }
          try {
            fs.renameSync(tmpDestination, destination);
            transferred = Math.max(transferred, fs.statSync(destination).size);
            emitProgress(true);
            resolve({ ok: true, path: destination, bytes: transferred });
          } catch (renameError) {
            fs.rm(tmpDestination, { force: true }, () => {});
            reject(renameError);
          }
        });
      });

      res.pipe(file);
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Download timeout: ${url}`));
    });
    req.on('error', reject);
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.wasm': 'application/wasm',
};

function serveStaticFile(rootDir, req, res, allowedFiles) {
  try {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let pathname = decodeURIComponent(requestUrl.pathname || '/');
    if (pathname === '/') pathname = '/index.html';

    const root = path.resolve(rootDir);
    let filePath = path.resolve(path.join(root, pathname));
    const within = path.relative(root, filePath);
    if (!within || within === '..' || within.startsWith('..' + path.sep) || path.isAbsolute(within) ||
        within.split(path.sep).some(part => part.startsWith('.'))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (path.extname(filePath)) { res.writeHead(404); res.end(); return; }
      filePath = path.join(root, 'index.html');
    }
    if (fs.realpathSync(filePath) !== path.join(fs.realpathSync(root), path.relative(root, filePath))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    if (allowedFiles && !allowedFiles.has(path.relative(root, filePath).split(path.sep).join('/'))) {
      res.writeHead(404); res.end(); return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Game file unavailable');
  }
}

function startCardGameServer(directory, allowedFiles) {
  const port = getCfg().cardGameLocalPort;
  const previous = Number.isInteger(port) && port > 1024 && port <= 65535 ? port : 0;
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      if (request.headers.host !== '127.0.0.1:' + server.address()?.port || !['GET','HEAD'].includes(request.method)) {
        response.writeHead(403); response.end(); return;
      }
      serveStaticFile(directory, request, response, allowedFiles);
    });
    server.on('error', error => reject(error));
    server.listen(previous, '127.0.0.1', () => {
      cardGameServer = server;
      setCfg({ cardGameLocalPort: server.address().port });
      resolve(`http://127.0.0.1:${server.address().port}/`);
    });
  });
}

function stopCardGameServer() {
  if (!cardGameServer) return;
  cardGameServer.close();
  // Electron can reuse pooled loopback sockets when switching back to this partition.
  cardGameServer.closeAllConnections();
  cardGameServer = null;
}

async function getLauncherGameCredential(expectedUserId) {
  const launcher = mainWin;
  if (!isTatNet || !launcher || launcher.isDestroyed() ||
      launcher.webContents.mainFrame.url !== launcherUrl) return null;
  try {
    const value = await launcher.webContents.executeJavaScript(
      'window.launcher.getGameAccess()', false);
    if (mainWin !== launcher || launcher.isDestroyed() ||
        launcher.webContents.mainFrame.url !== launcherUrl) return null;
    return normalizeCredential(value, expectedUserId);
  } catch {
    return null;
  }
}

let openingCards;
async function openCardGame(developerProject) {
  const opening = async () => {
    const record = await cards.launchPath(developerProject, async (selected) => {
      if (selected.project !== developerProject) throw new Error('Запускайте закрытую сборку из её проекта FHub');
      const available = await allowedDeveloperBuilds(selected.project);
      if (!available.some(item => item.version === selected.version && item.sha256 === selected.sha256)) {
        throw new Error('Доступ к этой сборке отозван');
      }
    });
    if (cardGameWindow) {
      if (runningCardBuild !== record.dir) throw new Error('Закройте окно игры перед запуском другой сборки');
      cardGameWindow.focus();
      return { ok: true };
    }
    const wantsTatNet = isTatNet && record.channel !== 'developer';
    let credential;
    if (wantsTatNet) {
      credential = await getLauncherGameCredential();
      if (!credential) throw new Error('Войдите в Fraktum Launcher перед запуском игры.');
      // Only a managed public release with verified files can receive credentials.
      let marker;
      try {
        if (record.channel !== 'public-beta' || !record.inventory) throw new Error('unmanaged');
        await verifyFiles(record.dir, record.inventory);
        marker = JSON.parse(fs.readFileSync(path.join(record.dir, 'fraktum-auth-bridge.json'), 'utf8'));
      } catch {
        throw new Error('Установите проверенную версию Fraktum TCG с поддержкой TatNet.');
      }
      if (!supportsGameAuth(record, marker)) throw new Error('Обновите Fraktum TCG для единого аккаунта.');
    }
    const url = await startCardGameServer(record.dir, credential ? new Set(record.inventory.map(([name]) => name)) : undefined);
    const loopback = new URL(url).origin;
    if (credential && !await getLauncherGameCredential(credential.userId)) {
      stopCardGameServer();
      throw new Error('Сеанс изменился. Войдите в Fraktum Launcher и запустите игру снова.');
    }
    cardGameWindow = new BrowserWindow({ width: 1280, height: 780, title: 'Fraktum TCG',
      webPreferences: {
        partition: gameStoragePartition(credential, isTatNet),
        ...(credential ? { preload: path.join(__dirname, 'game-preload.cjs') } : {}),
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        devTools: !app.isPackaged,
      } });
    cardAuthContext = credential ? { userId: credential.userId, origin: loopback } : undefined;
    runningCardBuild = record.dir;
    cardGameWindow.webContents.setWindowOpenHandler(({ url: target }) => {
      if (/^https:\/\//i.test(target)) void shell.openExternal(target);
      return { action: 'deny' };
    });
    const limitNavigation = (event, target) => {
      if (new URL(target).origin !== loopback) event.preventDefault();
    };
    cardGameWindow.webContents.on('will-navigate', limitNavigation);
    cardGameWindow.webContents.on('will-redirect', limitNavigation);
    cardGameWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    cardGameWindow.webContents.session.setPermissionCheckHandler(() => false);
    cardGameWindow.once('closed', () => {
      cardGameWindow = null;
      cardAuthContext = undefined;
      runningCardBuild = null;
      stopCardGameServer();
    });
    const launchUrl = new URL(url);
    launchUrl.searchParams.set('fraktumMode', credential ? 'tatnet' : 'offline');
    launchUrl.hash = '#/';
    try { await cardGameWindow.loadURL(launchUrl.href); }
    catch (error) { cardGameWindow?.destroy(); throw error; }
    return { ok: true, version: record.version };
  };
  openingCards ||= opening().finally(() => { openingCards = null; });
  return openingCards;
}

function setupIpc() {
  ipcMain.on('cards:launcher-user-changed', (event, userId) => {
    if (!trustedLauncher(event) || !cardAuthContext) return;
    if (userId !== cardAuthContext.userId) cardGameWindow?.close();
  });
  ipcMain.handle('cards:tatnet-session', async event => {
    const context = cardAuthContext;
    const window = cardGameWindow;
    if (!context || !trustedGameFrame(event, window, context.origin)) return null;
    const credential = await getLauncherGameCredential(context.userId);
    if (!credential || cardAuthContext !== context || cardGameWindow !== window ||
        !trustedGameFrame(event, window, context.origin)) return null;
    const config = resolveLauncherAuth();
    if (config.backend !== 'tatnet') return null;
    return { ...credential, url: config.url, publishableKey: config.key };
  });

  fhub = registerFHub({
    ipcMain, dialog: parentedDialogs, shell, safeStorage, userDir, desktopCapturer, Notification, BrowserView, electronSession:session, getWindow: () => mainWin, getConfig: getLauncherConfig,
    launcherFile: path.join(__dirname, 'index.html'),
    async handleDistribution(project, action, version) {
      if (action === 'list') return visibleDeveloperBuilds(await allowedDeveloperBuilds(project));
      if (action === 'install') {
        if (!/^dev-[1-9]\d{0,19}$/.test(version)) throw new Error('Выберите проверенную сборку');
        return cards.install({ developerProject: project, version });
      }
      if (action === 'launch') return openCardGame(project);
      throw new Error('Неизвестное действие со сборкой');
    },
  });
  ipcMain.handle('select-exe', async () => {
    const filters = isWin
      ? [{ name: 'Executable', extensions: ['exe'] }]
      : [{ name: 'Executable', extensions: ['*'] }];

    const { canceled, filePaths } = await parentedDialogs.showOpenDialog(mainWin, {
      title: 'Выбери исполняемый файл игры',
      properties: ['openFile'],
      filters,
    });

    if (canceled || !filePaths?.[0]) return null;
    const exePath = filePaths[0];
    setCfg({ exePath });
    return { path: exePath, name: path.basename(exePath) };
  });

  ipcMain.handle('get-exe', async () => {
    const { exePath } = getCfg();
    if (!exePath) return null;
    return { path: exePath, name: path.basename(exePath), exists: fs.existsSync(exePath) };
  });

  ipcMain.handle('run-game', async (event, { gameId, args = [] } = {}) => {
    if (!trustedLauncher(event)) throw new Error('Запуск доступен только из лаунчера');
    const normalizedGameId = String(gameId || '').toLowerCase();
    if (normalizedGameId === 'cards' || normalizedGameId === 'card' || normalizedGameId === 'fraktum-tcg') {
      return openCardGame();
    }

    const { exePath } = getCfg();
    if (!exePath) throw new Error('EXE не выбран');
    if (!fs.existsSync(exePath)) throw new Error('EXE не найден');

    const safeArgs = Array.isArray(args) ? args.map(String).slice(0, 20) : [];
    const child = spawn(exePath, safeArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: path.dirname(exePath),
    });

    child.on('error', (err) => log.error('[Game] launch error', err));
    child.unref();
    return { ok: true, launched: true, gameId: gameId || null };
  });

  ipcMain.handle('save-upload', async (_evt, { slot, name, data }) => {
    const safeSlot = safeBasename(slot, 'slot');
    fs.mkdirSync(savesDir, { recursive: true });
    const dst = path.join(savesDir, `${safeSlot}.zip`);

    try {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.byteLength > 50 * 1024 * 1024) throw new Error('Save file is too large');
      fs.writeFileSync(dst, buf);
      return { ok: true, file: dst, name: name || path.basename(dst) };
    } catch (e) {
      return { ok: false, reason: 'write-failed', error: String(e?.message || e) };
    }
  });

  ipcMain.handle('save-download', async (_evt, { slot }) => {
    const safeSlot = safeBasename(slot, 'slot');
    const src = path.join(savesDir, `${safeSlot}.zip`);
    if (!fs.existsSync(src)) return { ok: false, reason: 'empty' };

    const { canceled, filePath } = await parentedDialogs.showSaveDialog(mainWin, {
      title: `Сохранить ${safeSlot}.zip`,
      defaultPath: `${safeSlot}.zip`,
    });

    if (canceled || !filePath) return { ok: false, reason: 'cancel' };

    try {
      fs.copyFileSync(src, filePath);
      return { ok: true, filePath };
    } catch (e) {
      return { ok: false, reason: 'copy-failed', error: String(e?.message || e) };
    }
  });

  ipcMain.handle('download-novel', async (_evt, { signedUrl, version, fileName } = {}) => {
    if (!signedUrl) throw new Error('Нет ссылки на сборку');
    const safeVersion = safeBasename(version || 'latest', 'latest');
    const safeFile = safeBasename(fileName || 'FraktumNovel-win.zip', 'FraktumNovel-win.zip');
    const dir = path.join(gamesDir, 'novel', safeVersion);
    fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, safeFile);
    await downloadToFile(String(signedUrl), zip);
    return { ok: true, zip, dir };
  });

  ipcMain.handle('card-game:status', (event, payload) => {
    if (!trustedLauncher(event)) throw new Error('Каталог доступен только из лаунчера');
    return cards.status(Boolean(payload?.checkLatest), Boolean(payload?.force));
  });
  ipcMain.handle('card-game:action', async (event, action) => {
    if (!trustedLauncher(event)) throw new Error('Действие доступно только из лаунчера');
    try {
      if (action === 'install' || action === 'repair') return await cards.install({ repair: action === 'repair' });
      if (action === 'cancel') { cards.cancel(); return { ok: true }; }
      if (action === 'pause') return { ok: cards.pause() };
      if (action === 'resume') return { ok: cards.resume() };
      if (action === 'verify') return await cards.verify();
      if (action === 'rollback') return await cards.rollback();
      if (action === 'choose') {
        const { canceled, filePaths } = await parentedDialogs.showOpenDialog(mainWin, { title: 'Папка для новой установки Fraktum TCG',
          properties: ['openDirectory','createDirectory'] });
        if (!canceled && filePaths[0]) await cards.setRoot(filePaths[0]);
        return { ok: !canceled, canceled };
      }
      if (action === 'remove') {
        if (cardGameWindow) throw new Error('Закройте окно игры перед удалением');
        const { response } = await parentedDialogs.showMessageBox(mainWin, { type: 'question',
          message: 'Удалить установленные сборки Fraktum TCG?', detail: 'Профиль и настройки игры сохранятся.',
          buttons: ['Отмена', 'Удалить'], defaultId: 0, cancelId: 0 });
        if (response !== 1) return { canceled: true };
        const removed = await cards.remove();
        await fs.promises.rm(cardGameExtractDir, { recursive: true, force: true });
        return removed;
      }
      throw new Error('Неизвестная операция игры');
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('open-external', async (_evt, url) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    await shell.openExternal(url);
    return true;
  });

  let connectionCheck;
  ipcMain.handle('launcher:diagnose-servers', (event) => {
    if (!mainWin || event.sender !== mainWin.webContents ||
        event.senderFrame !== mainWin.webContents.mainFrame ||
        event.senderFrame.url !== pathToFileURL(path.join(__dirname, 'index.html')).href) {
      throw new Error('Недоступно вне настроек лаунчера');
    }
    connectionCheck ||= diagnoseServers(getLauncherConfig().fhub).finally(() => { connectionCheck = undefined; });
    return connectionCheck;
  });

  ipcMain.handle('get-platform', () => process.platform);
  ipcMain.handle('app-version', () => app.getVersion());
  ipcMain.handle('launcher-config-path', () => launcherCfgFile);
  ipcMain.handle('launcher-config', () => {
    const { fhub: _fhub, ...config } = getLauncherConfig();
    if (config.cardGame && typeof config.cardGame === 'object') {
      const { githubToken: _token, ...cardGame } = config.cardGame;
      config.cardGame = cardGame;
    }
    return config;
  });
  ipcMain.handle('user-data-path', () => app.getPath('userData'));

  ipcMain.handle('update:beta-status', (event) => trustedLauncher(event) && isPublicBeta
    ? { ...betaUpdateStatus || { state: betaUpdates ? 'none' : 'disabled' }, currentVersion: app.getVersion() } : null);
  ipcMain.handle('update:check', async (event) => {
    if (!trustedLauncher(event)) return { ok: false };
    if (isPublicBeta) {
      await betaUpdates?.check();
      return { ok: Boolean(betaUpdates) };
    }
    if (!app.isPackaged) return { ok: false, dev: true, message: 'Auto-update доступен только в собранной версии.' };
    return safeCheckForUpdates();
  });
  ipcMain.handle('update:beta-action', (event, action) => {
    if (!trustedLauncher(event) || !isPublicBeta || !betaUpdates) return;
    if (action === 'download') return betaUpdates.download();
    if (action === 'defer') return betaUpdates.defer();
    if (action === 'install') return betaUpdates.install?.();
  });

  ipcMain.handle('update:quitAndInstall', () => {
    if (!app.isPackaged) return { ok: false, dev: true };
    if (!autoUpdater) return { ok: false, message: 'Модуль автообновлений отсутствует.' };
    try {
      autoUpdater.quitAndInstall();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });
}

app.setAppUserModelId(isPublicBeta ? 'com.fraktum.launcher.publicbeta' : 'com.fraktum.launcher');

app.whenReady().then(() => {
  fs.mkdirSync(savesDir, { recursive: true });
  fs.mkdirSync(gamesDir, { recursive: true });
  hardenSession();
  setupIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  betaUpdates?.dispose();
  cards.cancel();
  if (cardGameServer) {
    try { cardGameServer.close(); } catch (_e) {}
    cardGameServer = null;
  }
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
