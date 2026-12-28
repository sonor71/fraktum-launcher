'use strict';

const { betaInterval, releaseDetails } = require('./beta-updates.cjs');
const repository = 'sonor71/fraktum-launcher';
const releasesUrl = 'https://api.github.com/repos/' + repository + '/releases?per_page=30';
const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function latestManualBeta(releases) {
  if (!Array.isArray(releases)) throw new Error('Invalid release list');
  let latest;
  for (const release of releases) {
    if (release?.draft !== false || typeof release.tag_name !== 'string') continue;
    const version = /^launcher-(.+)-beta$/.exec(release.tag_name)?.[1];
    if (!versionPattern.test(version ?? '')) continue;
    const file = 'Fraktum-Launcher-Setup-' + version + '.exe';
    const url = 'https://github.com/' + repository + '/releases/download/' + release.tag_name + '/' + file;
    if (!Array.isArray(release.assets)) continue;
    const asset = release.assets.find(asset => asset?.name === file && asset.state === 'uploaded' &&
      asset.browser_download_url === url && Number.isSafeInteger(asset.size) && asset.size > 0);
    if (!asset || (latest && compareVersions(version, latest.version) <= 0)) continue;
    latest = {
      ...releaseDetails({ version, releaseName: release.name, releaseNotes: typeof release.body === 'string' ? release.body : '',
        releaseDate: release.published_at, files: [{ url, size: asset.size }] }),
      url,
    };
  }
  if (!latest) throw new Error('No downloadable Public Beta release');
  return latest;
}

function startManualBetaUpdates({ currentVersion, request, notify, open, report }) {
  let offered;
  let deferredVersion;
  let checking;
  const send = (state, details = {}) => notify({ ...details, state, manual: true });

  function check() {
    if (checking) return checking;
    send('checking');
    checking = Promise.resolve().then(async () => {
      const response = await request(releasesUrl, {
        headers: { Accept: 'application/vnd.github+json' }, redirect: 'error', signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new Error('Release check returned HTTP ' + response.status);
      const { url, ...details } = latestManualBeta(await response.json());
      if (compareVersions(details.version, currentVersion) <= 0) {
        offered = undefined;
        send('none');
        return;
      }
      offered = { url, details };
      send(details.version === deferredVersion ? 'deferred' : 'available', details);
    }).catch(error => {
      offered = undefined;
      send('error');
      report(error);
    }).finally(() => { checking = undefined; });
    return checking;
  }

  void check();
  const interval = setInterval(check, betaInterval);
  interval.unref();
  return {
    check() {
      deferredVersion = undefined;
      return check();
    },
    defer() {
      if (!offered) return;
      deferredVersion = offered.details.version;
      send('deferred', offered.details);
    },
    async download() {
      if (!offered || checking) return;
      try { await open(offered.url); }
      catch (error) {
        send('error', offered.details);
        report(error);
      }
    },
    dispose: () => clearInterval(interval),
  };
}

module.exports = { latestManualBeta, startManualBetaUpdates };
