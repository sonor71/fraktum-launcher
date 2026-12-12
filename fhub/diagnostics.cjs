'use strict';

const { createSocket } = require('node:dgram');
const { randomBytes } = require('node:crypto');
const { resolveLauncherAuth, TATNET_TEST } = require('./launcher-auth.cjs');
const { resolveFHubConfig } = require('./config.cjs');

const magicCookie = 0x2112a442;

function checkStun(host, port, timeout = 4000) {
  return new Promise(resolve => {
    const socket = createSocket('udp4');
    const request = Buffer.alloc(20);
    request.writeUInt16BE(0x0001);
    request.writeUInt32BE(magicCookie, 4);
    randomBytes(12).copy(request, 8);
    let finished = false;
    const timer = setTimeout(() => finish(false), timeout);
    function finish(ok) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* DNS may have failed before bind. */ }
      resolve(ok);
    }
    socket.once('error', () => finish(false));
    socket.on('message', response => {
      if (response.length >= 20 && response.readUInt16BE() === 0x0101 &&
          response.readUInt16BE(2) === response.length - 20 &&
          response.subarray(4, 20).equals(request.subarray(4, 20))) finish(true);
    });
    socket.connect(port, host, () => {
      if (!finished) socket.send(request, error => { if (error) finish(false); });
    });
  });
}

async function checkHttp(name, url, expected, options = {}) {
  const started = Date.now();
  try {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(6000), redirect: 'error' });
    if (response.body) await response.body.cancel();
    return { name, url, ok: response.status === expected, status: response.status, ms: Date.now() - started };
  } catch (error) {
    return { name, url, ok: false, detail: error.name === 'TimeoutError' ? 'Истекло время ожидания' : 'Ошибка DNS, TLS или сети' };
  }
}

async function diagnoseServers(config) {
  const launcher = resolveLauncherAuth();
  const fhub = resolveFHubConfig(config);
  const checks = [checkHttp('Supabase Auth', launcher.url + '/auth/v1/health', 200, { headers: { apikey: launcher.key } })];
  if (launcher.backend === 'tatnet') {
    const origin = fhub.functionsOrigin || fhub.url;
    const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
    for (const [name, path] of [['FHub GitHub и Live', 'fhub-github'], ['FHub ICE', 'fhub-comms-ice']]) {
      checks.push(checkHttp(name, origin + '/functions/v1/' + path, 401, post));
    }
    if (fhub.commsStun) {
      const stun = new URL(fhub.commsStun.replace(/^stun:/, 'udp://'));
      checks.push(checkStun(stun.hostname, Number(stun.port)).then(ok => ({
        name: 'STUN (UDP)', url: fhub.commsStun, ok, detail: ok ? 'Ответ получен' : 'Ответ не получен',
      })));
    }
  }
  return { backend: launcher.backend, checks: await Promise.all(checks), turn: fhub.commsStun ? TATNET_TEST.turn : null };
}

module.exports = { diagnoseServers, checkStun };
