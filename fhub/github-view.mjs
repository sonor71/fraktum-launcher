import { date } from './domain.mjs';
import { area, badge, button, el, field, label, link, markdown, muted, pane, row, select, simpleList, stack } from './ui.mjs';

const screens = new WeakMap();
const requested = new WeakMap();
const remote = (hub, op, args = {}) => hub.command('github', { ...args, op });
const caption = { repository: 'Репозиторий', branch: 'Ветка', file: 'Файл', commit: 'Коммит', pull: 'Pull Request' };
const eventLabels = { commit: 'Коммит', branch: 'Создана ветка', pull_open: 'Открыт Pull Request', pull_merged: 'Pull Request объединён',
  updated: 'Репозиторий обновлён', release: 'Опубликован релиз' };
const firstLine = (text) => (text || '').split('\n')[0];
const time = (stamp) => stamp ? date(stamp) : '—';
const abbreviated = (value) => value?.slice(0, 8) || '—';
const size = (bytes) => new Intl.NumberFormat('ru-RU').format(bytes || 0) + ' Б';
const statusLabels = { open: 'Открыт', closed: 'Закрыт', merged: 'Объединён', success: 'Проверки прошли', failure: 'Проверки с ошибками', pending: 'Проверки идут' };
const gitLink = (repo, suffix = '', text = 'Открыть на GitHub') => link(text, repo.url + suffix, true);
const gitPath = (path) => path.split('/').map(encodeURIComponent).join('/');

export function resetGitHub(hub) {
  screens.get(hub)?.dispose();
  screens.delete(hub);
  requested.delete(hub);
}

export function openGitHubTarget(hub, project, item) {
  hub.closeDialog();
  requested.set(hub, { project, ...item });
  hub.filters.repositories.source = 'github';
  hub.go('repositories', project);
}

function openDevice(hub, onReady) {
  let timer;
  let active = true;
  const body = stack(muted('Запрашиваем код GitHub…'));
  const stop = () => {
    active = false;
    clearTimeout(timer);
    void remote(hub, 'deviceCancel').catch(() => {});
  };
  hub.dialog('Подключить GitHub', body, hub.projectId);
  async function poll() {
    if (!active || !body.isConnected) { if (active) stop(); return; }
    try {
      const result = await remote(hub, 'devicePoll');
      if (!active || !body.isConnected) return;
      if (result.connected) {
        active = false;
        hub.closeDialog();
        await onReady();
      } else if (result.pending) timer = setTimeout(poll, 1500);
    } catch (error) {
      body.replaceChildren(muted(hub.errorText(error)), button('Закрыть', hub.closeDialog));
      stop();
    }
  }
  void remote(hub, 'deviceStart').then(({ userCode, persistent }) => {
    if (!body.isConnected) { stop(); return; }
    body.replaceChildren(muted('Введите код в открывшемся окне GitHub и подтвердите доступ приложения.'),
      row(el('strong', { class: 'fh-git-device' }, userCode), button('Копировать код', () => hub.copy(userCode))),
      link('Открыть страницу GitHub', 'https://github.com/login/device', true),
      !persistent && muted('В этом профиле система не предоставила защищённое хранилище. Подключение действует до закрытия лаунчера.'),
      button('Отмена', () => { stop(); hub.closeDialog(); }));
    timer = setTimeout(poll, 1500);
  }, (error) => { if (body.isConnected) body.replaceChildren(muted(hub.errorText(error))); });
}

function connectRepository(hub, project, onBound) {
  const box = stack(muted('Загружаем установки GitHub App…'));
  hub.dialog('Привязать репозиторий', box, project);
  async function installations(page = 1) {
    try {
      const items = await remote(hub, 'installations', { page });
      if (!box.isConnected) return;
      box.replaceChildren(simpleList(items, (item) => button(item.name, () => void discover(item)),
        'Установите GitHub App на нужные репозитории и обновите список.'),
      row(page > 1 && button('Предыдущая', () => void installations(page - 1)),
        items.length === 30 && button('Следующая', () => void installations(page + 1)),
        button('Обновить', () => void installations(page))));
    } catch (error) { box.replaceChildren(muted(hub.errorText(error))); }
  }
  async function discover(item, page = 1) {
    box.replaceChildren(muted('Загружаем доступные репозитории…'));
    try {
      const repos = await remote(hub, 'discover', { installation: item.id, page });
      if (!box.isConnected) return;
      box.replaceChildren(row(button('К установкам', () => void installations()),
        page > 1 && button('Предыдущая', () => void discover(item, page - 1)),
        repos.length === 30 && button('Следующая', () => void discover(item, page + 1))),
      simpleList(repos, (repo) => row(repo.name, repo.private && badge('Приватный'),
        button('Привязать', () => hub.run(async () => {
          const linked = await remote(hub, 'bind', { project, githubId: repo.githubId });
          hub.closeDialog();
          await onBound(linked);
        }))), 'Этой установке пока недоступны репозитории'));
    } catch (error) { box.replaceChildren(muted(hub.errorText(error))); }
  }
  void installations();
}

