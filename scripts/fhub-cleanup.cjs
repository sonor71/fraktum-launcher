'use strict';

const { createClient } = require('@supabase/supabase-js');

function response(result) {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

async function main() {
  const { FHUB_MAINTENANCE_URL, FHUB_MAINTENANCE_SERVICE_KEY } = process.env;
  const url = new URL(FHUB_MAINTENANCE_URL);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash
      || !FHUB_MAINTENANCE_SERVICE_KEY) {
    throw new Error('Provide the FHub maintenance URL and its service key on the server');
  }
  const client = createClient(url.href, FHUB_MAINTENANCE_SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (target, options) => fetch(target, { ...options, redirect: 'error', signal: AbortSignal.timeout(60000) }) },
  });
  const pending = response(await client.rpc('fhub_cleanup_claim'));
  let failures = 0;
  for (const { id, object_key: key } of pending) {
    try {
      if (!/^[a-f0-9-]{36}\/[a-f0-9-]{36}$/i.test(key) || !key.endsWith('/' + id)) throw new Error('Unexpected object key');
      response(await client.storage.from('fhub-files').remove([key]));
      if (!response(await client.rpc('fhub_cleanup_finish', { target: id }))) throw new Error('Reservation is still present');
    } catch (error) {
      failures += 1;
      console.error(`Reservation ${id}: ${error.message}`);
    }
  }
  console.log(`Reservations claimed: ${pending.length}; failed: ${failures}`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
