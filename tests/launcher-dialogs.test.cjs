'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { launcherDialogs } = require('../launcher-dialogs.cjs');
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('parented native dialogs restore the originating window and contents after dismissal', async () => {
  let focused = true;
  let restored = 0;
  let contentsRestored = 0;
  const window = {
    isDestroyed: () => false, isMinimized: () => false, isVisible: () => true,
    isFocused: () => focused, focus() { focused = true; restored++; },
    webContents: { isFocused: () => true, isDestroyed: () => false, focus() { contentsRestored++; } },
  };
  const dialogs = launcherDialogs({ async showOpenDialog(parent) {
    assert.equal(parent, window);
    focused = false;
    return { canceled: true };
  } }, () => null);
  assert.deepEqual(await dialogs.showOpenDialog(window, {}), { canceled: true });
  await nextTurn();
  assert.equal(restored, 1);
  assert.equal(contentsRestored, 1);
});

test('native dismissal leaves a different active Electron window alone', async () => {
  const unexpectedFocus = () => assert.fail('Focused the wrong window');
  const window = {
    isDestroyed: () => false, isMinimized: () => false, isVisible: () => true,
    isFocused: () => true, focus: unexpectedFocus,
    webContents: { isFocused: () => true, isDestroyed: () => false, focus: unexpectedFocus },
  };
  const dialogs = launcherDialogs({ async showSaveDialog() { return { canceled: true }; } }, () => ({}));
  await dialogs.showSaveDialog(window, {});
  await nextTurn();
});
