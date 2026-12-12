'use strict';

const { createHash } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const { stat } = require('node:fs/promises');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const githubHosts = new Set(['github.com', 'api.github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const githubTarget = url => githubHosts.has(url.hostname);
async function request(url, { signal, allowed = githubTarget, fetcher = fetch, offset = 0 } = {}) {
  for (let hop = 0; hop < 6; hop += 1) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.port || target.username || target.password || !allowed(target)) {
      throw new Error('Провайдер сборки вернул недопустимый адрес');
    }
    const response = await fetcher(target, { signal, redirect: 'manual', headers: {
      'User-Agent': 'Fraktum-Launcher', 'Accept-Encoding': 'identity', ...(offset ? { Range: `bytes=${offset}-` } : {}),
    } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const next = response.headers.get('location');
      if (!next) break;
      url = new URL(next, target);
      continue;
    }
    if ((response.status === 200 || (offset && response.status === 206)) && response.body) return response;
    await response.body?.cancel();
    throw new Error(`Сервис сборок недоступен (HTTP ${response.status})`);
  }
  throw new Error('Слишком много перенаправлений от сервиса сборок');
}

async function remoteJson(url, { limit = 512 * 1024, digest, signal = AbortSignal.timeout(15000), ...options } = {}) {
  const chunks = [];
  let size = 0;
  const response = await request(url, { ...options, signal });
  for await (const chunk of Readable.fromWeb(response.body)) {
    size += chunk.length;
    if (size > limit) throw new Error('Ответ сервиса сборок превышает лимит');
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  if (digest && createHash('sha256').update(data).digest('hex') !== digest) throw new Error('Контрольная сумма манифеста не совпала');
  return JSON.parse(data.toString('utf8'));
}

async function downloadArchive(record, destination, { signal, report, resume = false, ...options }) {
  const hash = createHash('sha256');
  const start = Date.now();
  let stamp = start;
  let offset = resume ? await stat(destination).then(file => file.size, (error) => {
    if (error.code !== 'ENOENT') throw error;
    return 0;
  }) : 0;
  if (offset >= record.size) offset = 0;
  const response = await request(record.url, { ...options, signal, offset });
  if (response.status === 206) {
    if (response.headers.get('content-range') !== `bytes ${offset}-${record.size - 1}/${record.size}`) {
      await response.body.cancel();
      throw new Error('Сервис вернул неверный диапазон архива');
    }
    for await (const chunk of createReadStream(destination, { signal })) hash.update(chunk);
  } else offset = 0;
  let transferred = offset;
  const inspect = new Transform({
    transform(chunk, _encoding, callback) {
      transferred += chunk.length;
      if (transferred > record.size) return callback(new Error('Архив превышает размер из манифеста'));
      hash.update(chunk);
      const now = Date.now();
      if (now - stamp >= 150 || transferred === record.size) {
        const bytesPerSecond = Math.round((transferred - offset) / Math.max(0.1, (now - start) / 1000));
        report({ transferred, total: record.size, percent: transferred * 100 / record.size, bytesPerSecond });
        stamp = now;
      }
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), inspect,
    createWriteStream(destination, { flags: offset ? 'a' : resume ? 'w' : 'wx' }), { signal });
  if (transferred !== record.size || hash.digest('hex') !== record.sha256) {
    throw new Error('Контрольная сумма или размер архива не совпали');
  }
}

module.exports = { remoteJson, downloadArchive };
