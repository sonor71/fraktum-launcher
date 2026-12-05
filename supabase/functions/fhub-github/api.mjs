export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const sha = /^[a-f0-9]{40}$/i;
export const githubId = /^[1-9][0-9]{0,19}$/;
export const slug = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const accessToken = /^ghu_[A-Za-z0-9_]{20,250}$/;
const branchName = /^(?![-.])(?!.*(?:\.\.|@\{|\/\/|(?:^|\/)\.|\.lock(?:\/|$)))[^\s~^:?*\[\\\x00-\x1f\x7f]+$/u;
export const enc = encodeURIComponent;

export class Failure extends Error {
  constructor(status, text, retryAfter = null) {
    super(text);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function checked(value, expression, text) {
  if (typeof value !== 'string' || value.length > 1024 || !expression.test(value)) throw new Failure(400, text);
  return value;
}
export function branch(value) {
  if (typeof value !== 'string' || value.length > 250 || value === '@' || /[/.]$/.test(value)) {
    throw new Failure(400, 'Некорректное имя ветки');
  }
  return checked(value, branchName, 'Некорректное имя ветки');
}
export function filePath(value, root = false) {
  if (root && value === '') return '';
  if (typeof value !== 'string' || value.length > 1024 || /[\\\x00-\x1f\x7f]/.test(value)
      || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Failure(400, 'Некорректный путь файла');
  }
  return value;
}

export function page(value) {
  if (value === undefined) return 1;
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new Failure(400, 'Некорректная страница');
  return value;
}

export function repoSummary(data) {
  const fullName = checked(data.full_name, slug, 'Не удалось прочитать имя репозитория');
  return {
    githubId: checked(String(data.id), githubId, 'Некорректный ID репозитория'),
    name: fullName, private: Boolean(data.private), defaultBranch: data.default_branch,
    url: `https://github.com/${fullName}`, canPush: data.permissions?.push === true,
    archived: data.archived === true,
  };
}

export function commitSummary(item) {
  return {
    sha: item.sha, message: item.commit?.message?.slice(0, 10000) || '',
    author: item.author?.login || item.commit?.author?.name || '',
    date: item.commit?.committer?.date || item.commit?.author?.date,
  };
}

export function pullSummary(item) {
  return { number: item.number, title: item.title, body: item.body?.slice(0, 15000) || '',
    author: item.user?.login || '', state: item.merged_at ? 'merged' : item.state,
    createdAt: item.created_at, mergedAt: item.merged_at, head: item.head?.ref, base: item.base?.ref,
    headSha: item.head?.sha, mergeSha: item.merge_commit_sha };
}

export function diffFile(file) {
  return { path: file.filename, previousPath: file.previous_filename, status: file.status,
    additions: file.additions, deletions: file.deletions, patch: file.patch?.slice(0, 48000) };
}

async function limitedJson(response, max) {
  if (!response.body) return null;
  if (Number(response.headers.get('content-length')) > max) throw new Failure(413, 'Ответ GitHub слишком большой');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new Failure(413, 'Ответ GitHub слишком большой');
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally { await reader.cancel().catch(() => {}); }
}

const cache = new Map();
const rateLimits = new Map();
export function clearGitHubCache() { cache.clear(); rateLimits.clear(); }
async function fingerprint(token) {
  if (!token) return '';
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function rateWait(response, now) {
  const delay = response.headers.get('retry-after');
  const reset = response.headers.get('x-ratelimit-reset');
  return delay !== null ? Math.max(1, Number(delay) || 60) : reset ? Math.max(1, Math.ceil(Number(reset) - now / 1000)) : 60;
}

export function githubApi(fetcher = fetch, { token, now = Date.now, fresh = false } = {}) {
  return async (path, { method = 'GET', body, authentication, cacheable = false, max = 9_000_000 } = {}) => {
    const url = new URL(path, 'https://api.github.com');
    if (url.origin !== 'https://api.github.com' || !path.startsWith('/')) throw new Failure(400, 'Недопустимый маршрут GitHub');
    const auth = authentication || (token ? `Bearer ${checked(token, accessToken, 'Подключите GitHub-аккаунт')}` : '');
    const tokenKey = await fingerprint(auth);
    const pausedUntil = rateLimits.get(tokenKey);
    if (pausedUntil > now()) throw new Failure(429, 'GitHub временно ограничил запросы', Math.ceil((pausedUntil - now()) / 1000));
    const key = `${tokenKey}:${path}`;
    const saved = cacheable && method === 'GET' ? cache.get(key) : undefined;
    if (saved && !fresh && saved.expires > now()) return saved.data;
    let response;
    try {
      response = await fetcher(url.href, { method, redirect: 'error', signal: AbortSignal.timeout(14000),
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
          ...(auth ? { Authorization: auth } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(saved?.etag ? { 'If-None-Match': saved.etag } : {}) },
        body: body ? JSON.stringify(body) : undefined });
    } catch { throw new Failure(503, 'GitHub недоступен. Проверьте соединение и повторите запрос'); }
    if (response.status === 304 && saved) {
      saved.expires = now() + 20000;
      return saved.data;
    }
    if (response.status === 204) return null;
    if (!response.ok) {
      if (response.status === 429 || (response.status === 403 &&
        (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
        const retryAfter = Math.min(86400, rateWait(response, now()));
        if (rateLimits.size >= 128) rateLimits.delete(rateLimits.keys().next().value);
        rateLimits.set(tokenKey, now() + retryAfter * 1000);
        throw new Failure(429, 'GitHub временно ограничил запросы', retryAfter);
      }
      const messages = { 401: 'Сеанс GitHub истёк. Подключите аккаунт снова', 403: 'GitHub отклонил операцию. Проверьте установку GitHub App и разрешения',
        404: 'Репозиторий или объект недоступен этому аккаунту GitHub', 409: 'Репозиторий пуст или возник конфликт GitHub',
        422: 'GitHub отклонил параметры. Проверьте ветки, существующие Pull Requests и правила репозитория' };
      throw new Failure(messages[response.status] ? response.status : 502, messages[response.status] || 'Ошибка API GitHub');
    }
    const data = await limitedJson(response, max);
    // Keep authenticated responses in RAM only; large blobs are never cached.
    if (cacheable && method === 'GET' && JSON.stringify(data).length < 240000) {
      if (cache.size >= 48) cache.delete(cache.keys().next().value);
      cache.set(key, { data, etag: response.headers.get('etag'), expires: now() + 20000 });
    }
    return data;
  };
}

export async function oauth(fetcher, route, values) {
  let response;
  try {
    response = await fetcher(`https://github.com/login/${route}`, { method: 'POST', redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(values), signal: AbortSignal.timeout(14000) });
  } catch { throw new Failure(503, 'Сервис авторизации GitHub недоступен'); }
  if (!response.ok) throw new Failure(response.status === 429 ? 429 : 502, 'Сервис авторизации GitHub отклонил запрос');
  return limitedJson(response, 16000);
}

export function githubCredential(value) {
  return checked(value, accessToken, 'Подключите GitHub-аккаунт');
}
