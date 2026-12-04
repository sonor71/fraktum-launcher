'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');

const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, DB_URL } = process.env;
if (!API_URL || !ANON_KEY || !SERVICE_ROLE_KEY || !DB_URL || new URL(API_URL).hostname !== '127.0.0.1'
    || new URL(DB_URL).hostname !== '127.0.0.1') {
  throw new Error('Use an isolated local Supabase instance. Load its environment with supabase status -o env.');
}

const options = { auth: { persistSession: false, autoRefreshToken: false }, realtime: { transport: WebSocket } };
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const suffix = randomUUID();

function data(response) {
  assert.ifError(response.error);
  return response.data;
}

async function newAccount(name) {
  const email = `${name}+${suffix}@example.org`;
  const { user } = data(await service.auth.admin.createUser({ email, role: 'authenticated', email_confirm: true }));
  const link = data(await service.auth.admin.generateLink({ type: 'magiclink', email }));
  const client = createClient(API_URL, ANON_KEY, options);
  const { session } = data(await client.auth.verifyOtp({ type: 'magiclink', token_hash: link.properties.hashed_token }));
  await client.realtime.setAuth(session.access_token);
  return { client, id: user.id };
}

async function save(client, input) {
  return data(await client.rpc('fhub_save_entry', {
    entry_kind: input.kind, entry_project: input.project_id || null, entry_parent: input.parent_id || null,
    entry_title: input.title, entry_body: input.body || '', entry_attrs: input.attrs,
    entry_id: input.id || null, expected_revision: input.revision || null, remove_entry: false,
  }));
}

async function newVersion(client, project, name, content) {
  const bytes = Buffer.from(content);
  const reservation = data(await client.rpc('fhub_reserve_file', {
    target_project: project, target_folder: null, filename: name, bytes: bytes.length, message: 'Integration test',
  }));
  const source = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
  data(await client.storage.from('fhub-files').upload(reservation.object_key, source, {
    contentType: 'application/octet-stream', duplex: 'half',
  }));
  return data(await client.rpc('fhub_finish_file', { version_id: reservation.id }));
}

