'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { join } = require('node:path');
const { promisify } = require('node:util');

const checkAuthenticode = promisify(execFile);
const checkScript = [
  '$ErrorActionPreference = "Stop"',
  '$signature = Get-AuthenticodeSignature -LiteralPath $env:FRAKTUM_UPDATE_FILE',
  'if ($signature.Status -ne "Valid" -or $signature.SignerCertificate.Subject -cne $env:FRAKTUM_UPDATE_PUBLISHER) { exit 1 }',
].join('; ');

async function verifyBetaSignature(publishers, installer) {
  try {
    if (publishers.length !== 1 || !publishers[0] || !installer) throw new Error('Missing signature configuration');
    await checkAuthenticode(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', checkScript], {
        timeout: 20000, windowsHide: true,
        env: { ...process.env, PSModulePath: '', FRAKTUM_UPDATE_FILE: installer, FRAKTUM_UPDATE_PUBLISHER: publishers[0] },
      });
    return null;
  } catch {
    return 'Не удалось подтвердить доверенную подпись обновления Public Beta.';
  }
}

async function verifyBetaDownload(info, publisher) {
  const sha512 = info.files?.find(file => /\.exe$/i.test(file.url))?.sha512;
  if (!info.downloadedFile || !/^[A-Za-z0-9+/]{86}==$/.test(sha512 ?? '')) {
    throw new Error('Отсутствует контрольная сумма SHA-512 установщика.');
  }
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(info.downloadedFile)) hash.update(chunk);
  if (hash.digest('base64') !== sha512) throw new Error('Контрольная сумма установщика не совпадает.');
  const error = await verifyBetaSignature([publisher], info.downloadedFile);
  if (error) throw new Error(error);
}

module.exports = { verifyBetaSignature, verifyBetaDownload };
