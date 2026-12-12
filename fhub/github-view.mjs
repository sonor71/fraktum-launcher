import { date } from './domain.mjs';
import { liveFromRepository } from './live-view.mjs';
import { area, badge, button, el, field, label, link, markdown, muted, pane, row, select, simpleList, stack } from './ui.mjs';

const screens = new WeakMap();
const requested = new WeakMap();
export const replaceGitHubContent = (node, ...children) => node.replaceChildren(...children.filter(child => child != null && child !== false));
const replace = replaceGitHubContent;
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
      replace(body, muted(hub.errorText(error)), button('Закрыть', hub.closeDialog));
      stop();
    }
  }
  void remote(hub, 'deviceStart').then(({ userCode, persistent }) => {
    if (!body.isConnected) { stop(); return; }
    replace(body, muted('Введите код в открывшемся окне GitHub и подтвердите доступ приложения.'),
      row(el('strong', { class: 'fh-git-device' }, userCode), button('Копировать код', () => hub.copy(userCode))),
      link('Открыть страницу GitHub', 'https://github.com/login/device', true),
      !persistent && muted('В этом профиле система не предоставила защищённое хранилище. Подключение действует до закрытия лаунчера.'),
      button('Отмена', () => { stop(); hub.closeDialog(); }));
    timer = setTimeout(poll, 1500);
  }, (error) => { if (body.isConnected) replace(body, muted(hub.errorText(error))); });
}

function connectRepository(hub, project, onBound) {
  const box = stack(muted('Загружаем установки GitHub App…'));
  hub.dialog('Подключить командный репозиторий', box, project);
  async function installations(page = 1) {
    try {
      const items = await remote(hub, 'installations', { page });
      if (!box.isConnected) return;
      replace(box, simpleList(items, (item) => button(item.name, () => void discover(item)),
        'Установите GitHub App на нужные репозитории и обновите список.'),
      row(page > 1 && button('Предыдущая', () => void installations(page - 1)),
        items.length === 30 && button('Следующая', () => void installations(page + 1)),
        button('Обновить', () => void installations(page))));
    } catch (error) { replace(box, muted(hub.errorText(error))); }
  }
  async function discover(item, page = 1) {
    replace(box, muted('Загружаем доступные репозитории…'));
    try {
      const repos = await remote(hub, 'discover', { installation: item.id, page });
      if (!box.isConnected) return;
      replace(box, row(button('К установкам', () => void installations()),
        page > 1 && button('Предыдущая', () => void discover(item, page - 1)),
        repos.length === 30 && button('Следующая', () => void discover(item, page + 1))),
      simpleList(repos, (repo) => row(repo.name, repo.private && badge('Приватный'),
        button('Привязать', () => hub.run(async () => {
          const linked = await remote(hub, 'bind', { project, githubId: repo.githubId, installation: item.id });
          hub.closeDialog();
          await onBound(linked);
        }))), 'Этой установке пока недоступны репозитории'));
    } catch (error) { replace(box, muted(hub.errorText(error))); }
  }
  void installations();
}