async function main() {
  const owner = await newAccount('owner');
  const developer = await newAccount('developer');
  const observer = await newAccount('observer');
  const outsider = await newAccount('outsider');
  assert.match(owner.id, /^[a-f0-9-]{36}$/);
  execFileSync('psql', [DB_URL, '-v', 'ON_ERROR_STOP=1', '-c',
    `insert into public.fhub_members(id,name,role) values ('${owner.id}','CI owner','owner');`],
  { stdio: 'pipe' });

  const project = await save(owner.client, { kind: 'project', title: `Integration project ${suffix}`, attrs: { status: 'active' } });
  for (const [role, member] of [['developer', developer], ['observer', observer]]) {
    data(await owner.client.rpc('fhub_set_member', { member_id: member.id, member_name: role, member_role: role, member_active: true }));
    data(await owner.client.rpc('fhub_set_project_member', { target_project: project.id, target_member: member.id, granted: true }));
  }
  assert.deepEqual(data(await outsider.client.from('fhub_entries').select('id')), []);

  const first = await newVersion(developer.client, project.id, 'sample.txt', 'first content');
  const second = await newVersion(developer.client, project.id, 'sample.txt', 'second content');
  assert.equal(first.entry_id, second.entry_id);
  assert.equal(first.version_no, 1);
  assert.equal(second.version_no, 2);
  assert.equal(data(await developer.client.rpc('fhub_file_limit')), 26214400);
  const download = async (version) => {
    const stream = data(await observer.client.storage.from('fhub-files').download(version.object_key).asStream());
    return new Response(stream).text();
  };
  assert.equal(await download(second), 'second content');
  assert((await outsider.client.storage.from('fhub-files').download(first.object_key)).error);
  const restored = data(await developer.client.rpc('fhub_restore_file', { version_id: first.id }));
  assert.equal(await download(restored), 'first content');
  const current = data(await observer.client.from('fhub_entries').select('attrs').eq('id', first.entry_id).single());
  assert.equal(current.attrs.current_version, restored.id);
  assert.equal(restored.version_no, 3);
  const old = data(await developer.client.rpc('fhub_reserve_file', {
    target_project: project.id, target_folder: null, filename: 'interrupted.bin', bytes: 3, message: 'Interrupted test',
  }));
  data(await developer.client.storage.from('fhub-files').upload(old.object_key, Buffer.from('abc'), {
    contentType: 'application/octet-stream',
  }));
  assert.match(old.id, /^[a-f0-9-]{36}$/);
  execFileSync('psql', [DB_URL, '-v', 'ON_ERROR_STOP=1', '-c',
    `update public.fhub_versions set created_at = now() - interval '3 hours' where id = '${old.id}';`]);
  const expired = data(await service.rpc('fhub_cleanup_claim')).find((item) => item.id === old.id);
  assert.equal(expired.object_key, old.object_key);
  assert.equal(data(await service.rpc('fhub_cleanup_finish', { target: old.id })), false, 'keep reservation while bytes remain');
  data(await service.storage.from('fhub-files').remove([expired.object_key]));
  assert.equal(data(await service.rpc('fhub_cleanup_finish', { target: old.id })), true);
  console.log('Verified streamed private Storage, immutable versions, restore and interrupted upload cleanup');

  const task = await save(developer.client, { kind: 'task', project_id: project.id, title: 'Realtime task',
    attrs: { status: 'planned', priority: 'normal', assignee: developer.id } });
  const ready = Promise.withResolvers();
  const changed = Promise.withResolvers();
  const channel = observer.client.channel(`fhub-test-${suffix}`)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'fhub_entries', filter: `id=eq.${task.id}` },
      (payload) => changed.resolve(payload.new))
    .subscribe((status, error) => {
      console.log('Realtime channel:', status);
      if (status === 'SUBSCRIBED') ready.resolve();
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') ready.reject(new Error(`Realtime subscription: ${status}`, { cause: error }));
    });
  const deadline = AbortSignal.timeout(30000);
  const timeout = new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('Realtime timed out')), { once: true }));
  try {
    await Promise.race([ready.promise, timeout]);
    // Channel join can precede WAL subscription on a newly started local tenant.
    // Retry a committed write while the replication connection becomes ready.
    let latest = task;
    let observed;
    for (let attempt = 1; attempt <= 8 && !observed; attempt += 1) {
      latest = await save(developer.client, { ...latest, attrs: { ...latest.attrs, status: 'done', criteria: `Update ${attempt}` } });
      observed = await Promise.race([changed.promise, new Promise((resolve) => setTimeout(resolve, 2000)), timeout]);
    }
    assert.equal(observed?.id, task.id, 'Observer should receive the task change over Realtime');
    assert.equal(observed.attrs.status, 'done');
  } finally {
    await observer.client.removeChannel(channel);
  }

  console.log('Verified authenticated Realtime delivery to a second account');
  const alert = data(await observer.client.from('fhub_notifications').select('*').eq('kind','file_version').eq('entry_id', first.entry_id));
  assert.equal(alert.length, 3);
  assert(alert.every((item) => item.recipient === observer.id));
  data(await observer.client.rpc('fhub_mark_notifications', { target: alert[0].id }));
  const read = data(await observer.client.from('fhub_notifications').select('read_at').eq('id',alert[0].id).single());
  assert(read.read_at);
  assert.deepEqual(data(await outsider.client.rpc('fhub_search', { query: 'sample.txt' })), []);
  assert(data(await observer.client.rpc('fhub_search', { query: 'sample.txt' })).some((hit) => hit.id === first.entry_id));
  data(await owner.client.rpc('fhub_set_project_member', { target_project: project.id, target_member: observer.id, granted: false }));
  assert.deepEqual(data(await observer.client.rpc('fhub_search', { query: 'sample.txt' })), []);
  assert.deepEqual(data(await observer.client.from('fhub_notifications').select('id').eq('project_id',project.id)), []);
  console.log('Verified private notifications, read state, search and project revocation');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
