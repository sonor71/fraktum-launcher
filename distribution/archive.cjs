'use strict';

const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const yauzl = require('yauzl');

const open = promisify(yauzl.open);
const maxFiles = 30000;
function validPath(name) {
  return typeof name === 'string' && name.length <= 2048 && name.split('/').every(part =>
    part.length > 0 && part.length <= 230 && !/^\.|[. ]$|[\\<>:"|?*\x00-\x1f\x7f]|^(?:con|nul|aux|prn|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part) &&
    !['node_modules'].includes(part.toLowerCase()));
}

async function extractArchive(source, destination, { maxBytes, signal, entry }) {
  const zip = await open(source, { lazyEntries: true, autoClose: false, strictFileNames: true });
  const inventory = [];
  const paths = new Set();
  let size = 0;
  try {
    await new Promise((resolve, reject) => {
      zip.once('error', reject);
      zip.once('end', resolve);
      if (zip.entryCount > maxFiles) { reject(new Error('В архиве слишком много файлов')); return; }
      zip.on('entry', async (file) => {
        try {
          signal.throwIfAborted();
          const name = file.fileName.replace(/\/$/, '');
          const folded = name.normalize('NFKC').toLowerCase();
          const type = (file.externalFileAttributes >>> 16) & 0xf000;
          const directory = file.fileName.endsWith('/');
          // Previous published Vite builds contain an empty or newline-only source-control marker.
          const parent = name.split('/').slice(0, -1).join('/');
          if (!directory && file.uncompressedSize <= 1 && (type === 0 || type === 0x8000) &&
              name.split('/').at(-1) === '.gitkeep' && (!parent || validPath(parent))) {
            zip.readEntry();
            return;
          }
          if (!validPath(name) || paths.has(folded) || ![0, directory ? 0x4000 : 0x8000].includes(type)) {
            throw new Error('Архив содержит недопустимый путь или тип файла');
          }
          paths.add(folded);
          if ((size += file.uncompressedSize) > maxBytes) throw new Error('Распакованный архив превышает лимит');
          const target = path.join(destination, ...name.split('/'));
          if (directory) await fs.mkdir(target, { recursive: true });
          else {
            await fs.mkdir(path.dirname(target), { recursive: true });
            const stream = await promisify(zip.openReadStream.bind(zip))(file);
            const hash = createHash('sha256');
            const inspect = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } });
            await pipeline(stream, inspect, createWriteStream(target, { flags: 'wx' }), { signal });
            inventory.push([name, hash.digest('hex')]);
          }
          zip.readEntry();
        } catch (error) { reject(error); }
      });
      zip.readEntry();
    });
    if (!inventory.some(([name]) => name === entry)) throw new Error('В пакете отсутствует точка запуска игры');
    return inventory;
  } finally { zip.close(); }
}

async function verifyFiles(root, inventory) {
  const actualRoot = await fs.realpath(root);
  for (const [name, digest] of inventory) {
    if (!validPath(name) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Каталог установленных файлов повреждён');
    const file = path.join(root, ...name.split('/'));
    const resolved = await fs.realpath(file);
    if (path.relative(actualRoot, resolved) !== path.relative(root, file) || !(await fs.lstat(file)).isFile()) {
      throw new Error('Расположение файла изменилось');
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest('hex') !== digest) throw new Error(`Повреждён файл ${name}`);
  }
}

module.exports = { validPath, extractArchive, verifyFiles };
