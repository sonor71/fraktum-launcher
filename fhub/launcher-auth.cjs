'use strict';

// Existing public Launcher Auth configuration; never put service role keys here.
const SUPABASE_URL = 'https://bvnbqjhgnlvthkluddfj.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJ2bmJxamhnbmx2dGhrbHVkZGZqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTgxMjcwNjYsImV4cCI6MjA3MzcwMzA2Nn0.TB-qIFbtL_d5Gno99JdttsS2LdyC6z_9n0WN_Uj9QLY';

const TATNET_URL = 'https://16c0d51e8c6d8e76fa515c676ad928de.supa.tatnet.cloud';
const manifest = require('../package.json');
const isPublicBeta = manifest.fraktumPublicBeta === true;
const isMigrationBuild = manifest.fraktumMigrationBuild === true;
const TATNET_TEST = Object.freeze({
  publishableKey: 'sb_publishable_EqETT5xOF1UQy7d8VtLMYDAPI7fP',
  functionsOrigin: 'https://fraktum-fhub.duckdns.org',
  stun: 'stun:fraktum-fhub.duckdns.org:3478',
  turn: 'turn:fraktum-fhub.duckdns.org:3478',
});

function isPublicSupabaseKey(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(value)) return true;
  try {
    const parts = value.split('.');
    return parts.length === 3 && JSON.parse(Buffer.from(parts[1], 'base64url')).role === 'anon';
  } catch {
    return false;
  }
}

function resolveLauncherAuth(env = process.env, migrationBuild = isMigrationBuild || isPublicBeta) {
  const backend = isPublicBeta ? 'tatnet' : env.FRAKTUM_SUPABASE_BACKEND || (migrationBuild ? 'tatnet' : 'legacy');
  if (backend === 'legacy') return { backend, url: SUPABASE_URL, key: SUPABASE_ANON_KEY };
  if (backend !== 'tatnet') throw new Error('FRAKTUM_SUPABASE_BACKEND: выберите legacy или tatnet');

  const url = ((!isPublicBeta && env.FRAKTUM_TATNET_SUPABASE_URL) || TATNET_URL).replace(/\/$/, '');
  const key = isPublicBeta ? TATNET_TEST.publishableKey : env.FRAKTUM_TATNET_SUPABASE_PUBLISHABLE_KEY ?? (migrationBuild ? TATNET_TEST.publishableKey : undefined);
  if (url !== TATNET_URL || !isPublicSupabaseKey(key)) {
    throw new Error('Проверьте URL тестового проекта и публичный ключ TatNet');
  }
  return { backend, url, key };
}

module.exports = { SUPABASE_URL, SUPABASE_ANON_KEY, TATNET_URL, TATNET_TEST, isMigrationBuild, isPublicBeta, isPublicSupabaseKey, resolveLauncherAuth };
