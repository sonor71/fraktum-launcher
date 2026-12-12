'use strict';

const betaInterval = 15 * 60 * 1000;
const updateChannels = Object.freeze({ publicBeta: 'public-beta', developer: 'developer', release: 'latest' });

function releaseNotes(value) {
  const text = Array.isArray(value) ? value.map(item => item?.note).join('\n') : value;
  return String(text || '').replace(/<\/(?:p|li|h[1-6])>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '').trim().slice(0, 4000);
}

function releaseDetails(info) {
  const installer = info.files?.find(file => /\.exe$/i.test(file.url));
  return { version: info.version, notes: releaseNotes(info.releaseNotes),
    title: typeof info.releaseName === 'string' ? info.releaseName.slice(0, 150) : 'Fraktum Launcher Public Beta',
    releasedAt: typeof info.releaseDate === 'string' ? info.releaseDate : null,
    size: Number.isSafeInteger(installer?.size) && installer.size > 0 ? installer.size : null };
}

function startBetaUpdates(updater, { notify, confirm, progress, report, validateInstall }) {
  updater.channel = updateChannels.publicBeta;
  // electron-updater's channel setter enables downgrades. Set the policy afterwards.
  updater.allowDowngrade = false;
  updater.allowPrerelease = false;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;

  let busy = false;
  let offered;
  let downloaded;
  let installing = false;
  let checking;
  let deferredVersion;
  let installPrompt;
  const send = (state, details = {}) => notify({ ...offered, state, ...details });
  function fail(error) {
    progress(null);
    send('error');
    report(error);
  }
  function offerInstall() {
    if (!downloaded || installing) return;
    installPrompt ||= confirm(`Public Beta ${downloaded.version} готова к установке`,
      'Лаунчер перезапустится. Сохраните изменения и завершите активную работу перед установкой.', 'Установить и перезапустить').then(async accepted => {
      if (!accepted) return;
      await validateInstall(downloaded);
      installing = true;
      send('installing');
      updater.quitAndInstall(false, true);
    }).catch(error => {
      installing = false;
      downloaded = undefined;
      fail(error);
    }).finally(() => { installPrompt = undefined; });
    return installPrompt;
  }
  const check = () => {
    if (busy || downloaded || installing) return;
    checking ||= updater.checkForUpdates().catch(fail).finally(() => { checking = undefined; });
    return checking;
  };
  updater.on('checking-for-update', () => send('checking'));
  updater.on('update-not-available', info => { offered = undefined; send('none', { version: info?.version }); });
  updater.on('update-available', info => {
    if (busy || downloaded || typeof info.version !== 'string') return;
    offered = releaseDetails(info);
    send(info.version === deferredVersion ? 'deferred' : 'available');
  });
  updater.on('download-progress', value => {
    if (!busy) return;
    const percent = Math.max(0, Math.min(100, Math.round(value.percent || 0)));
    progress(percent);
    send('downloading', { percent, bytesPerSecond: value.bytesPerSecond, transferred: value.transferred, total: value.total });
  });
  updater.on('update-downloaded', info => {
    if (!busy || info.version !== offered?.version) return;
    downloaded = info;
    progress(null);
    send('downloaded');
    void offerInstall();
  });
  // Promises from check/download handle their own failures. The emitter also needs a listener.
  updater.on('error', () => {});
  void check();
  const interval = setInterval(check, betaInterval);
  interval.unref();
  return {
    check() {
      if (!busy && !downloaded) deferredVersion = undefined;
      return downloaded ? send('downloaded') : check();
    },
    defer() {
      if (!offered || busy || downloaded) return;
      deferredVersion = offered.version;
      send('deferred');
    },
    async download() {
      if (busy || checking || !offered || downloaded) return;
      busy = true;
      send('downloading', { percent: 0 });
      try { await updater.downloadUpdate(); }
      catch (error) { fail(error); }
      finally { busy = false; }
    },
    install: offerInstall,
    dispose: () => clearInterval(interval),
  };
}

module.exports = { betaInterval, releaseNotes, releaseDetails, startBetaUpdates, updateChannels };
