'use strict';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeCredential(value, expectedUserId) {
  if (!value || typeof value !== 'object' || !UUID.test(value.userId || '') ||
      (expectedUserId && expectedUserId !== value.userId) ||
      typeof value.accessToken !== 'string' || value.accessToken.length > 16384 ||
      !/^[-\w]+\.[-\w]+\.[-\w]+$/.test(value.accessToken) ||
      !Number.isFinite(value.expiresAt) || value.expiresAt <= Math.floor(Date.now() / 1000)) return null;
  return { userId: value.userId, accessToken: value.accessToken, expiresAt: value.expiresAt };
}

function accountPartition(userId) {
  if (!UUID.test(userId || '')) throw new Error('Некорректный ID аккаунта');
  return 'persist:fraktum-tcg-tatnet-' + userId.toLowerCase();
}

function gameStoragePartition(credential, isTatNet) {
  if (credential) return accountPartition(credential.userId);
  return isTatNet ? 'persist:fraktum-tcg-offline' : 'persist:fraktum-tcg';
}

function trustedGameFrame(event, gameWindow, origin) {
  if (!gameWindow || gameWindow.isDestroyed() || !origin ||
      event.sender !== gameWindow.webContents ||
      event.senderFrame !== gameWindow.webContents.mainFrame) return false;
  try {
    const url = new URL(event.senderFrame.url);
    return url.origin === origin && (url.pathname === '/' || url.pathname === '/index.html') &&
      !url.username && !url.password;
  } catch { return false; }
}

function supportsGameAuth(record, marker) {
  return record?.channel === 'public-beta' && !record.legacy && !record.project &&
    marker?.protocol === 1 &&
    Array.isArray(record.inventory) && record.inventory.some(([name]) => name === 'fraktum-auth-bridge.json');
}

module.exports = { normalizeCredential, accountPartition, gameStoragePartition, trustedGameFrame, supportsGameAuth };