export function manageGitHubProject(hub, project, onChange = () => {}) {
  const panel = stack();
  let generation = 0;
  function open() {
    hub.dialog('GitHub · настройки проекта', panel, project);
    void load();
  }
  async function load() {
    const ticket = ++generation;
    replace(panel, muted('Загружаем командные подключения…'));
    try {
      const repos = await remote(hub, 'teamSettings', { project });
      if (ticket !== generation || !panel.isConnected) return;
      replace(panel, simpleList(repos, repo => row(repo.name, repo.primaryBranch && badge(repo.primaryBranch),
        button('Отключить', () => hub.confirm('Отключить командный репозиторий', repo.name, async () => {
          await remote(hub, 'teamUnbind', { project, repository: repo.id });
          await onChange();
          setTimeout(open, 0);
        }))), 'Командных репозиториев пока нет'),
      button('Подключить репозиторий', () => hub.run(async () => {
        const account = await remote(hub, 'account');
        const choose = () => connectRepository(hub, project, async () => {
          await onChange();
          open();
        });
        if (account.login) choose();
        else openDevice(hub, choose);
      }), true));
    } catch (error) {
      if (ticket === generation && panel.isConnected) replace(panel, muted(hub.errorText(error)));
    }
  }
  open();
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

const tokenPattern = /(\/\/.*|#(?=\s|!).*|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|class|async|await|import|export|if|else|for|while|def|from|true|false|null|None|self|public|private|select|where|create)\b|\b\d+(?:\.\d+)?\b)/gi;

function codeView(source, path) {
  const goodSyntax = /\.(?:[cm]?[jt]sx?|py|json|ya?ml|css|scss|html?|sh|ps1|c|h|cpp|sql|java|go|rs|rb|php)$/i.test(path);
  const truncated = source.length > 200000;
  const lines = source.slice(0, 200000).split('\n');
  const box = el('div', { class: 'fh-git-code', tabIndex: 0, 'aria-label': 'Исходный код ' + path });
  const wrap = field('', { type: 'checkbox', onchange: (event) => box.classList.toggle('wrap', event.target.checked) });
  for (const [index, line] of lines.slice(0, 4000).entries()) {
    const highlighted = goodSyntax ? line.split(tokenPattern).map((text,index) => index % 2 ?
      el('span', { class: /^\s*(?:\/\/|#|\/\*)/.test(text) ? 'token-comment' : /^["'`]/.test(text) ? 'token-string' : 'token-keyword' }, text) : text) : line;
    box.append(el('div', { class: 'fh-git-line' }, el('span', { class: 'line-number', 'aria-hidden': 'true' }, index + 1),
      el('code', null, highlighted)));
  }
  const count = lines.length > 4000 || truncated ? `Первые ${Math.min(lines.length, 4000)} строк · доступно скачивание` : `Строк: ${lines.length}`;
  return stack(row(muted(count), el('label', { class: 'fh-check fh-git-wrap' }, wrap, 'Перенос строк')), box);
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
  let bindingIssues = [];
  let listFailure = '';
  let listLoading = false;
  let lastListCheck = 0;
  let active;
  let selectedBranch;
  let head;
  let branches = [];
  let branchPage = 1;
  let chosenPath;
  let directory = '';
  let query = '';
  let searchResults;
  let searchSerial = 0;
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
  const listButton = button('Обновить список', () => void syncBindings(true));

  async function action(run) {
    try { await run(); }
    catch (error) { if (authorized()) { message = notice(error); renderToolbar(); } }
  }

  function renderToolbar() {
    const panelWidth = (property) => parseInt(panels.style.getPropertyValue(property), 10) || 220;
    const sliders = [label('Дерево', field(panelWidth('--gh-left'), { type: 'range', min: 165, max: 360, oninput: (event) =>
      panels.style.setProperty('--gh-left', `${event.target.value}px`) })),
    label('Сведения', field(panelWidth('--gh-right'), { type: 'range', min: 170, max: 380, oninput: (event) =>
      panels.style.setProperty('--gh-right', `${event.target.value}px`) }))];
    replace(toolbar,
      el('div', { class: 'fh-git-identity' }, el('strong', null, active?.name || 'GitHub'),
        selectedBranch && el('span', { class: 'fh-git-branch' }, 'Ветка: ', selectedBranch)), active?.private && badge('Приватный'),
      head && badge(`Синхронизация · ${time(head.syncedAt)}`, cached ? '' : 'online'),
      projectSheet() && listButton,
      active && button(pending ? 'Обновляем…' : 'Обновить', () => action(() => refresh(true)), false, { disabled: pending }),
      active?.team && badge('Командный'),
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
    directory = '';
    query = '';
    searchResults = undefined;
    searchSerial += 1;
    pinnedRevision = null;
    localPath = '';
    message = '';
    cached = false;
    folders.clear();
    expanded.clear();
    expanded.add('');
    replace(middle);
    replace(right);
  }

  async function accountStatus() {
    if (!projectSheet()) { await syncBindings(); return; }
    void remote(hub, 'account').then(value => {
      if (authorized() && projectSheet()) { connected = value; renderLeft(); }
    }).catch(() => {});
    await syncBindings(true);
  }

  async function syncBindings(fresh = false) {
    if (!authorized() || listLoading) return;
    if (!projectSheet()) {
      renderToolbar();
      renderLeft();
      replace(middle, pane('Выберите проект', muted('Смените проект в верхней панели FHub.')));
      return;
    }
    listLoading = true;
    listButton.disabled = true;
    listButton.textContent = 'Проверяем список…';
    lastListCheck = Date.now();
    if (!left.childElementCount) replace(left, muted('Проверяем репозитории проекта…'));
    if (!toolbar.childElementCount) renderToolbar();
    try {
      const result = await command('linked', { diagnostics: true, fresh });
      if (!authorized()) return;
      const next = Array.isArray(result) ? result : result.repositories;
      const issues = Array.isArray(result) ? [] : result.issues;
      const changed = listFailure || JSON.stringify([repos, bindingIssues]) !== JSON.stringify([next, issues]);
      repos = next;
      bindingIssues = issues;
      listFailure = '';
      if (follow()) return;
      const current = active && repos.find((item) => item.id === active.id);
      if (!current) {
        if (repos.length) { await chooseRepository(repos[0]); return; }
        if (active || changed || fresh || !middle.childElementCount) {
          resetRepository();
          renderLeft();
          replace(middle, pane('Репозитории проекта', muted(bindingIssues.length ?
            'Связь с GitHub App требует проверки. Подробности указаны слева.' : 'Здесь появятся подключённые репозитории проекта.')));
        }
      } else if (active.team !== current.team || active.name !== current.name) {
        await chooseRepository(current);
      } else {
        active = current;
        if (changed) renderLeft();
      }
    } catch (error) {
      if (!authorized()) return;
      if ([401, 403, 404].includes(error.status)) {
        repos = [];
        bindingIssues = [];
        resetRepository();
      }
      listFailure = notice(error);
      renderLeft();
      if (!active) replace(middle, pane('Не удалось проверить репозитории проекта', muted(listFailure)));
    } finally {
      listLoading = false;
      listButton.disabled = false;
      listButton.textContent = 'Обновить список';
      if (authorized() && (fresh || !active || listFailure)) renderToolbar();
    }
  }

  function resetRepository() {
    epoch += 1;
    clearContent();
    active = null;
    selectedBranch = null;
    pending = false;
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
    const search = field(query, { type: 'search', placeholder: 'Найти файл', maxLength: 100, 'aria-label': 'Поиск по дереву GitHub' });
    search.addEventListener('input', () => {
      query = search.value;
      if (!query) clearSearch();
    });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && search.value.trim().length >= 2) void action(() => searchTree(search.value.trim()));
      if (event.key === 'Escape') { search.value = ''; clearSearch(); }
    });
    replace(left,
      (listFailure || bindingIssues.length) && el('div', { class: 'fh-stack', role: 'status' },
        listFailure && muted(`Список репозиториев не обновлён. ${listFailure}`),
        bindingIssues.map((issue) => stack(el('strong', null, issue.name || 'Командный репозиторий'),
          muted(issue.message + (issue.retryAfter ? ` Повторите через ${Math.ceil(issue.retryAfter)} с.` : ''))))),
      active && label('Репозиторий', selectRepo),
      active && label('Ветка', branchSelect((name) => void chooseBranch(name))),
      active && row(branchPage > 1 && button('‹ Ветки', () => void action(() => pageBranches(branchPage - 1))),
        branches.length === 30 && button('Ветки ›', () => void action(() => pageBranches(branchPage + 1)))),
      el('details', { class: 'fh-git-tools' }, el('summary', null, 'Подключение и права'),
        stack(connected?.login
          ? row(muted(`Личный GitHub · ${connected.login}`), button('Отключить аккаунт', disconnect))
          : button('Подключить личный GitHub', () => openDevice(hub, accountStatus)),
        projectSheet() && hub.manager() && canWrite() && button('Настройки GitHub проекта',
          () => manageGitHubProject(hub, project, accountStatus)),
        active && canWrite() && (!active.team || hub.manager()) && row(button('Назначить основной', () => action(async () => {
          await command('setPrimary', { branch: selectedBranch });
          active.primaryBranch = selectedBranch;
          renderLeft();
        })), hub.manager() && button('Отвязать', () => hub.confirm('Отвязать репозиторий', `Убрать ${active.name} из проекта FHub?`, async () => {
          await command(active.team ? 'teamUnbind' : 'unbind');
          setTimeout(() => { if (authorized()) void accountStatus(); }, 0);
        }))))),
      !active && repos.length > 0 && label('Репозиторий', selectRepo),
      active && el('div', { class: 'fh-git-search' }, search, button('Найти', () => action(() => searchTree(search.value.trim()))),
        button('К дереву', () => { search.value = ''; clearSearch(); })),
      active && el('h3', { class: 'fh-git-tree-label' }, 'Дерево файлов'),
      tree,
    );
    renderTree();
  }

  const tree = el('div', { class: 'fh-git-tree' });
  const byName = (items) => [...items].sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name));

  function fileButton(item, searching = false) {
    const folder = item.type === 'dir';
    const current = item.path === (chosenPath || directory) && selectedScreen === 'file';
    return button([el('span', { class: 'fh-git-file-icon', 'aria-hidden': 'true' }, folder ? '▱' : '·'),
      el('span', null, searching ? item.path : item.name)],
    () => void (folder ? showDirectory(item.path) : showFile(item.path)), false,
    { class: 'fh-git-file-button', title: item.path, 'aria-current': current ? 'true' : null,
      'data-tree-path': item.path, 'data-tree-control': 'file' });
  }

  function renderTree() {
    const focused = document.activeElement;
    const restore = tree.contains(focused) ? [focused.dataset.treePath, focused.dataset.treeControl] : null;
    function items(path) {
      const folder = folders.get(path);
      if (!folder) return muted('Загружаем папку…');
      return stack(simpleList(byName(folder.items), (item) => {
        const open = expanded.has(item.path);
        const dir = item.type === 'dir';
        const disclosure = dir && button(open ? '▾' : '▸', () => void toggleFolder(item.path), false, {
          class: 'fh-git-disclosure', 'aria-expanded': String(open), 'aria-label': `${open ? 'Свернуть' : 'Развернуть'} ${item.name}`,
          'data-tree-path': item.path, 'data-tree-control': 'disclosure',
        });
        return stack(el('div', { class: 'fh-git-tree-row' }, disclosure || el('span'), fileButton(item)),
          dir && open && el('div', { class: 'fh-git-children' }, items(item.path)));
      }, 'Папка пуста'), folder.limited && muted('GitHub ограничил список этой папки.'));
    }
    const result = searchResults;
    replace(tree, active && (result ? stack(result.status ? el('p', { role: 'status' }, result.status) :
      simpleList(result.items, (item) => fileButton(item, true), 'Файлы не найдены'),
      result.limited && muted('GitHub ограничил список результатов.')) : items('')));
    if (restore) [...tree.querySelectorAll('button')].find((item) =>
      item.dataset.treePath === restore[0] && item.dataset.treeControl === restore[1])?.focus({ preventScroll: true });
  }

  async function toggleFolder(path) {
    if (expanded.has(path)) { expanded.delete(path); renderTree(); return; }
    const ticket = epoch;
    expanded.add(path);
    renderTree();
    try { if (!folders.has(path)) await readTree(path); }
    catch (error) {
      if (gate(ticket)) {
        expanded.delete(path);
        message = notice(error);
        renderToolbar();
      }
    }
    if (gate(ticket)) renderTree();
  }

  async function readTree(path = '') {
    const ticket = epoch;
    const result = await command('tree', { path, ref: currentRef() });
    if (gate(ticket)) folders.set(path, result);
  }

  function clearSearch() {
    query = '';
    searchSerial += 1;
    searchResults = undefined;
    renderTree();
  }

  async function searchTree(term) {
    const ticket = epoch, serial = ++searchSerial;
    searchResults = { status: term.length < 2 ? 'Введите не менее двух символов' : 'Ищем файлы по имени…' };
    renderTree();
    if (term.length < 2) return;
    try {
      const result = await command('search', { query: term, ref: currentRef() });
      if (gate(ticket) && serial === searchSerial) { searchResults = result; renderTree(); }
    } catch (error) {
      if (gate(ticket) && serial === searchSerial) { searchResults = { status: notice(error) }; renderTree(); }
    }
  }

  function breadcrumbs(path, file = false) {
    const parts = path ? path.split('/') : [];
    const nodes = [parts.length ? button('Файлы', () => void showDirectory(''), false, { class: 'fh-entry-link' }) :
      el('span', { 'aria-current': 'location' }, 'Файлы')];
    parts.forEach((name, i) => {
      nodes.push(el('span', { class: 'fh-git-slash', 'aria-hidden': 'true' }, '/'));
      nodes.push(i === parts.length - 1 ? el('span', { 'aria-current': 'location' }, name) :
        file && pinnedRevision ? el('span', null, name) :
          button(name, () => void showDirectory(parts.slice(0, i + 1).join('/')), false, { class: 'fh-entry-link' }));
    });
    return el('nav', { class: 'fh-git-breadcrumb', 'aria-label': 'Путь к файлу' }, nodes);
  }

  function directoryPage() {
    const folder = folders.get(directory);
    if (!folder) return;
    const parent = directory.includes('/') ? directory.slice(0, directory.lastIndexOf('/')) : '';
    replace(middle, tabs(), breadcrumbs(directory), el('section', { class: 'fh-git-directory' },
      head && el('div', { class: 'fh-git-last' }, commitRow(head)),
      el('div', { class: 'fh-git-directory-head' }, el('span', null, 'Имя'), el('span', null, 'Размер')),
      directory && el('div', { class: 'fh-git-directory-row' },
        button('↑ На уровень выше', () => void showDirectory(parent), false, { class: 'fh-entry-link' })),
      ...byName(folder.items).map((item) => el('div', { class: 'fh-git-directory-row' }, fileButton(item),
        el('span', { class: 'fh-muted' }, item.type === 'dir' ? 'Папка' : size(item.size)))),
      !folder.items.length && el('p', { class: 'fh-git-empty fh-muted' }, 'Папка пуста'),
      folder.limited && el('p', { class: 'fh-git-empty fh-muted' }, 'GitHub ограничил список этой папки.')));
    replace(right, pane('Ветка', badge(selectedBranch), head && commitRow(head)));
  }

  async function showDirectory(path, { focus = true } = {}) {
    selectedScreen = 'file';
    chosenPath = null;
    pinnedRevision = null;
    directory = path;
    const ticket = epoch, request = ++fileEpoch;
    const matches = () => gate(ticket) && request === fileEpoch;
    const treeFocus = tree.contains(document.activeElement);
    const middleFocus = middle.contains(document.activeElement);
    if (!folders.has(path)) replace(middle, tabs(), breadcrumbs(path), el('p', { class: 'fh-muted', role: 'status' }, 'Загружаем папку…'));
    expanded.add(path);
    try {
      if (!folders.has(path)) await readTree(path);
      if (!matches()) return;
      renderTree();
      directoryPage();
      if (focus && !treeFocus && (middleFocus || document.activeElement === document.body)) {
        middle.querySelector('.fh-git-directory button, .fh-git-tabs button')?.focus({ preventScroll: true });
      }
    } catch (error) {
      if (matches()) replace(middle, tabs(), breadcrumbs(path), pane('Не удалось открыть папку',
        muted(notice(error)), button('Повторить', () => void showDirectory(path))));
    }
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
    const current = { file: 'file', history: 'history', commit: 'history', pulls: 'pulls', pull: 'pulls', compare: 'compare' }[selectedScreen];
    const tab = (key, title, action) => button(title, action, false, {
      class: 'fh-git-tab', 'aria-current': key === current ? 'page' : null,
    });
    return el('nav', { class: 'fh-git-tabs', 'aria-label': 'Режим репозитория' },
      tab('file', 'Файлы', () => chosenPath ? void showFile(chosenPath, pinnedRevision) : void showDirectory(directory)),
      tab('history', 'Коммиты', () => void showHistory()), tab('pulls', 'Pull Requests', () => void showPulls()),
      tab('compare', 'Сравнить ветки', compareDialog),
      canWrite() && active.canPush && !active.archived && el('details', { class: 'fh-git-tools' },
        el('summary', null, 'Создать'), stack(button('Ветку', () => branchDialog()), button('Pull Request', pullDialog))));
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
    replace(middle, muted('Загружаем репозиторий…'));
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
      if (gate(ticket)) replace(middle, pane('Репозиторий не загрузился', muted(notice(error))));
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
    replace(middle, muted('Загружаем ветку…'));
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
        if (directory) {
          try { await readTree(directory); }
          catch (error) {
            if (error.status !== 404) throw error;
            if (gate(ticket)) directory = '';
          }
        }
      }
      if (!gate(ticket)) return;
      renderTree();
      if (selectedScreen === 'file') {
        if (changed && chosenPath) await showFile(chosenPath, pinnedRevision);
        else if (!chosenPath) directoryPage();
      }
      if (journal) {
        try { await command('sync', { ref: selectedBranch, fresh }); }
        catch (error) { if (gate(ticket)) message = `Журнал пока не обновлён. ${notice(error)}`; }
      }
    } catch (error) {
      if (!gate(ticket)) return;
      const failure = notice(error);
      if ([401, 403, 404].includes(error.status)) {
        const unavailable = active.id;
        resetRepository();
        repos = repos.filter((item) => item.id !== unavailable);
        replace(middle, pane('Доступ к GitHub изменился', muted(failure), button('Проверить подключение', () => void syncBindings(true))));
        renderLeft();
        renderToolbar();
      } else {
        message = failure;
        if (head) cached = true;
        else replace(middle, pane('Репозиторий не загрузился', muted(message)));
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
    directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    pinnedRevision = revision;
    renderTree();
    const ticket = epoch;
    const request = ++fileEpoch;
    const matches = () => gate(ticket) && request === fileEpoch && selectedScreen === 'file';
    const loadHistory = command('history', { path, ref: at }).catch(() => []);
    replace(middle, tabs(), breadcrumbs(path, true), el('p', { class: 'fh-muted', role: 'status' }, `Загружаем ${path}…`));
    replace(right, pane('Файл', path, muted('Загружаем историю…')));
    const linkTarget = { kind: 'file', target: path, revision: at };
    const download = button('Скачать', () => action(() => command('file', { path, ref: at, download: true })));
    const lastChange = el('div', { class: 'fh-git-last-change' }, muted('Загружаем последний коммит файла…'));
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
      replace(middle, tabs(), breadcrumbs(path, true), el('div', { class: 'fh-row fh-git-file-actions' }, download,
        data?.text != null && button('Копировать код', () => hub.copy(data.text)),
        data?.text != null && !pinnedRevision && canWrite() && active.canPush && !active.archived &&
          button('Редактировать в Live', () => liveFromRepository(hub, project, active.id, selectedBranch, path)),
        gitLink(active, '/blob/' + encodeURIComponent(at) + '/' + gitPath(path))), lastChange, content);
    } catch (error) {
      if (!matches()) return;
      replace(middle, tabs(), breadcrumbs(path, true), pane('Не удалось открыть файл', muted(notice(error)),
        button('Повторить', () => void showFile(path, revision)), download, gitLink(active, '/blob/' + encodeURIComponent(at) + '/' + gitPath(path))));
    }
    const commits = await loadHistory;
    if (!matches()) return;
    replace(lastChange, commits.length ? commitRow(commits[0]) : muted('Сведения о последнем коммите недоступны.'));
    const linked = await relatedTasks(linkTarget);
    if (!matches()) return;
    replace(right, pane('Файл', path, result && row(muted(size(result.size)), badge(abbreviated(result.sha)))),
      pane('История файла', simpleList(commits.slice(1), commitRow, commits.length ? 'Более ранних коммитов нет' : 'Коммиты не найдены')),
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
    replace(middle, tabs(), muted('Загружаем коммиты…'));
    await action(async () => {
      const items = await command('history', { ref: currentRef(), page });
      if (!authorized() || ticket !== fileEpoch) return;
      replace(middle, tabs(), pane('История ветки', simpleList(items, commitRow),
        row(page > 1 && button('Назад', () => void showHistory(page - 1)), items.length === 30 && button('Далее', () => void showHistory(page + 1)))));
      replace(right, pane('Ветка', selectedBranch, head && commitRow(head),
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
    replace(panel, el('div', { class: 'fh-columns' }, results.map((item, index) =>
      pane(index ? 'Новая версия' : 'Предыдущая версия',
        item.status === 'fulfilled' && item.value.preview?.text != null ? codeView(item.value.preview.text, paths[index]) :
          muted(item.status === 'rejected' ? notice(item.reason) : 'Текстовый предпросмотр недоступен')))));
  }

  async function showCommit(sha) {
    selectedScreen = 'commit';
    const ticket = ++fileEpoch;
    replace(middle, tabs(), muted('Загружаем изменения коммита…'));
    await action(async () => {
      const data = await command('commit', { sha });
      if (!authorized() || ticket !== fileEpoch) return;
      replace(middle, tabs(), pane(firstLine(data.message), el('p', { class: 'fh-text' }, data.message.split('\n').slice(1).join('\n')),
        diffView(data.files, data.parents[0] && ((file) => void showVersions(file, data.parents[0], data.sha))),
        data.limited && muted('Показаны первые 100 изменённых файлов.')));
      replace(right, pane('Коммит', data.sha, muted(data.author), muted(time(data.date)),
        data.stats && row(badge(`+${data.stats.additions}`, 'online'), badge(`−${data.stats.deletions}`, 'urgent')),
        gitLink(active, '/commit/' + data.sha), canWrite() && button('Связать коммит', () =>
          taskPicker(hub, project, active, { kind: 'commit', target: data.sha }))));
    });
  }

  async function showPulls(state = 'open', page = 1) {
    selectedScreen = 'pulls';
    const ticket = ++fileEpoch;
    replace(middle, tabs(), muted('Загружаем Pull Requests…'));
    await action(async () => {
      const result = await command('pulls', { state, page });
      if (!authorized() || ticket !== fileEpoch) return;
      replace(middle, tabs(), pane('Pull Requests',
        label('Состояние', select([['open','Открытые'],['closed','Закрытые и объединённые'],['all','Все']], state,
          { onchange: (event) => void showPulls(event.target.value) })),
        simpleList(result, (item) => row(button(`#${item.number} ${item.title}`, () => void showPull(item.number), false, { class: 'fh-entry-link' }),
          badge(statusLabels[item.state]), muted(item.author)), 'Pull Requests не найдены'),
        row(page > 1 && button('Назад', () => void showPulls(state, page - 1)), result.length === 30 && button('Далее', () => void showPulls(state, page + 1)))));
      replace(right);
    });
  }

  async function showPull(number, page = 1) {
    selectedScreen = 'pull';
    const ticket = ++fileEpoch;
    replace(middle, tabs(), muted('Загружаем Pull Request…'));
    await action(async () => {
      const result = await command('pull', { number, page });
      if (!authorized() || ticket !== fileEpoch) return;
      replace(middle, tabs(), pane(`#${number} ${result.title}`, markdown(result.body),
        diffView(result.files), row(page > 1 && button('Назад', () => void showPull(number, page - 1)),
          result.more && button('Следующие файлы', () => void showPull(number, page + 1)))));
      replace(right, pane('Pull Request', row(badge(statusLabels[result.state]), muted(result.author)),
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
      replace(middle, tabs(), pane('Различия веток', row(badge(`Впереди · ${result.ahead}`), badge(`Позади · ${result.behind}`)),
        diffView(result.files, (file) => void showVersions(file, result.base, result.head)),
        result.limited && muted('Показаны первые 100 изменённых файлов.')));
      replace(right, pane('Коммиты сравнения', simpleList(result.commits, commitRow)));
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
      if (!result.journalSaved) { message = 'Pull Request создан, не удалось сохранить автора FHub в журнал'; renderToolbar(); }
    }, 'Проверить и подтвердить', project);
  }

  function follow() {
    if (requested.has(hub)) pendingTarget = requested.get(hub);
    if (!pendingTarget || pendingTarget.project !== project || !repos.length) return false;
    const target = pendingTarget;
    pendingTarget = null;
    requested.delete(hub);
    const repo = repos.find((item) => item.id === target.repository);
    if (!repo) { replace(middle, pane('Репозиторий недоступен', muted('Проверьте доступ GitHub к связанной записи.'))); return true; }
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
      if (Date.now() - lastListCheck >= 30000) void syncBindings();
      if (active && Date.now() - lastCheck >= 120000) void refresh(false);
    }, 12000);
  }
  const screen = { project, account, root, follow, resume() {
    if (detachedAt) {
      detachedAt = null;
      schedule();
      if (Date.now() - lastListCheck >= 12000) void syncBindings();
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
    replace(box, muted('Проверяем доступ к GitHub…'));
    try {
      const items = await remote(hub, 'taskLinks', { project: task.project_id, task: task.id });
      if (!box.isConnected) return;
      replace(box, simpleList(items, (item) => row(badge(caption[item.kind]), item.repository.name,
        button(item.target || 'Открыть репозиторий', () => openGitHubTarget(hub, task.project_id, {
          repository: item.repository_id, kind: item.kind, target: item.target, revision: item.revision,
        }), false, { class: 'fh-entry-link' }),
        hub.canWrite(task.project_id) && button('Отвязать', () => hub.run(async () => {
          await remote(hub, 'unlinkTask', { project: task.project_id, task: task.id, repository: item.repository_id, link: item.id });
          await load();
        }))), 'Доступных связанных записей пока нет'),
      hub.canWrite(task.project_id) && button('Связать репозиторий или создать рабочую ветку', () => hub.run(choose)));
    } catch (error) { if (box.isConnected) replace(box, muted(hub.errorText(error)), button('Повторить', () => void load())); }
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
  if (!project) { replace(state, muted('Выберите проект для просмотра событий GitHub.')); return state; }
  async function load() {
    try {
      const items = await remote(hub, 'journal', { project });
      if (!state.isConnected) return;
      replace(state, simpleList(items, (item) => stack(
        row(badge(eventLabels[item.kind]), item.repository.name, muted(hub.project(project)?.title)),
        row(item.title, muted(item.actor_fhub ? (hub.data.members.find(member => member.id === item.actor_fhub)?.name || item.actor) : item.actor), muted(time(item.occurred_at))),
        row(['commit','pull_open','pull_merged','branch','updated'].includes(item.kind) &&
          button('Открыть', () => openGitHubTarget(hub, project, { repository: item.repository_id,
            kind: item.kind.startsWith('pull') ? 'pull' : item.kind === 'updated' ? 'commit' : item.kind, target: item.target })),
        item.kind === 'release' && gitLink(item.repository, '/releases'))), 'Доступных событий пока нет'));
    } catch (error) { if (state.isConnected) replace(state, muted(hub.errorText(error)), button('Повторить', () => void load())); }
  }
  queueMicrotask(() => { if (state.isConnected) void load(); });
  return state;
}
