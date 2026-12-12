'use strict';

const repository = 'sonor71/Fraktum-tcg-alfa';
const games = Object.freeze({
  cards: Object.freeze({ id: 'fraktum-tcg', repository, entry: 'index.html', title: 'Fraktum TCG' }),
});
const tagPattern = /^game-v(\d{1,5}\.\d{1,5}\.\d{1,6})$/;
const digestPattern = /^[a-f0-9]{64}$/;
const maxArchive = 1024 ** 3;

function compareVersion(a, b) {
  const values = item => String(item || '').replace(/^game-v/, '').split('.').map(Number);
  const left = values(a), right = values(b);
  return (left[0] - right[0] || left[1] - right[1] || left[2] - right[2]) || 0;
}

function readPublicRelease(item, game) {
  const match = tagPattern.exec(item?.tag_name);
  if (!match || item.draft || item.prerelease) return null;
  const version = match[1];
  const name = `fraktum-game-v${version}.zip`;
  const base = `https://github.com/${game.repository}/releases/download/${item.tag_name}/`;
  const archive = item.assets?.find(asset => asset.name === name && asset.browser_download_url === base + name);
  if (!archive || !Number.isSafeInteger(archive.size) || archive.size < 1 || archive.size > maxArchive ||
      !digestPattern.test(archive.digest?.replace(/^sha256:/, '') || '') || !archive.digest.startsWith('sha256:')) return null;
  const manifest = item.assets.find(asset => asset.browser_download_url === base + 'fraktum-distribution.json' &&
    asset.size > 0 && asset.size <= 65536 && /^sha256:[a-f0-9]{64}$/.test(asset.digest));
  return { version, tag: item.tag_name, size: archive.size, sha256: archive.digest.slice(7), url: base + name,
    publishedAt: typeof item.published_at === 'string' ? item.published_at : null, channel: 'public-beta',
    manifest: manifest && { url: base + 'fraktum-distribution.json', sha256: manifest.digest.slice(7) } };
}

function readNotes(manifest, item, game) {
  if (manifest.schema !== 1 || manifest.game !== game.id || manifest.version !== item.version ||
      manifest.archive?.sha256 !== item.sha256 || manifest.archive?.size !== item.size ||
      !Number.isSafeInteger(manifest.unpacked) || manifest.unpacked <= 0 || manifest.unpacked > 4 * maxArchive) {
    throw new Error('Манифест игры не соответствует архиву');
  }
  const clean = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
  const notes = Object.fromEntries(['features', 'fixes', 'balance', 'cards', 'visuals', 'technical'].map(key =>
    [key, Array.isArray(manifest.notes?.[key]) ? manifest.notes[key].slice(0, 20).map(value => clean(value, 500)).filter(Boolean) : []]));
  return { ...item, title: clean(manifest.title, 120), notes, unpacked: manifest.unpacked };
}

module.exports = { games, maxArchive, compareVersion, readPublicRelease, readNotes };
