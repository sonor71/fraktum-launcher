'use strict';

const { SUPABASE_URL, SUPABASE_ANON_KEY } = require('./launcher-auth.cjs');

function publicKey(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(value)) return true;
  try {
    const parts = value.split('.');
    return parts.length === 3 && JSON.parse(Buffer.from(parts[1], 'base64url')).role === 'anon';
  } catch {
    return false;
  }
}

function endpoint(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
    || url.username || url.password || url.search || url.hash) throw new Error();
  return url.href.replace(/\/$/, '');
}

function readFHubConfig(config = {}, env = process.env) {
  const address = env.FHUB_SUPABASE_URL || config?.url;
  const key = env.FHUB_SUPABASE_PUBLISHABLE_KEY || config?.publishableKey;
  if (!address && !key) return null;
  try {
    if (!publicKey(key)) throw new Error();
    const settings = { url: endpoint(address), key };
    for (const [property, variable] of Object.entries({
      authUrl: 'FHUB_SUPABASE_AUTH_URL', storageUrl: 'FHUB_SUPABASE_STORAGE_URL', realtimeUrl: 'FHUB_SUPABASE_REALTIME_URL',
    })) {
      const value = env[variable] || config?.[property];
      if (value) settings[property] = endpoint(value);
    }
    return settings;
  } catch {
    throw new Error('Проверьте URL служб и публичный ключ Supabase FHub');
  }
}

function serviceUrl(value, config, service) {
  const target = config[service + 'Url'];
  if (!target) return value;
  const requested = new URL(value);
  const gateway = new URL(config.url);
  const servicePath = gateway.pathname.replace(/\/$/, '') + '/' + service + '/v1';
  if ((requested.host !== gateway.host) ||
    !(requested.pathname === servicePath || requested.pathname.startsWith(servicePath + '/'))) return value;
  const address = new URL(target + requested.pathname.slice(servicePath.length) + requested.search);
  if (requested.protocol.startsWith('ws')) address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
  return address.href;
}

function resolveFHubConfig(config, env = process.env) {
  const resolved = readFHubConfig(config, env) || readFHubConfig({
    url: SUPABASE_URL, publishableKey: SUPABASE_ANON_KEY,
  }, {});
  const sharedAuth = resolved.url === SUPABASE_URL;
  // Never send the shared user JWT to a custom service.
  if (sharedAuth && (resolved.authUrl || resolved.storageUrl || resolved.realtimeUrl)) {
    throw new Error('В общем проекте FHub нельзя переопределять маршруты служб');
  }
  return { ...resolved, sharedAuth };
}
module.exports = { readFHubConfig, resolveFHubConfig, serviceUrl };
