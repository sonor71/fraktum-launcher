import { handleLive, limitLive } from './live.mjs';
import { branch, checked, commitSummary, diffFile, enc, Failure, filePath, githubApi,
  githubCredential, githubId, oauth, page, pullSummary, repoSummary, sha, uuid } from './api.mjs';

const encoder = new TextEncoder();
const sizes = { file: 5 * 1024 * 1024, preview: 1024 * 1024 };

function bodyError(response) {
  if (response.error) throw new Failure(503, 'Не удалось прочитать или сохранить метаданные FHub');
  return response.data;
}

const projectId = (value) => checked(value, uuid, 'Выберите проект FHub');
const objectId = (value) => checked(value, uuid, 'Некорректный идентификатор FHub');
const revision = (value) => checked(value, sha, 'Некорректный SHA коммита');
const sourceId = (value) => checked(value, githubId, 'Некорректный ID GitHub');
const ref = (value) => typeof value === 'string' && sha.test(value) ? value : branch(value);
const query = (params) => '?' + new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined));
const listParams = (value, limit = 30) => ({ per_page: limit, page: page(value) });

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, typeof value === 'string' ? encoder.encode(value) : value));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function sameSignature(left, right) {
  if (typeof right !== 'string' || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

async function grant(secret, user, purpose, value, expires) {
  return `${expires}.${await hmac(secret, JSON.stringify([user, purpose, value, expires]))}`;
}

async function checkGrant(secret, user, purpose, value, receipt, now) {
  const expires = Number(String(receipt || '').split('.')[0]);
  if (!Number.isSafeInteger(expires) || expires <= now ||
    !sameSignature(await grant(secret, user, purpose, value, expires), receipt)) {
    throw new Failure(401, 'Сеанс GitHub истёк. Подключите аккаунт снова');
  }
}

export function makeGitHubService({ admin, authenticate, settings, fetcher = fetch, now = Date.now, Y }) {
  const { clientId, clientSecret, sessionKey, webhookSecret } = settings;
  const repositories = () => admin.from('fhub_github_repositories');
  const links = () => admin.from('fhub_github_task_links');
  const events = () => admin.from('fhub_github_events');

  async function saveEvents(repository, records) {
    if (!records.length) return;
    bodyError(await events().upsert(records.map((record) => ({ ...record, repository_id: repository })),
      { onConflict: 'repository_id,event_key', ignoreDuplicates: true }));
  }

  function event(kind, target, title, actor, date) {
    if (typeof target !== 'string' || !target || target.length > 300 || !date || Number.isNaN(Date.parse(date))) return null;
    return { kind, target, event_key: `${kind}:${target}`, title: String(title || target).slice(0, 400),
      actor: String(actor || '').slice(0, 120), occurred_at: new Date(date).toISOString() };
  }

  async function hook(request) {
    if (!webhookSecret) throw new Failure(404, 'Webhook выключен');
    if (Number(request.headers.get('content-length')) > 1_000_000) throw new Failure(413, 'Событие слишком большое');
    const raw = await readBody(request, 1_000_000);
    if (!sameSignature(`sha256=${await hmac(webhookSecret, raw)}`, request.headers.get('x-hub-signature-256'))) {
      throw new Failure(401, 'Подпись GitHub не совпадает');
    }
    const input = JSON.parse(new TextDecoder().decode(raw));
    const type = request.headers.get('x-github-event');
    if (type === 'ping') return { accepted: true };
    const arrival = new Date(now()).toISOString();
    const actor = input.sender?.login;
    const records = [];
    if (type === 'push' && !input.deleted && input.ref?.startsWith('refs/heads/')) {
      for (const commit of (input.commits || []).slice(0, 100)) {
        if (sha.test(commit.id || '')) records.push(event('commit', commit.id, commit.message, commit.author?.username || actor, commit.timestamp));
      }
      if (sha.test(input.after || '')) records.push(event('updated', input.after, input.ref.slice(11), actor, input.head_commit?.timestamp || arrival));
    }
    if (type === 'create' && input.ref_type === 'branch') records.push(event('branch', input.ref, input.ref, actor, arrival));
    if (type === 'pull_request' && input.action === 'opened') {
      const pr = input.pull_request;
      records.push(event('pull_open', String(pr.number), pr.title, pr.user?.login, pr.created_at));
    }
    if (type === 'pull_request' && input.action === 'closed' && input.pull_request?.merged) {
      const pr = input.pull_request;
      records.push(event('pull_merged', String(pr.number), pr.title, actor, pr.merged_at));
    }
    if (type === 'release' && input.action === 'published') {
      const release = input.release;
      records.push(event('release', String(release.id), release.name || release.tag_name, actor, release.published_at));
    }
    if (records.some(Boolean)) {
      const linked = bodyError(await repositories().select('id').eq('github_id', sourceId(String(input.repository?.id))).eq('active', true));
      for (const repository of linked) await saveEvents(repository.id, records.filter(Boolean));
    }
    return { accepted: true };
  }

  async function userOperation(request) {
    if (!clientId || !clientSecret || !sessionKey || sessionKey.length < 32) throw new Failure(503, 'GitHub App ещё не настроено. См. FHUB_GITHUB_SETUP.md');
    const bearer = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1];
    if (!bearer || bearer.length > 8192) throw new Failure(401, 'Войдите в FHub');
    const { user, client } = await authenticate(bearer);
    if (!user || user.is_anonymous || !user.email_confirmed_at) throw new Failure(401, 'Войдите в FHub');
    const member = bodyError(await client.from('fhub_members').select('id').eq('id', user.id).eq('active', true).maybeSingle());
    if (!member) throw new Failure(403, 'Доступ к FHub отозван');
    const input = JSON.parse(new TextDecoder().decode(await readBody(request, 380000)));
    const op = input.op;
    if (typeof op === 'string' && op.startsWith('live')) limitLive(user.id,now());
    else if (JSON.stringify(input).length > 32000) throw new Failure(413,'Запрос слишком большой');
    const project = input.project;
    const scope = async (write = false) => {
      const value = bodyError(await client.rpc('fhub_github_scope', { project: projectId(project) }).maybeSingle());
      if (!value || (write && !value.can_write)) throw new Failure(403, write ? 'Требуется право записи в проект FHub' : 'Проект FHub недоступен');
      return value;
    };

    if (op === 'deviceStart') {
      const data = await oauth(fetcher, 'device/code', { client_id: clientId });
      if (!data.device_code || !data.user_code || data.verification_uri !== 'https://github.com/login/device') {
        throw new Failure(502, 'GitHub App не выдало код. Проверьте настройку Device Flow');
      }
      const expires = now() + Math.min(Number(data.expires_in) || 900, 900) * 1000;
      return { userCode: data.user_code, deviceCode: data.device_code, expires, interval: Math.max(5, Number(data.interval) || 5),
        receipt: await grant(sessionKey, user.id, 'device', data.device_code, expires) };
    }
    async function issue(token) {
      if (!token.access_token || !token.refresh_token) throw new Failure(502, 'В настройках GitHub App включите токены с ограниченным сроком действия');
      githubCredential(token.access_token);
      const expires = now() + Math.min(Number(token.expires_in) || 28800, 28800) * 1000;
      const refreshExpires = now() + Math.min(Number(token.refresh_token_expires_in) || 15897600, 15897600) * 1000;
      return { token: token.access_token, refresh: token.refresh_token, expires, refreshExpires,
        receipt: await grant(sessionKey, user.id, 'access', token.access_token, expires),
        refreshReceipt: await grant(sessionKey, user.id, 'refresh', token.refresh_token, refreshExpires) };
    }
    if (op === 'devicePoll') {
      const code = checked(input.deviceCode, /^[\w-]{20,250}$/, 'Неверный код устройства');
      await checkGrant(sessionKey, user.id, 'device', code, input.receipt, now());
      const data = await oauth(fetcher, 'oauth/access_token', {
        client_id: clientId, device_code: code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      if (data.error === 'authorization_pending' || data.error === 'slow_down') return { pending: true, slow: data.error === 'slow_down' };
      if (data.error) throw new Failure(401, 'Подключение GitHub отменено или истекло');
      return issue(data);
    }
    if (op === 'refreshCredential') {
      const refresh = checked(input.refresh, /^ghr_[A-Za-z0-9_]{20,250}$/, 'Подключите GitHub-аккаунт');
      await checkGrant(sessionKey, user.id, 'refresh', refresh, input.refreshReceipt, now());
      const data = await oauth(fetcher, 'oauth/access_token', {
        client_id: clientId, client_secret: clientSecret, refresh_token: refresh, grant_type: 'refresh_token',
      });
      if (data.error) throw new Failure(401, 'Сеанс GitHub истёк. Подключите аккаунт снова');
      return issue(data);
    }

    const token = githubCredential(input.token);
    await checkGrant(sessionKey, user.id, 'access', token, input.receipt, now());
    const api = githubApi(fetcher, { token, now, fresh: input.fresh === true });
    if (op === 'disconnect') {
      await api(`/applications/${enc(clientId)}/token`, { method: 'DELETE', body: { access_token: token },
        authentication: `Basic ${btoa(`${clientId}:${clientSecret}`)}` }).catch((error) => { if (error.status !== 404) throw error; });
      return { disconnected: true };
    }
    if (op === 'account') {
      const account = await api('/user');
      return { login: account.login };
    }
    if (op === 'installations') {
      const result = await api('/user/installations' + query(listParams(input.page)));
      return result.installations.map((item) => ({ id: String(item.id), name: item.account?.login || 'GitHub' }));
    }
    if (op === 'discover') {
      const result = await api(`/user/installations/${sourceId(input.installation)}/repositories` + query(listParams(input.page)));
      return result.repositories.map(repoSummary);
    }

    const permissions = await scope();
    const githubRepo = async (record) => ({ ...repoSummary(await api(`/repositories/${sourceId(record.github_id)}`)),
      id: record.id, primaryBranch: record.primary_branch });
    const guardedList = async () => {
      const rows = bodyError(await repositories().select('id, github_id, primary_branch').eq('project_id', project).eq('active', true).order('created_at'));
      const available = [];
      for (let start = 0; start < rows.length; start += 5) {
        const batch = await Promise.all(rows.slice(start, start + 5).map(async (record) => {
          try { return await githubRepo(record); }
          catch (error) { if ([403, 404].includes(error.status)) return null; throw error; }
        }));
        available.push(...batch.filter(Boolean));
      }
      return available;
    };
    if (op === 'linked') return guardedList();
    if (op === 'bind') {
      if (!permissions.can_write) await scope(true);
      const repo = repoSummary(await api(`/repositories/${sourceId(input.githubId)}`));
      const count = await repositories().select('id', { head: true, count: 'exact' }).eq('project_id', project).eq('active', true);
      bodyError(count);
      if (count.count >= 30) throw new Failure(409, 'Достигнут лимит в 30 репозиториев для проекта');
      const record = bodyError(await repositories().upsert({ project_id: project, github_id: repo.githubId, active: true },
        { onConflict: 'project_id,github_id' }).select('id,primary_branch').single());
      return { ...repo, id: record.id, primaryBranch: record.primary_branch };
    }

    async function task(taskId) {
      const row = bodyError(await client.from('fhub_entries').select('id').eq('id', objectId(taskId)).eq('project_id', project)
        .eq('kind','task').eq('removed',false).maybeSingle());
      if (!row) throw new Failure(404, 'Задача недоступна в этом проекте');
      return row;
    }
    if (op === 'taskLinks' || op === 'journal') {
      const available = await guardedList();
      if (op === 'taskLinks') await task(input.task);
      if (!available.length) return [];
      const byId = new Map(available.map((repo) => [repo.id, repo]));
      const ids = [...byId.keys()];
      const result = op === 'taskLinks'
        ? await links().select('*').eq('task_id', input.task).eq('project_id', project).in('repository_id', ids).order('created_at').limit(100)
        : await events().select('*').in('repository_id', ids).order('occurred_at', { ascending: false }).limit(50);
      return bodyError(result).map((item) => ({ ...item, repository: byId.get(item.repository_id) }));
    }

    const record = bodyError(await repositories().select('id,github_id,primary_branch').eq('id', objectId(input.repository))
      .eq('project_id', project).eq('active', true).maybeSingle());
    if (!record) throw new Failure(404, 'Репозиторий не привязан к проекту');
    // Always recheck the user's current GitHub entitlement before returning cached data.
    const repo = await githubRepo(record);
    const base = `/repos/${repo.name.split('/').map(enc).join('/')}`;
    const get = (path, cacheable = true) => api(base + path, { cacheable });
    const requestedRef = () => ref(input.ref || repo.primaryBranch || repo.defaultBranch);
    const commit = (value = requestedRef()) => get(`/commits/${enc(value)}`);
    const branches = async () => (await get('/branches' + query(listParams(input.page))))
      .map((item) => ({ name: item.name, sha: item.commit.sha, protected: item.protected }));
    const history = async ({ path, selectedRef = requestedRef(), limit = 30 } = {}) => (
      await get('/commits' + query({ ...listParams(input.page, limit), sha: selectedRef, path }))).map(commitSummary);
    const contents = (path, selectedRef = requestedRef()) =>
      get(`/contents/${path.split('/').map(enc).join('/')}` + query({ ref: selectedRef }), false);
    const pull = (number) => get(`/pulls/${sourceId(String(number))}`);
    const taskLink = async () => {
      await scope(true);
      await task(input.task);
      let target = '';
      let at = '';
      if (input.kind === 'branch') {
        target = branch(input.target);
        await get(`/branches/${enc(target)}`, false);
      } else if (input.kind === 'commit') {
        target = revision(input.target);
        await commit(target);
      } else if (input.kind === 'file') {
        target = filePath(input.target);
        at = revision(input.revision);
        if ((await contents(target, at)).type !== 'file') throw new Failure(400, 'Выберите файл');
      } else if (input.kind === 'pull') {
        target = sourceId(String(input.target));
        await pull(target);
      } else if (input.kind !== 'repository') throw new Failure(400, 'Неизвестный тип связи');
      return bodyError(await links().upsert({ project_id: project, task_id: input.task, repository_id: repo.id, kind: input.kind,
        target, revision: at }, { onConflict: 'task_id,repository_id,kind,target,revision' }).select('id').single());
    };

    if (typeof op === 'string' && op.startsWith('live')) {
      return handleLive({Y,admin,input,user,permissions,repo,get,now,checkTask:task,
        write:(route,body) => api(base + route,{method:'POST',body}),
        saveJournal:async (publication) => saveEvents(repo.id,[event('commit',publication.commit,publication.message,
          (await api('/user')).login,new Date(now()).toISOString())])});
    }

    switch (op) {
      case 'repo': return repo;
      case 'branches': return branches();
      case 'head': {
        const head = await commit();
        return { ...commitSummary(head), tree: head.commit.tree.sha, syncedAt: new Date(now()).toISOString() };
      }
      case 'tree': {
        const path = filePath(input.path, true);
        const data = await contents(path);
        if (!Array.isArray(data)) throw new Failure(400, 'Путь не является папкой');
        return { items: data.filter((item) => ['dir', 'file'].includes(item.type)).map((item) =>
          ({ name: item.name, path: item.path, type: item.type, size: item.size, sha: item.sha })), limited: data.length >= 1000 };
      }
      case 'search': {
        const term = checked(input.query?.trim(), /^.{2,100}$/u, 'Введите имя файла').toLowerCase();
        const head = await commit();
        const tree = await get(`/git/trees/${revision(head.commit.tree.sha)}?recursive=1`);
        return { items: tree.tree.filter((item) => item.type === 'blob' && item.path.split('/').at(-1).toLowerCase().includes(term))
          .slice(0, 200).map((item) => ({ path: item.path, type: 'file', name: item.path.split('/').at(-1), size: item.size, sha: item.sha })),
        limited: tree.truncated || tree.tree.length > 10000 };
      }
      case 'file': {
        const path = filePath(input.path);
        const data = await contents(path);
        if (data.type !== 'file' || data.submodule_git_url) throw new Failure(400, 'Доступны только обычные файлы');
        const max = input.download === true ? sizes.file : sizes.preview;
        if (data.size > max) throw new Failure(413, input.download ? 'Файл превышает лимит 5 МиБ. Откройте его на GitHub' : 'Файл превышает лимит предпросмотра 1 МиБ');
        const blob = data.encoding === 'base64' ? data : await get(`/git/blobs/${revision(data.sha)}`, false);
        if (blob.encoding !== 'base64' || typeof blob.content !== 'string' || blob.content.length > Math.ceil(max * 1.4) + 10) {
          throw new Failure(502, 'GitHub вернул неподдерживаемый формат файла');
        }
        return { path, sha: data.sha, size: data.size, content: blob.content };
      }
      case 'history': {
        return history({ path: input.path ? filePath(input.path) : undefined });
      }
      case 'commit': {
        const data = await commit(revision(input.sha));
        return { ...commitSummary(data), parents: data.parents.map((item) => item.sha), stats: data.stats,
          files: (data.files || []).slice(0, 100).map(diffFile), limited: (data.files || []).length > 100 };
      }
      case 'compare': {
        // Resolve names to immutable SHAs so slash-containing branch names are unambiguous.
        const [left, right] = await Promise.all([commit(ref(input.base)), commit(ref(input.head))]);
        const data = await get(`/compare/${revision(left.sha)}...${revision(right.sha)}`);
        return { base: left.sha, head: right.sha, ahead: data.ahead_by, behind: data.behind_by,
          commits: (data.commits || []).slice(0, 100).map(commitSummary), files: (data.files || []).slice(0, 100).map(diffFile),
          limited: (data.files || []).length > 100 };
      }
      case 'pulls': {
        const state = ['open','closed','all'].includes(input.state) ? input.state : 'open';
        return (await get('/pulls' + query({ ...listParams(input.page), state }))).map(pullSummary);
      }
      case 'pull': {
        const number = sourceId(String(input.number));
        const data = await pull(number);
        const files = await get(`/pulls/${number}/files` + query(listParams(input.page, 50)));
        let checks = null;
        if (data.head?.sha) {
          try {
            const status = await get(`/commits/${revision(data.head.sha)}/status`);
            checks = status.total_count ? status.state : null;
            const runs = await get(`/commits/${revision(data.head.sha)}/check-runs?per_page=50`);
            if (runs.check_runs?.length) {
              checks = runs.check_runs.some((run) => run.status !== 'completed') ? 'pending' :
                runs.check_runs.some((run) => !['success','neutral','skipped'].includes(run.conclusion)) ? 'failure' : (checks || 'success');
            }
          } catch (error) { if (![403,404].includes(error.status)) throw error; }
        }
        return { ...pullSummary(data), files: files.map(diffFile), checks, more: files.length === 50 };
      }
      case 'sync': {
        const currentRef = requestedRef();
        const collect = (path) => get(path).catch((error) => {
          if ([403,404,409].includes(error.status)) return [];
          throw error;
        });
        const [commits, pulls, releases] = await Promise.all([
          history({ selectedRef: currentRef, limit: 15 }), collect('/pulls?state=all&sort=updated&per_page=15'), collect('/releases?per_page=10'),
        ]);
        const records = commits.map((item) => event('commit', item.sha, item.message, item.author, item.date));
        if (commits[0]) records.push(event('updated', commits[0].sha, currentRef, commits[0].author, commits[0].date));
        for (const item of pulls.map(pullSummary)) {
          records.push(event('pull_open', String(item.number), item.title, item.author, item.createdAt));
          if (item.mergedAt) records.push(event('pull_merged', String(item.number), item.title, item.author, item.mergedAt));
        }
        for (const release of releases.filter((item) => !item.draft)) {
          records.push(event('release', String(release.id), release.name || release.tag_name, release.author?.login, release.published_at));
        }
        await saveEvents(repo.id, records.filter(Boolean));
        return { syncedAt: new Date(now()).toISOString() };
      }
      case 'setPrimary': {
        await scope(true);
        const name = branch(input.branch);
        await get(`/branches/${enc(name)}`, false);
        bodyError(await repositories().update({ primary_branch: name }).eq('id', repo.id).eq('project_id', project));
        return { primaryBranch: name };
      }
      case 'unbind': {
        await scope(true);
        bodyError(await repositories().update({ active: false }).eq('id', repo.id).eq('project_id', project));
        return { removed: true };
      }
      case 'relatedTasks': {
        const path = filePath(input.target);
        const result = await links().select('task_id').eq('project_id', project).eq('repository_id', repo.id)
          .eq('kind','file').eq('target', path).limit(100);
        return [...new Set(bodyError(result).map((item) => item.task_id))];
      }
      case 'linkTask': return taskLink();
      case 'unlinkTask': {
        await scope(true);
        await task(input.task);
        bodyError(await links().delete().eq('id', objectId(input.link)).eq('task_id', input.task)
          .eq('project_id', project).eq('repository_id', repo.id));
        return { removed: true };
      }
      case 'createBranch':
      case 'createPull': {
        await scope(true);
        if (!repo.canPush || repo.archived) throw new Failure(403, 'GitHub не разрешает запись в этот репозиторий');
        if (input.confirm !== true) throw new Failure(400, 'Подтвердите операцию GitHub');
        if (op === 'createBranch') {
          const name = branch(input.branch);
          const source = await commit(ref(input.base || repo.primaryBranch || repo.defaultBranch));
          await scope(true);
          const created = await api(base + '/git/refs', { method: 'POST', body: { ref: 'refs/heads/' + name, sha: revision(source.sha) } });
          let journalSaved = true;
          try { await saveEvents(repo.id, [event('branch', name, name, (await api('/user')).login, new Date(now()).toISOString())]); }
          catch { journalSaved = false; }
          return { name, sha: created.object.sha, journalSaved };
        }
        const from = branch(input.head);
        const to = branch(input.base);
        if (from === to) throw new Failure(400, 'Выберите разные ветки');
        const title = checked(input.title?.trim(), /^.{1,256}$/u, 'Введите заголовок Pull Request');
        const text = typeof input.body === 'string' && input.body.length <= 10000 ? input.body : '';
        const data = await api(base + '/pulls', { method: 'POST', body: { title, body: text, head: from, base: to } });
        let journalSaved = true;
        try { await saveEvents(repo.id, [event('pull_open', String(data.number), title, data.user?.login, data.created_at)]); }
        catch { journalSaved = false; }
        return { ...pullSummary(data), journalSaved };
      }
      default: throw new Failure(400, 'Неизвестная операция GitHub');
    }
  }

  return async (request) => {
    try {
      if (request.method !== 'POST') throw new Failure(405, 'Используйте POST');
      const data = request.headers.has('x-github-event') ? await hook(request) : await userOperation(request);
      return Response.json(data, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      return Response.json({ error: error instanceof Failure ? error.message :
        error instanceof SyntaxError ? 'Некорректный JSON запроса' : 'Внутренняя ошибка интеграции GitHub',
      retryAfter: error.retryAfter || undefined }, {
        status: error instanceof Failure ? error.status : error instanceof SyntaxError ? 400 : 500,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
  };
}

async function readBody(request, max) {
  const reader = request.body?.getReader();
  if (!reader) throw new Failure(400, 'Пустой запрос');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new Failure(413, 'Запрос слишком большой');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
