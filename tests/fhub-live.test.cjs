'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');

test('concurrent Yjs operations converge, undo remains local, and durable state can be reopened', async () => {
  const { materialize, encodeUpdate, decodeUpdate } = await import('../supabase/functions/fhub-github/live.mjs');
  const source = new Y.Doc();
  source.getText('source').insert(0,'first\nsecond\nthird');
  const state = encodeUpdate(Y.encodeStateAsUpdate(source));
  const clients = Array.from({length:3}, () => {
    const doc = new Y.Doc();
    doc.getText('source');
    Y.applyUpdate(doc,decodeUpdate(state));
    return doc;
  });
  const origin = {};
  const undo = new Y.UndoManager(clients[0].getText('source'), { trackedOrigins:new Set([origin]) });
  const updates = clients.map((doc,index) => {
    const before = Y.encodeStateVector(doc);
    doc.transact(()=>doc.getText('source').insert([0,6,13][index],String(index)),origin);
    return encodeUpdate(Y.encodeStateAsUpdate(doc,before));
  });
  const combined = materialize(Y,{state},updates.toReversed());
  clients.forEach((doc)=>Y.applyUpdate(doc,decodeUpdate(combined.state)));
  assert(clients.every((doc)=>doc.getText('source').toString()===combined.text));
  const beforeUndo=Y.encodeStateVector(clients[0]);
  undo.undo();
  const undone=materialize(Y,{state:combined.state},[],encodeUpdate(Y.encodeStateAsUpdate(clients[0],beforeUndo)));
  assert.equal(undone.text,'first\n1second\n2third');
  undo.destroy();
  clients.forEach((doc)=>doc.destroy());
  source.destroy();
});

test('GitHub publication requires the reviewed head twice and creates a new ref without updating an existing ref', async () => {
  const { publishWorkingCopy } = await import('../supabase/functions/fhub-github/live.mjs');
  const base='a'.repeat(40), commit='b'.repeat(40), tree='c'.repeat(40);
  const room={branch:'work/feature',base_sha:base};
  const calls=[];
  let advanceOnSecondRead=true, reads=0;
  const get=async (path)=>{
    calls.push(['GET',path]);
    return path.startsWith('/git/ref/') ? {object:{sha:++reads===2&&advanceOnSecondRead?commit:base}} : {tree:{sha:tree}};
  };
  const write=async(path,body)=>{calls.push(['POST',path,body]);return {sha:path.endsWith('trees')?tree:commit};};
  const input={get,write,room,output:'fhub-live/review',message:'Review',entries:[{path:'app.js',content:'export {}',mode:'100644',type:'blob'}]};
  await assert.rejects(publishWorkingCopy(input),{status:409});
  assert.equal(calls.some((item)=>item[1]==='/git/refs'),false);
  calls.length=0; advanceOnSecondRead=false;
  assert.equal(await publishWorkingCopy(input),commit);
  assert.deepEqual(calls.at(-1),['POST','/git/refs',{ref:'refs/heads/fhub-live/review',sha:commit}]);
});

test('Live rejects dangerous paths and blocks common secret filenames', async () => {
  const { livePath, excludedPath, materialize, encodeUpdate } = await import('../supabase/functions/fhub-github/live.mjs');
  for (const path of ['a/../b','/root/.env','a/.git/config','a/.GiT/config','a\\a','a/name.','a/C:a.js']) {
    assert.throws(()=>livePath(path),{status:400});
  }
  for (const path of ['.env','api/.env.local','keys/server.pem','config/credentials.json']) assert(excludedPath(path));
  assert.equal(livePath('src/feature.tsx'),'src/feature.tsx');
  const document = new Y.Doc();
  document.getText('source').insertEmbed(0,{ html:'<script />' });
  assert.throws(()=>materialize(Y,{state:encodeUpdate(Y.encodeStateAsUpdate(document))}),{status:400});
  document.destroy();
});
