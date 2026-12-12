'use strict';

const { maxArchive } = require('./catalog.cjs');

const bucket = 'fhub-tcg-builds';
const projectPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function developerBuilds(connection, project) {
  if (!connection || !projectPattern.test(project)) throw new Error('Войдите в FHub и выберите проект Fraktum TCG');
  const { client, config } = connection;
  const permitted = await client.rpc('fhub_can_read_tcg_builds', { project });
  if (permitted.error || permitted.data !== true) throw new Error('Закрытый канал сборок недоступен для этого проекта или аккаунта');
  const storage = client.storage.from(bucket);
  const index = await storage.download(`${project}/index.json`);
  if (index.error || !index.data || index.data.size > 128 * 1024) throw new Error('Закрытый каталог сборок пока недоступен');
  const entries = JSON.parse(await index.data.text());
  if (entries.schema !== 1 || !Array.isArray(entries.runs) || entries.runs.length > 40) throw new Error('Некорректный закрытый каталог');
  return entries.runs.map(run => {
    if (!/^[1-9]\d{0,19}$/.test(run.id) || !/^[a-f0-9]{40}$/.test(run.sha) || !['success', 'failure'].includes(run.result) ||
        typeof run.branch !== 'string' || run.branch.length > 250 ||
        typeof run.builtAt !== 'string' || !Number.isFinite(Date.parse(run.builtAt))) throw new Error('Некорректная запись закрытой сборки');
    const info = { id: run.id, sha: run.sha, branch: run.branch, result: run.result, builtAt: run.builtAt,
      author: typeof run.author === 'string' ? run.author.slice(0, 100) : '',
      title: typeof run.title === 'string' ? run.title.slice(0, 220) : '',
      url: `https://github.com/sonor71/Fraktum-tcg-alfa/actions/runs/${run.id}` };
    if (run.result === 'failure') return info;
    const archive = run.archive;
    if (!Number.isSafeInteger(archive?.size) || archive.size < 1 || archive.size > maxArchive ||
        !/^[a-f0-9]{64}$/.test(archive.sha256) || !Number.isSafeInteger(archive.unpacked) ||
        archive.unpacked < 1 || archive.unpacked > 4 * maxArchive) throw new Error('Некорректный архив закрытой сборки');
    const version = `dev-${run.id}`;
    return { ...info, version, channel: 'developer', size: archive.size, sha256: archive.sha256, unpacked: archive.unpacked,
      async resolveDownload() {
        const name = `${project}/${version}.zip`;
        const response = await storage.createSignedUrl(name, 120);
        if (response.error || !response.data?.signedUrl) throw new Error('Доступ к архиву закрытой сборки отозван');
        const origin = new URL(config.url).origin;
        const pathname = `/storage/v1/object/sign/${bucket}/${name}`;
        return { url: response.data.signedUrl, allowDownload: value => value.origin === origin && value.pathname === pathname };
      } };
  }).sort((a, b) => Date.parse(b.builtAt) - Date.parse(a.builtAt));
}

function visibleDeveloperBuilds(records) {
  return records.map(({ resolveDownload: _private, ...record }) => record);
}

module.exports = { developerBuilds, visibleDeveloperBuilds };
