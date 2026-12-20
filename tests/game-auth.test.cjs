'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCredential, accountPartition, gameStoragePartition, trustedGameFrame, supportsGameAuth } = require('../distribution/game-auth.cjs');
const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
const credential = () => ({userId:a, accessToken:'header.payload.signature', expiresAt: Math.floor(Date.now()/1000)+3600, refreshToken:'must-not-cross'});

test('accepts only current, matching credential and excludes refresh token', () => {
  const valid = credential();
  assert.deepEqual(normalizeCredential(valid, a), {userId:a,accessToken:valid.accessToken,expiresAt:valid.expiresAt});
  assert.equal(normalizeCredential(valid, b), null);
  assert.equal(normalizeCredential({...valid,expiresAt:0}), null);
  assert.equal(normalizeCredential({...valid,accessToken:'bad'}), null);
});
test('account partitions cannot share local storage', () => {
  assert.notEqual(accountPartition(a), accountPartition(b));
  assert.equal(accountPartition(a), 'persist:fraktum-tcg-tatnet-'+a);
  assert.throws(() => accountPartition('../untrusted'));
});
test('only the exact game main frame at its loopback origin can request auth', () => {
  const origin='http://127.0.0.1:12345';
  const frame={url:origin+'/?fraktumMode=tatnet#/'};
  const contents={mainFrame:frame};
  const win={isDestroyed:()=>false,webContents:contents};
  assert.equal(trustedGameFrame({sender:contents,senderFrame:frame},win,origin),true);
  assert.equal(trustedGameFrame({sender:contents,senderFrame:{url:frame.url}},win,origin),false);
  assert.equal(trustedGameFrame({sender:{},senderFrame:frame},win,origin),false);
  frame.url='https://example.com/';
  assert.equal(trustedGameFrame({sender:contents,senderFrame:frame},win,origin),false);
});
test('developer, legacy and unmarked builds cannot obtain TatNet credentials', () => {
  const record={channel:'public-beta',inventory:[['fraktum-auth-bridge.json','hash']]};
  assert.equal(supportsGameAuth(record,{protocol:1}),true);
  for (const bad of [{...record,channel:'developer'},{...record,legacy:true},{...record,project:'dev'},{...record,inventory:[]}]) {
    assert.equal(supportsGameAuth(bad,{protocol:1}),false);
  }
  assert.equal(supportsGameAuth(record,{protocol:2}),false);
});

test('legacy saves keep their original partition and TatNet accounts remain isolated', () => {
  const guest = 'persist:fraktum-tcg-offline';
  const userA = { userId: '11111111-1111-4111-8111-111111111111' };
  const userB = { userId: '22222222-2222-4222-8222-222222222222' };
  assert.equal(gameStoragePartition(null, false), 'persist:fraktum-tcg');
  assert.equal(gameStoragePartition(null, true), guest);
  assert.notEqual(gameStoragePartition(userA, true), gameStoragePartition(userB, true));
  assert.notEqual(gameStoragePartition(userA, true), guest);
});
