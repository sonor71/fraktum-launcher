'use strict';

const { isPublicSupabaseKey, resolveLauncherAuth, isMigrationBuild, isPublicBeta, TATNET_TEST } = require('./launcher-auth.cjs');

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
    if (!isPublicSupabaseKey(key)) throw new Error();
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

function functionsRequestUrl(value, config) {
  if (!config.functionsOrigin) return value;
  const requested = new URL(value);
  if (requested.origin !== config.url || requested.username || requested.password ||
      requested.search || requested.hash ||
      !['/functions/v1/fhub-github', '/functions/v1/fhub-comms-ice'].includes(requested.pathname)) return value;
  return config.functionsOrigin + requested.pathname;
}

function resolveFHubConfig(config, env = process.env, migrationBuild = isMigrationBuild || isPublicBeta) {
  const launcher = resolveLauncherAuth(env, migrationBuild);
  if (launcher.backend === 'tatnet') {
    const settings = { url: launcher.url, key: launcher.key, sharedAuth: true };
    const origin = isPublicBeta ? TATNET_TEST.functionsOrigin : env.FRAKTUM_TATNET_FUNCTIONS_ORIGIN ?? (migrationBuild ? TATNET_TEST.functionsOrigin : undefined);
    if (origin) {
      const url = new URL(origin);
      if (url.protocol !== 'https:' || url.username || url.password ||
          url.pathname !== '/' || url.search || url.hash) {
        throw new Error('FRAKTUM_TATNET_FUNCTIONS_ORIGIN: укажите доверенный HTTPS origin сервера FHub');
      }
      settings.functionsOrigin = url.origin;
    }
    if (migrationBuild) settings.commsStun = TATNET_TEST.stun;
    return settings;
  }
  const resolved = readFHubConfig(config, env) || { url: launcher.url, key: launcher.key };
  const sharedAuth = resolved.url === launcher.url;
  // Never send the shared user JWT to a custom service.
  if (sharedAuth && (resolved.authUrl || resolved.storageUrl || resolved.realtimeUrl)) {
    throw new Error('В общем проекте FHub нельзя переопределять маршруты служб');
  }
  return { ...resolved, sharedAuth };
}
module.exports = { readFHubConfig, resolveFHubConfig, serviceUrl, functionsRequestUrl };