function taskPicker(hub, project, repo, target) {
  const tasks = hub.entries('task', project);
  const control = select(tasks.map((task) => [task.id, task.title]), tasks[0]?.id || '', { required: true });
  const form = el('form', { class: 'fh-form' }, label('Задача', control));
  if (!tasks.length) {
    hub.dialog('Связь с задачей', muted('В проекте ещё нет задач.'), project);
    return;
  }
  hub.form('Связать с задачей', form, () => remote(hub, 'linkTask', {
    project, repository: repo.id, task: control.value, ...target,
  }), 'Связать', project);
}

const tokenPattern = /(\/\/.*|#.*|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|class|async|await|import|export|if|else|for|while|def|from|true|false|null|None|self|public|private|select|where|create)\b|\b\d+(?:\.\d+)?\b)/gi;

function codeView(source, path) {
  const goodSyntax = /\.(?:[cm]?[jt]sx?|py|json|ya?ml|css|scss|html?|sh|ps1|c|h|cpp|sql|java|go|rs|rb|php)$/i.test(path);
  const truncated = source.length > 200000;
  const lines = source.slice(0, 200000).split('\n');
  const box = el('div', { class: 'fh-git-code', tabIndex: 0, 'aria-label': 'Исходный код' });
  for (const [index, line] of lines.slice(0, 4000).entries()) {
    const highlighted = goodSyntax ? line.split(tokenPattern).map((text,index) => index % 2 ?
      el('span', { class: /^\s*(?:\/\/|#|\/\*)/.test(text) ? 'token-comment' : /^["'`]/.test(text) ? 'token-string' : 'token-keyword' }, text) : text) : line;
    box.append(el('div', { class: 'fh-git-line' }, el('span', { class: 'line-number', 'aria-hidden': 'true' }, index + 1),
      el('code', null, highlighted)));
  }
  return stack(box, (truncated || lines.length > 4000) && muted('Показан начальный фрагмент. Доступно скачивание файла.'));
}

function diffView(files, onVersions) {
  return simpleList(files, (file) => {
    const details = el('details', null, el('summary', null, row(file.path, badge(file.status),
      badge(`+${file.additions || 0}`, 'online'), badge(`−${file.deletions || 0}`, 'urgent'))));
    details.addEventListener('toggle', () => {
      if (!details.open || details.childElementCount > 1) return;
      const patch = file.patch ? el('pre', { class: 'fh-git-diff', tabIndex: 0 }, file.patch.split('\n').map((line) =>
        el('span', { class: line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : '' }, line || ' '))) :
        muted('GitHub не предоставил текстовый diff для этого файла.');
      details.append(patch, onVersions && button('Открыть обе версии', () => onVersions(file)));
    });
    return details;
  }, 'Изменённых файлов нет');
}

export function githubWorkspace(hub) {
  const project = hub.projectId;
  const account = hub.member.id;
  const existing = screens.get(hub);
  if (existing?.project === project && existing.account === account) {
    existing.follow();
    existing.resume();
    return existing.root;
  }
  existing?.dispose();
  const root = el('div', { class: 'fh-git-root fh-stack' });
  const toolbar = el('div', { class: 'fh-git-toolbar fh-row' });
  const left = el('aside', { class: 'fh-git-pane fh-stack', 'aria-label': 'Репозитории и файлы' });
  const middle = el('section', { class: 'fh-git-pane fh-stack', 'aria-label': 'Содержимое' });
  const right = el('aside', { class: 'fh-git-pane fh-stack', 'aria-label': 'Сведения и история' });
  const panels = el('div', { class: 'fh-git-grid' }, left, middle, right);
  root.append(toolbar, panels);
  const projectSheet = () => hub.project(project);
  let live = true;
  let epoch = 0;
  let fileEpoch = 0;
  let connected;
  let repos = [];
  let active;
  let selectedBranch;
  let head;
  let branches = [];
  let branchPage = 1;
  let chosenPath;
  let pinnedRevision;
  let localPath = '';
  let lastCheck = 0;
  let pending = false;
  const folders = new Map();
  const expanded = new Set(['']);
  let selectedScreen = 'file';
  let pendingTarget;
  let timer;
  let detachedAt;
  let message = '';
  let cached = false;
  const authorized = () => live && hub.member?.id === account && hub.projectId === project;
  const canWrite = () => hub.canWrite(project);
  const command = (op, args = {}) => remote(hub, op, { project, repository: active?.id, ...args });
  const notice = (error) => hub.errorText(error);
  const currentRef = () => head?.sha || selectedBranch;
  const gate = (request) => authorized() && request === epoch;

  async function action(run) {
    try { await run(); }
    catch (error) { if (authorized()) { message = notice(error); renderToolbar(); } }
  }

  function renderToolbar() {
    const sliders = [label('Дерево', field('220', { type: 'range', min: 165, max: 360, oninput: (event) =>
      panels.style.setProperty('--gh-left', `${event.target.value}px`) })),
    label('Сведения', field('220', { type: 'range', min: 170, max: 380, oninput: (event) =>
      panels.style.setProperty('--gh-right', `${event.target.value}px`) }))];
    toolbar.replaceChildren(
      el('strong', null, active?.name || 'GitHub'),
      selectedBranch && badge(selectedBranch), active?.private && badge('Приватный'),
      head && badge(`Синхронизация · ${time(head.syncedAt)}`, cached ? '' : 'online'),
      active && button(pending ? 'Обновляем…' : 'Обновить', () => action(() => refresh(true)), false, { disabled: pending }),
      active && gitLink(active, selectedBranch ? '/tree/' + gitPath(selectedBranch) : ''),
      active && button('Открыть в VS Code', () => action(() => local('localOpen'))),
      active && el('details', { class: 'fh-git-controls' }, el('summary', null, 'Локальная копия и панели'),
        stack(localPath && muted(localPath), row(button('Выбрать папку', () => action(() => local('localChoose'))),
          button('Клонировать', () => action(() => local('localClone'))), localPath && button('Обновить локальную', () => action(() => local('localUpdate')))),
        row(sliders))),
      message && el('p', { class: 'fh-git-status', role: 'status' }, message),
    );
  }

  async function local(op) {
    localPath = await command(op, { ref: selectedBranch });
    if (authorized()) { message = localPath ? `Локальная папка · ${localPath}` : ''; renderToolbar(); }
  }

  function clearContent() {
    fileEpoch += 1;
    head = null;
    chosenPath = null;
    pinnedRevision = null;
    localPath = '';
    message = '';
    cached = false;
    folders.clear();
    expanded.clear();
    expanded.add('');
    middle.replaceChildren();
    right.replaceChildren();
  }

  async function accountStatus() {
    const ticket = ++epoch;
    clearContent();
    active = null;
    selectedBranch = null;
    repos = [];
    left.replaceChildren(muted('Проверяем подключение GitHub…'));
    renderToolbar();
    try {
      connected = await remote(hub, 'account');
      if (!gate(ticket)) return;
      if (!connected.login) {
        left.replaceChildren(button('Подключить GitHub', () => openDevice(hub, accountStatus), true));
        middle.replaceChildren(pane('Подключение GitHub', muted('Подключите свой аккаунт, чтобы открыть репозитории проекта.')));
        return;
      }
      if (!projectSheet()) {
        left.replaceChildren(muted(`GitHub · ${connected.login}`), button('Отключить аккаунт', disconnect));
        middle.replaceChildren(pane('Выберите проект', muted('Смените проект в верхней панели FHub.')));
        return;
      }
      repos = await command('linked');
      if (!gate(ticket)) return;
      if (!follow() && repos.length) await chooseRepository(repos[0]);
      else if (!repos.length) {
        renderLeft();
        middle.replaceChildren(pane('Репозитории проекта', muted('Подключённые GitHub-репозитории, доступные вашему аккаунту, появятся здесь.')));
      }
    } catch (error) {
      if (!gate(ticket)) return;
      left.replaceChildren(button('Повторить подключение', () => void accountStatus()), button('Подключить GitHub', () => openDevice(hub, accountStatus)));
      middle.replaceChildren(pane('Подключение GitHub', muted(notice(error))));
    }
  }

  function disconnect() {
    hub.confirm('Отключить GitHub', 'Завершить подключение этого аккаунта GitHub на данном компьютере?', async () => {
      try { await remote(hub, 'disconnect'); }
      finally { setTimeout(() => { if (authorized()) void accountStatus(); }, 0); }
    });
  }

  function branchSelect(action) {
    const list = [...new Set([selectedBranch, active.primaryBranch || active.defaultBranch, ...branches.map((branch) => branch.name)].filter(Boolean))];
    return select(list.map((name) => [name, name === (active.primaryBranch || active.defaultBranch) ? `${name} · основная FHub` : name]),
      selectedBranch, { 'aria-label': 'Ветка', onchange: (event) => action(event.target.value) });
  }

  function renderLeft() {
    if (!authorized()) return;
    const selectRepo = select(repos.map((repo) => [repo.id, repo.name]), active?.id || '', {
      'aria-label': 'GitHub-репозиторий', onchange: (event) => {
        const picked = repos.find((item) => item.id === event.target.value);
        if (picked) void chooseRepository(picked);
      },
    });
    const search = field('', { type: 'search', placeholder: 'Имя файла', maxLength: 100, 'aria-label': 'Поиск по дереву GitHub' });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && search.value.trim().length >= 2) void action(() => searchTree(search.value.trim()));
      if (event.key === 'Escape') { search.value = ''; renderTree(); }
    });
    left.replaceChildren(
      row(muted(`GitHub · ${connected?.login || '—'}`), button('Отключить аккаунт', disconnect)),
      repos.length > 0 && label('Репозиторий', selectRepo),
      canWrite() && button('Привязать репозиторий', () => connectRepository(hub, project, async (repo) => {
        if (!repos.some((item) => item.id === repo.id)) repos.push(repo);
        await chooseRepository(repo);
      })),
      active && label('Ветка', branchSelect((name) => void chooseBranch(name))),
      active && row(branchPage > 1 && button('‹ Ветки', () => void action(() => pageBranches(branchPage - 1))),
        branches.length === 30 && button('Ветки ›', () => void action(() => pageBranches(branchPage + 1)))),
      active && canWrite() && row(button('Назначить основной', () => action(async () => {
        await command('setPrimary', { branch: selectedBranch });
        active.primaryBranch = selectedBranch;
        renderLeft();
      })), button('Отвязать', () => hub.confirm('Отвязать репозиторий', `Убрать ${active.name} из проекта FHub?`, async () => {
        await command('unbind');
        setTimeout(() => { if (authorized()) void accountStatus(); }, 0);
      }))),
      active && row(search, button('Найти', () => action(() => searchTree(search.value.trim()))),
        button('Дерево', renderTree)),
      tree,
    );
    renderTree();
  }

  const tree = el('div', { class: 'fh-git-tree' });
  function fileButton(item, searching = false) {
    const folder = item.type === 'dir';
    return button(`${folder ? (expanded.has(item.path) ? '▾' : '▸') : '·'} ${searching ? item.path : item.name}`,
      () => action(async () => {
        if (!folder) { await showFile(item.path); return; }
        if (expanded.has(item.path)) expanded.delete(item.path);
        else { expanded.add(item.path); if (!folders.has(item.path)) await readTree(item.path); }
        renderTree();
      }), false, { class: 'fh-entry-link', title: item.path, ...(folder ? { 'aria-expanded': String(expanded.has(item.path)) } : {}) });
  }
  function renderTree() {
    function items(path) {
      const folder = folders.get(path);
      if (!folder) return muted('Загружаем папку…');
      return stack(simpleList(folder.items, (item) => stack(fileButton(item),
        item.type === 'dir' && expanded.has(item.path) && el('div', { class: 'fh-git-children' }, items(item.path))), 'Папка пуста'),
      folder.limited && muted('GitHub ограничил список этой папки.'));
    }
    tree.replaceChildren(active ? items('') : '');
  }

  async function readTree(path = '') {
    const ticket = epoch;
    const result = await command('tree', { path, ref: currentRef() });
    if (gate(ticket)) folders.set(path, result);
  }

  async function searchTree(term) {
    if (term.length < 2) { tree.replaceChildren(muted('Введите не менее двух символов')); return; }
    const ticket = epoch;
    tree.replaceChildren(muted('Ищем файлы по имени…'));
    try {
      const result = await command('search', { query: term, ref: currentRef() });
      if (!gate(ticket)) return;
      tree.replaceChildren(simpleList(result.items, (item) => fileButton(item, true), 'Файлы не найдены'),
        result.limited ? muted('GitHub вернул неполное дерево или список результатов ограничен.') : '');
    } catch (error) { if (gate(ticket)) tree.replaceChildren(muted(notice(error))); }
  }

  async function pageBranches(page) {
    const ticket = epoch;
    const found = await command('branches', { page });
    if (!gate(ticket)) return;
    branches = found;
    branchPage = page;
    renderLeft();
  }

  function tabs() {
    return row(button('Файл', () => chosenPath ? void showFile(chosenPath, pinnedRevision) : middle.replaceChildren(tabs(), muted('Откройте файл в дереве.'))),
      button('Коммиты', () => void showHistory()), button('Сравнить ветки', compareDialog),
      button('Pull Requests', () => void showPulls()),
      canWrite() && active.canPush && !active.archived && button('Создать ветку', () => branchDialog()),
      canWrite() && active.canPush && !active.archived && button('Создать Pull Request', pullDialog));
  }

  async function chooseRepository(repo, target) {
    ++epoch;
    clearContent();
    active = repo;
    selectedBranch = target?.kind === 'branch' ? target.target : repo.primaryBranch || repo.defaultBranch;
    branchPage = 1;
    branches = [];
    selectedScreen = 'file';
    pending = false;
    const ticket = epoch;
    renderToolbar();
    renderLeft();
    middle.replaceChildren(muted('Загружаем репозиторий…'));
    try {
      await Promise.all([pageBranches(1), refresh(true, false)]);
      if (!gate(ticket)) return;
      if (target?.kind === 'file') await showFile(target.target, target.revision);
      if (target?.kind === 'commit') await showCommit(target.target);
      if (target?.kind === 'pull') await showPull(Number(target.target));
      if (!target || ['repository','branch','file'].includes(target.kind)) {
        const location = await command('localPath').catch(() => '');
        if (gate(ticket)) { localPath = location; renderToolbar(); }
      }
    } catch (error) {
      if (gate(ticket)) middle.replaceChildren(pane('Репозиторий не загрузился', muted(notice(error))));
    }
  }

  async function chooseBranch(name) {
    if (name === selectedBranch) return;
    ++epoch;
    clearContent();
    selectedBranch = name;
    selectedScreen = 'file';
    pending = false;
    renderLeft();
    middle.replaceChildren(muted('Загружаем ветку…'));
    await refresh(true, false);
  }

  async function refresh(fresh = false, journal = true) {
    if (!active || pending || !authorized()) return;
    const ticket = epoch;
    pending = true;
    lastCheck = Date.now();
    message = '';
    renderToolbar();
    try {
      const next = await command('head', { ref: selectedBranch, fresh });
      if (!gate(ticket)) return;
      const changed = head?.sha !== next.sha;
      head = next;
      lastCheck = Date.now();
      cached = false;
      if (changed) {
        folders.clear();
        expanded.clear();
        expanded.add('');
        await readTree();
      }
      if (!gate(ticket)) return;
      renderTree();
      if (selectedScreen === 'file') {
        if (changed && chosenPath) await showFile(chosenPath, pinnedRevision);
        else if (!chosenPath) middle.replaceChildren(tabs(), pane('Исходный код', muted('Выберите файл слева. Папки загружаются при открытии.')));
        right.replaceChildren(...(!chosenPath ? [pane('Последний коммит', commitRow(head))] : Array.from(right.childNodes)));
      }
      if (journal) {
        try { await command('sync', { ref: selectedBranch, fresh }); }
        catch (error) { if (gate(ticket)) message = `Журнал пока не обновлён. ${notice(error)}`; }
      }
    } catch (error) {
      if (!gate(ticket)) return;
      const failure = notice(error);
      if (/доступ|истёк|подключите/i.test(failure)) {
        clearContent();
        message = failure;
        active = null;
        repos = [];
        selectedBranch = null;
        middle.replaceChildren(pane('Доступ к GitHub изменился', muted(message), button('Проверить подключение', () => void accountStatus())));
        renderLeft();
      } else {
        message = failure;
        if (head) cached = true;
        else middle.replaceChildren(pane('Репозиторий не загрузился', muted(message)));
      }
    } finally { if (gate(ticket)) { pending = false; renderToolbar(); } }
  }

  function commitRow(commit) {
    return stack(button(firstLine(commit.message) || abbreviated(commit.sha), () => void showCommit(commit.sha), false, { class: 'fh-entry-link' }),
      row(badge(abbreviated(commit.sha)), muted(commit.author), muted(time(commit.date))));
  }

  async function showFile(path, revision) {
    const at = revision || currentRef();
    selectedScreen = 'file';
    chosenPath = path;
    pinnedRevision = revision;
    const ticket = epoch;
    const request = ++fileEpoch;
    const matches = () => gate(ticket) && request === fileEpoch && selectedScreen === 'file';
    const loadHistory = command('history', { path, ref: at }).catch(() => []);
    middle.replaceChildren(tabs(), muted(`Загружаем ${path}…`));
    right.replaceChildren(pane('Файл', path, muted('Загружаем историю…')));
    const linkTarget = { kind: 'file', target: path, revision: at };
    const download = button('Скачать', () => action(() => command('file', { path, ref: at, download: true })));
    let result;
    try {
      result = await command('file', { path, ref: at });
      if (!matches()) return;
      const data = result.preview;
      let content = muted('Для этого формата предпросмотр недоступен.');
      if (data?.text != null) content = /\.md(?:own)?$/i.test(path) ? markdown(data.text.slice(0, 200000)) : codeView(data.text, path);
      if (data?.mime && data.bytes) {
        const object = URL.createObjectURL(new Blob([data.bytes], { type: data.mime }));
        const image = el('img', { alt: path, class: 'fh-git-image' });
        image.onload = image.onerror = () => URL.revokeObjectURL(object);
        image.src = object;
        content = image;
      }
      middle.replaceChildren(tabs(), row(el('strong', null, path), download,
        data?.text != null && button('Копировать код', () => hub.copy(data.text)),
        gitLink(active, '/blob/' + encodeURIComponent(at) + '/' + gitPath(path))), content);
    } catch (error) {
      if (!matches()) return;
      middle.replaceChildren(tabs(), pane(path, muted(notice(error)), download, gitLink(active, '/blob/' + encodeURIComponent(at) + '/' + gitPath(path))));
    }
    const commits = await loadHistory;
    if (!matches()) return;
    const linked = await relatedTasks(linkTarget);
    if (!matches()) return;
    right.replaceChildren(pane('Файл', path, result && row(muted(size(result.size)), badge(abbreviated(result.sha)))),
      pane('История файла', simpleList(commits, commitRow, 'Коммиты не найдены')),
      pane('Связанные задачи', linked, canWrite() && button('Связать файл', () => taskPicker(hub, project, active, linkTarget))));
  }

  async function relatedTasks(target) {
    try {
      const ids = await command('relatedTasks', target);
      return simpleList(hub.entries('task', project).filter((task) => ids.includes(task.id)), (task) =>
        button(task.title, () => hub.run(() => hub.open(task.id, 'task')), false, { class: 'fh-entry-link' }));
    } catch { return muted('Связанные задачи пока недоступны'); }
  }

  async function showHistory(page = 1) {
    selectedScreen = 'history';
    const ticket = ++fileEpoch;
    middle.replaceChildren(tabs(), muted('Загружаем коммиты…'));
    await action(async () => {
      const items = await command('history', { ref: currentRef(), page });
      if (!authorized() || ticket !== fileEpoch) return;
      middle.replaceChildren(tabs(), pane('История ветки', simpleList(items, commitRow),
        row(page > 1 && button('Назад', () => void showHistory(page - 1)), items.length === 30 && button('Далее', () => void showHistory(page + 1)))));
      right.replaceChildren(pane('Ветка', selectedBranch, head && commitRow(head),
        canWrite() && button('Связать ветку', () => taskPicker(hub, project, active, { kind: 'branch', target: selectedBranch }))));
    });
  }

  async function showVersions(file, leftRef, rightRef) {
    if (!leftRef || !rightRef) return;
    const paths = [file.previousPath || file.path, file.path];
    const panel = stack(muted('Загружаем версии файла…'));
    hub.dialog(file.path, panel, project);
    const results = await Promise.allSettled(paths.map((path, index) => command('file', { path, ref: index ? rightRef : leftRef })));
    if (!panel.isConnected) return;
    panel.replaceChildren(el('div', { class: 'fh-columns' }, results.map((item, index) =>
      pane(index ? 'Новая версия' : 'Предыдущая версия',
        item.status === 'fulfilled' && item.value.preview?.text != null ? codeView(item.value.preview.text, paths[index]) :
          muted(item.status === 'rejected' ? notice(item.reason) : 'Текстовый предпросмотр недоступен')))));
  }

  async function showCommit(sha) {
    selectedScreen = 'commit';
    const ticket = ++fileEpoch;
    middle.replaceChildren(tabs(), muted('Загружаем изменения коммита…'));
    await action(async () => {
      const data = await command('commit', { sha });
      if (!authorized() || ticket !== fileEpoch) return;
      middle.replaceChildren(tabs(), pane(firstLine(data.message), el('p', { class: 'fh-text' }, data.message.split('\n').slice(1).join('\n')),
        diffView(data.files, data.parents[0] && ((file) => void showVersions(file, data.parents[0], data.sha))),
        data.limited && muted('Показаны первые 100 изменённых файлов.')));
      right.replaceChildren(pane('Коммит', data.sha, muted(data.author), muted(time(data.date)),
        data.stats && row(badge(`+${data.stats.additions}`, 'online'), badge(`−${data.stats.deletions}`, 'urgent')),
        gitLink(active, '/commit/' + data.sha), canWrite() && button('Связать коммит', () =>
          taskPicker(hub, project, active, { kind: 'commit', target: data.sha }))));
    });
  }

  async function showPulls(state = 'open', page = 1) {
    selectedScreen = 'pulls';
    const ticket = ++fileEpoch;
    middle.replaceChildren(tabs(), muted('Загружаем Pull Requests…'));
    await action(async () => {
      const result = await command('pulls', { state, page });
      if (!authorized() || ticket !== fileEpoch) return;
      middle.replaceChildren(tabs(), pane('Pull Requests',
        label('Состояние', select([['open','Открытые'],['closed','Закрытые и объединённые'],['all','Все']], state,
          { onchange: (event) => void showPulls(event.target.value) })),
        simpleList(result, (item) => row(button(`#${item.number} ${item.title}`, () => void showPull(item.number), false, { class: 'fh-entry-link' }),
          badge(statusLabels[item.state]), muted(item.author)), 'Pull Requests не найдены'),
        row(page > 1 && button('Назад', () => void showPulls(state, page - 1)), result.length === 30 && button('Далее', () => void showPulls(state, page + 1)))));
      right.replaceChildren();
    });
  }

  async function showPull(number, page = 1) {
    selectedScreen = 'pull';
    const ticket = ++fileEpoch;
    middle.replaceChildren(tabs(), muted('Загружаем Pull Request…'));
    await action(async () => {
      const result = await command('pull', { number, page });
      if (!authorized() || ticket !== fileEpoch) return;
      middle.replaceChildren(tabs(), pane(`#${number} ${result.title}`, markdown(result.body),
        diffView(result.files), row(page > 1 && button('Назад', () => void showPull(number, page - 1)),
          result.more && button('Следующие файлы', () => void showPull(number, page + 1)))));
      right.replaceChildren(pane('Pull Request', row(badge(statusLabels[result.state]), muted(result.author)),
        muted(`${result.head} → ${result.base}`), muted(time(result.createdAt)),
        muted(statusLabels[result.checks] || result.checks || 'Статус проверок недоступен'), gitLink(active, '/pull/' + number),
        canWrite() && button('Связать Pull Request', () => taskPicker(hub, project, active, { kind: 'pull', target: String(number) }))));
    });
  }

  function compareDialog() {
    const base = field(active.primaryBranch || active.defaultBranch, { required: true, maxLength: 250 });
    const head = field(selectedBranch, { required: true, maxLength: 250 });
    hub.form('Сравнить ветки', el('form', { class: 'fh-form' }, label('Базовая ветка', base), label('Сравниваемая ветка', head)), async () => {
      const result = await command('compare', { base: base.value.trim(), head: head.value.trim() });
      selectedScreen = 'compare';
      middle.replaceChildren(tabs(), pane('Различия веток', row(badge(`Впереди · ${result.ahead}`), badge(`Позади · ${result.behind}`)),
        diffView(result.files, (file) => void showVersions(file, result.base, result.head)),
        result.limited && muted('Показаны первые 100 изменённых файлов.')));
      right.replaceChildren(pane('Коммиты сравнения', simpleList(result.commits, commitRow)));
    }, 'Сравнить', project);
  }

  function branchDialog(task) {
    const name = field('', { required: true, maxLength: 250, placeholder: 'fix/card-market' });
    const source = field(selectedBranch, { required: true, maxLength: 250 });
    hub.form('Создать ветку GitHub', el('form', { class: 'fh-form' }, label('Имя ветки', name), label('На основе ветки', source)), async () => {
      const created = await command('createBranch', { branch: name.value.trim(), base: source.value.trim() });
      if (created.canceled) throw new Error('Создание ветки отменено');
      if (task) await command('linkTask', { task, kind: 'branch', target: created.name });
      await pageBranches(1);
      await chooseBranch(created.name);
      if (!created.journalSaved) { message = 'Ветка создана, событие пока не попало в журнал'; renderToolbar(); }
    }, 'Проверить и подтвердить', project);
  }

  function pullDialog() {
    const title = field('', { required: true, maxLength: 256 });
    const head = field(selectedBranch, { required: true, maxLength: 250 });
    const base = field(active.primaryBranch || active.defaultBranch, { required: true, maxLength: 250 });
    const description = area('', { maxLength: 10000 });
    hub.form('Создать Pull Request', el('form', { class: 'fh-form' }, label('Название', title), label('Исходная ветка', head),
      label('Целевая ветка', base), label('Описание', description)), async () => {
      const result = await command('createPull', { title: title.value, base: base.value.trim(), head: head.value.trim(), body: description.value });
      if (result.canceled) throw new Error('Создание Pull Request отменено');
      await showPull(result.number);
      if (!result.journalSaved) { message = 'Pull Request создан, журнал обновится при синхронизации'; renderToolbar(); }
    }, 'Проверить и подтвердить', project);
  }

  function follow() {
    if (requested.has(hub)) pendingTarget = requested.get(hub);
    if (!pendingTarget || pendingTarget.project !== project || !repos.length) return false;
    const target = pendingTarget;
    pendingTarget = null;
    requested.delete(hub);
    const repo = repos.find((item) => item.id === target.repository);
    if (!repo) { middle.replaceChildren(pane('Репозиторий недоступен', muted('Проверьте доступ GitHub к связанной записи.'))); return true; }
    if (target.kind === 'taskBranch') {
      void chooseRepository(repo).then(() => { if (authorized() && active?.id === repo.id) branchDialog(target.target); });
    } else void chooseRepository(repo, target);
    return true;
  }

  function schedule() {
    clearInterval(timer);
    timer = setInterval(() => {
      if (!live || !root.isConnected) {
        detachedAt ||= Date.now();
        if (Date.now() - detachedAt > 150000) clearInterval(timer);
        return;
      }
      detachedAt = null;
      if (active && Date.now() - lastCheck >= 120000) void refresh(false);
    }, 12000);
  }
  const screen = { project, account, root, follow, resume() {
    if (detachedAt) {
      detachedAt = null;
      schedule();
      if (active) void refresh(false, false);
    }
  }, dispose() { live = false; epoch += 1; clearInterval(timer); root.replaceChildren(); } };
  screens.set(hub, screen);
  schedule();
  queueMicrotask(() => { if (root.isConnected) void accountStatus(); });
  return root;
}

export function githubTaskPane(hub, task) {
  const box = stack(button('Загрузить связанные записи GitHub', () => hub.run(load)),
    hub.canWrite(task.project_id) && button('Связать репозиторий или создать рабочую ветку', () => hub.run(choose)));
  async function load() {
    box.replaceChildren(muted('Проверяем доступ к GitHub…'));
    try {
      const items = await remote(hub, 'taskLinks', { project: task.project_id, task: task.id });
      if (!box.isConnected) return;
      box.replaceChildren(simpleList(items, (item) => row(badge(caption[item.kind]), item.repository.name,
        button(item.target || 'Открыть репозиторий', () => openGitHubTarget(hub, task.project_id, {
          repository: item.repository_id, kind: item.kind, target: item.target, revision: item.revision,
        }), false, { class: 'fh-entry-link' }),
        hub.canWrite(task.project_id) && button('Отвязать', () => hub.run(async () => {
          await remote(hub, 'unlinkTask', { project: task.project_id, task: task.id, repository: item.repository_id, link: item.id });
          await load();
        }))), 'Доступных связанных записей пока нет'),
      hub.canWrite(task.project_id) && button('Связать репозиторий или создать рабочую ветку', () => hub.run(choose)));
    } catch (error) { if (box.isConnected) box.replaceChildren(muted(hub.errorText(error)), button('Повторить', () => void load())); }
  }
  async function choose() {
    const repos = await remote(hub, 'linked', { project: task.project_id });
    hub.dialog('GitHub для задачи', simpleList(repos, (repo) => row(repo.name,
      button('Связать репозиторий', () => hub.run(async () => {
        await remote(hub, 'linkTask', { project: task.project_id, repository: repo.id, task: task.id, kind: 'repository' });
        hub.closeDialog();
      })), repo.canPush && !repo.archived && button('Создать рабочую ветку', () =>
        openGitHubTarget(hub, task.project_id, { repository: repo.id, kind: 'taskBranch', target: task.id }))),
    'Привяжите репозиторий в разделе «Репозитории»'), task.project_id);
  }
  return pane('GitHub', box);
}

export function githubJournal(hub) {
  const state = el('div', { class: 'fh-stack' }, muted('Проверяем доступ к событиям GitHub…'));
  const project = hub.projectId;
  if (!project) { state.replaceChildren(muted('Выберите проект для просмотра событий GitHub.')); return state; }
  async function load() {
    try {
      const items = await remote(hub, 'journal', { project });
      if (!state.isConnected) return;
      state.replaceChildren(simpleList(items, (item) => stack(
        row(badge(eventLabels[item.kind]), item.repository.name, muted(hub.project(project)?.title)),
        row(item.title, muted(item.actor), muted(time(item.occurred_at))),
        row(['commit','pull_open','pull_merged','branch','updated'].includes(item.kind) &&
          button('Открыть', () => openGitHubTarget(hub, project, { repository: item.repository_id,
            kind: item.kind.startsWith('pull') ? 'pull' : item.kind === 'updated' ? 'commit' : item.kind, target: item.target })),
        item.kind === 'release' && gitLink(item.repository, '/releases'))), 'Доступных событий пока нет'));
    } catch (error) { if (state.isConnected) state.replaceChildren(muted(hub.errorText(error)), button('Повторить', () => void load())); }
  }
  queueMicrotask(() => { if (state.isConnected) void load(); });
  return state;
}
