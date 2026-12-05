'use strict';

const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const path = require('node:path');
const exec = promisify(execFile);

const commandNames = {
  git: process.platform === 'win32' ? 'git.exe' : 'git',
  code: process.platform === 'win32' ? 'Code.exe' : 'code',
};

async function executable(name) {
  const preferred = name === 'code'
    ? process.platform === 'win32'
      ? [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code'),
        process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft VS Code')]
      : ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin', '/usr/bin', '/snap/bin']
    : [];
  for (const dir of [...preferred, ...(process.env.PATH || '').split(path.delimiter)].filter((value) => value && path.isAbsolute(value))) {
    const file = path.join(dir, commandNames[name]);
    try {
      await fs.access(file, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK);
      return file;
    } catch { /* Continue with the next system installation. */ }
  }
  throw new Error(name === 'git' ? 'Установите Git с https://git-scm.com/downloads и перезапустите лаунчер' :
    'Установите Visual Studio Code с https://code.visualstudio.com и добавьте команду code в PATH');
}

const allowedConfig = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|symlinks|precomposeunicode|autocrlf)|remote\.origin\.(?:url|fetch)|branch\..+\.(?:remote|merge))$/;
const branchName = /^(?!-)(?!.*[\x00-\x20\x7f])[^\x00]+$/;
const canonicalGitHub = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

function validRepositoryUrl(value) {
  if (typeof value !== 'string' || value !== value.trim() || !canonicalGitHub.test(value) || /\/\.{1,2}$/.test(value)) throw new Error('Некорректный адрес репозитория GitHub');
  return value;
}

function gitEnvironment(hooks, emptyConfig, token) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const settings = [['core.hooksPath', hooks], ['core.fsmonitor', 'false'], ['credential.helper',''],
    ['http.followRedirects','false'], ['protocol.allow','never'], ['protocol.https.allow','always']];
  if (token) {
    const credential = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    settings.push(['http.https://github.com/.extraHeader', `Authorization: Basic ${credential}`]);
  }
  return { ...env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key,value], index) => [[`GIT_CONFIG_KEY_${index}`,key],[`GIT_CONFIG_VALUE_${index}`,value]])) };
}

async function gitRun(binary, arguments_, options) {
  try {
    return await exec(binary, arguments_, { shell: false, windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024, ...options });
  } catch (error) {
    // Git errors may include a configured header or path; avoid reporting command arguments.
    if (error.killed) throw new Error('Время ожидания Git истекло');
    throw new Error('Git не выполнил операцию. Проверьте сеть, доступ GitHub и состояние локальной папки');
  }
}

async function checkWorktree(binary, root, url, env) {
  const dot = path.join(root, '.git');
  const config = path.join(dot, 'config');
  if (!(await fs.lstat(dot)).isDirectory() || !(await fs.lstat(config)).isFile()) {
    throw new Error('Выберите обычную локальную копию Git');
  }
  const { stdout: names } = await gitRun(binary, ['config','--file',config,'--no-includes','--name-only','--list'], { cwd: root, env });
  if (names.split(/\r?\n/).filter(Boolean).some((name) => !allowedConfig.test(name))) {
    throw new Error('Локальные настройки Git требуют ручного обновления в VS Code');
  }
  const { stdout: origin } = await gitRun(binary, ['config','--file',config,'--no-includes','--get-all','remote.origin.url'], { cwd: root, env });
  if (![url, `${url}.git`].includes(origin.trim())) throw new Error('Папка относится к другому репозиторию');
  return optionsFor(root, env);
}

const optionsFor = (cwd, env) => ({ cwd, env });

async function runLocalGit({ action, root, repo, ref, token, appFolder }) {
  const url = validRepositoryUrl(repo.url);
  const target = await fs.realpath(root);
  const git = await executable('git');
  const hooks = path.join(appFolder, 'disabled-hooks');
  const empty = path.join(appFolder, 'empty.gitconfig');
  await fs.mkdir(hooks, { recursive: true, mode: 0o700 });
  await fs.writeFile(empty, '', { mode: 0o600 });
  const clean = gitEnvironment(hooks, empty);
  const authed = gitEnvironment(hooks, empty, token);
  if (!branchName.test(ref) || ref.length > 250) throw new Error('Выберите ветку GitHub');
  if (action === 'clone') {
    if ((await fs.readdir(target)).length) throw new Error('Для клонирования выберите пустую папку');
    await gitRun(git, ['clone','--template=','--no-local','--no-recurse-submodules','--branch',ref,'--',`${url}.git`,target],
      optionsFor(path.dirname(target), authed));
    return target;
  }
  const options = await checkWorktree(git, target, url, clean);
  if (action === 'update') {
    const { stdout: status } = await gitRun(git, ['status','--porcelain=v1','--untracked-files=all'], options);
    if (status.trim()) throw new Error('В папке есть локальные изменения. Сохраните или зафиксируйте их перед обновлением');
    const { stdout: current } = await gitRun(git, ['branch','--show-current'], options);
    if (current.trim() !== ref) throw new Error('В VS Code сначала переключите локальную копию на выбранную ветку');
    await gitRun(git, ['fetch','--no-recurse-submodules','--',`${url}.git`,`refs/heads/${ref}`], optionsFor(target, authed));
    const { stdout: latestStatus } = await gitRun(git, ['status','--porcelain=v1','--untracked-files=all'], options);
    if (latestStatus.trim()) throw new Error('Во время получения данных появились локальные изменения');
    try { await gitRun(git, ['merge','--ff-only','FETCH_HEAD'], options); }
    catch { throw new Error('Требуется fast-forward. Разрешите расхождение веток вручную в VS Code'); }
    return target;
  }
  if (action !== 'open') throw new Error('Неизвестная локальная операция');
  const code = await executable('code');
  const profile = path.join(appFolder, 'vscode');
  await fs.mkdir(path.join(profile, 'User'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(profile,'User','settings.json'), JSON.stringify({
    'task.allowAutomaticTasks': 'off', 'security.workspace.trust.enabled': true,
  }), { mode: 0o600 });
  await new Promise((resolve, reject) => {
    const child = spawn(code, ['--new-window','--disable-extensions','--user-data-dir',profile,target],
      { shell: false, windowsHide: true, cwd: path.dirname(target), detached: true, stdio: 'ignore' });
    child.once('error', () => reject(new Error('Не удалось запустить Visual Studio Code')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  return target;
}

module.exports = { runLocalGit, validRepositoryUrl, gitEnvironment, executable };
