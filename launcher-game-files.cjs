'use strict';

const fs = require('node:fs/promises');
const { createWriteStream }=require('node:fs');
const path = require('node:path');
const { pipeline }=require('node:stream/promises');
const yauzl=require('yauzl');

function entryFile(entry) {
  const name=entry.fileName;
  const mode=(entry.externalFileAttributes>>>16)&0xf000;
  const directory=name.endsWith('/')||mode===0x4000||
    ((entry.versionMadeBy>>>8)===0&&Boolean(entry.externalFileAttributes&0x10));
  const parts=name.replace(/\/$/,'').split('/');
  if(![0,0x4000,0x8000].includes(mode)||entry.isEncrypted?.()||
      parts.some((part)=>!part||part==='.'||part==='..'||/[\x00-\x1f\\<>:"|?*]|[. ]$/.test(part)||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('В архиве есть недопустимый путь или тип файла.');
  }
  return {parts,directory};
}

function isInside(root, target) {
  const relative=path.relative(root,target);
  return relative!==''&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
}

async function unpack(zipPath,staging) {
  const zip=await yauzl.openPromise(zipPath,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true});
  let bytes=0;
  try {
    if(zip.entryCount>30000)throw new Error('В архиве игры слишком много файлов.');
    for await(const entry of zip.eachEntry()){
      const {parts,directory}=entryFile(entry);
      const target=path.resolve(staging,...parts);
      if(!isInside(staging,target))throw new Error('Путь архива выходит за каталог игры.');
      if(directory){await fs.mkdir(target,{recursive:true});continue;}
      bytes+=entry.uncompressedSize;
      if(entry.uncompressedSize>1024**3||bytes>3*1024**3)throw new Error('Распакованная игра превышает лимит.');
      await fs.mkdir(path.dirname(target),{recursive:true});
      await pipeline(await zip.openReadStreamPromise(entry),createWriteStream(target,{flags:'wx',mode:0o600}));
    }
  } finally { zip.close(); }
}

async function installGameArchive(zipPath,destination) {
  const staging=await fs.mkdtemp(path.join(path.dirname(destination),'game-staging-'));
  const previous=destination+'.previous';
  try {
    let hadPrevious;
    try{hadPrevious=(await fs.lstat(destination)).isDirectory();}
    catch(error){if(error.code!=='ENOENT')throw error;}
    if(hadPrevious)await fs.rm(previous,{recursive:true,force:true});
    await unpack(zipPath,staging);
    const index=await fs.stat(path.join(staging,'index.html')).catch(()=>null);
    if(!index?.isFile()||!index.size)throw new Error('В архиве нет готовой игры с index.html в корне.');
    if(hadPrevious)await fs.rename(destination,previous);
    try { await fs.rename(staging,destination); }
    catch(error) {
      if(hadPrevious)await fs.rename(previous,destination);
      throw error;
    }
    await fs.rm(previous,{recursive:true,force:true}).catch(()=>{});
  } finally {await fs.rm(staging,{recursive:true,force:true}).catch(()=>{});}
}

function redirectHeaders(origin,target,headers) {
  return new URL(origin).origin===new URL(target).origin?headers:{};
}

function githubCredentials(url,headers) {
  const target=new URL(url);
  return target.protocol==='https:'&&['github.com','api.github.com'].includes(target.host)?headers:{};
}

module.exports={installGameArchive,entryFile,isInside,redirectHeaders,githubCredentials};
