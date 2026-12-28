'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const WebSocket = require('ws');

async function waitFor(probe) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await delay(200);
  }
  throw new Error('Public Beta window or update controls did not become ready');
}

async function testCheckButton() {
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const executable = resolve('dist-beta/win-unpacked/Fraktum Launcher Public Beta.exe');
  const child = spawn(executable, ['--profile=beta-check-ci', '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + port], { stdio: 'ignore' });
  let connection;
  try {
    const page = await waitFor(async () => {
      try {
        const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
        return pages.find(entry => entry.type === 'page' && entry.url.endsWith('/index.html'));
      } catch { return undefined; }
    });
    connection = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      connection.once('open', resolve);
      connection.once('error', reject);
    });
    let id = 0;
    function evaluate(expression) {
      return new Promise((resolve, reject) => {
        const request = ++id;
        const timer = setTimeout(() => {
          connection.off('message', receive);
          reject(new Error('Electron did not answer the update UI check'));
        }, 20000);
        function receive(raw) {
          const result = JSON.parse(raw);
          if (result.id !== request) return;
          clearTimeout(timer);
          connection.off('message', receive);
          if (result.error || result.result?.exceptionDetails) reject(new Error(result.result?.exceptionDetails?.text || result.error.message));
          else resolve(result.result.result.value);
        }
        connection.on('message', receive);
        connection.send(JSON.stringify({ id: request, method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true } }));
      });
    }

    await waitFor(() => evaluate(`Boolean(document.querySelector('#publicBetaUpdates:not(.hidden)') &&
      !document.querySelector('#btnCheckBetaUpdate').disabled)`));
    const status = await evaluate(`new Promise(resolve => {
      const label = document.getElementById('publicBetaUpdateStatus');
      let checked = false;
      const observer = new MutationObserver(() => {
        const text = label.textContent;
        if (text.includes('Проверяем обновления')) checked = true;
        else if (checked) {
          observer.disconnect();
          resolve(text);
        }
      });
      observer.observe(label, { childList: true, characterData: true, subtree: true });
      document.getElementById('modal').showModal();
      document.getElementById('tabSettingsBtn').click();
      document.getElementById('btnCheckBetaUpdate').click();
    })`);
    assert.match(status, /Установлено 1\.5\.1.*(?:Установлена актуальная версия|Доступна версия)/);
    console.log('PASS Windows: проверка обновлений из настроек 1.5.1', status);
  } finally {
    connection?.close();
    child.kill();
  }
}

testCheckButton().catch(error => { console.error(error); process.exitCode = 1; });
