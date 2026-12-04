'use strict';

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

function readFHubConfig(config = {}, env = process.env) {
  const address = env.FHUB_SUPABASE_URL || config?.url;
  const key = env.FHUB_SUPABASE_PUBLISHABLE_KEY || config?.publishableKey;
  if (!address && !key) return null;
  try {
    const url = new URL(address);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
      || url.username || url.password || url.search || url.hash || !publicKey(key)) {
      throw new Error();
    }
    return { url: url.href.replace(/\/$/, ''), key };
  } catch {
    throw new Error('Проверьте URL и публичный ключ Supabase FHub');
  }
}

module.exports = { readFHubConfig };
