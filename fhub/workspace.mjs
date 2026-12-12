import { callMicrophoneSetting } from './comms-call.mjs';
import { sheets } from './sheets.mjs';
import { aiManager, resetAIManager } from './ai-manager.mjs';
import { intelligenceEvent, intelligenceView, resetIntelligence } from './intelligence-view.mjs';
import { online, projectContext, roles } from './domain.mjs';
import { ai, journal, knowledge, overview, projects, tasks, team, showTask, showPublication, showDocument, showAI, showMember } from './views.mjs';
import { repositories, showVersions } from './repositories.mjs';
import { notificationDialog, searchDialog, redactContext } from './collaboration.mjs';
import { commsView, startComms, disposeComms, notifyComms } from './comms-view.mjs';
import { runtimeEvent } from './runtime-view.mjs';
import { liveView, resetLive } from './live-view.mjs';
import { resetGitHub } from './github-view.mjs';
import { restoreNavigation, saveNavigation, workspaceError as errorText } from './preferences.mjs';
import { badge, button, el, githubActions, githubRepositoryUrl, muted, pane, row, select, simpleList, stack } from './ui.mjs';

const root = document.querySelector('#fhubWorkspace');
const navButton = document.querySelector('#btnFHub');
const game = document.querySelector('#launcherGame');
const userChip = document.querySelector('#userChip');
const launcherTopbar = userChip.parentElement;
const gameButtons = [...document.querySelectorAll('#btnNovel, #btnCards')];
const empty = () => ({ entries: [], members: [], grants: [], activity: [], timeline: [], attachmentNames: [], notifications: [], unread: 0, trash: [], fileLimit: 25 * 1024 * 1024 });
const sections = [
  ['Работа', [
    ['overview', 'Обзор', '◈', overview], ['projects', 'Проекты', '◫', projects], ['tasks', 'Задачи', '▤', tasks],
  ]],
  ['Материалы', [
    ['repositories', 'Репозитории', '⌘', repositories], ['knowledge', 'База знаний', '▣', knowledge],
    ['sheets', 'Таблицы', '▦', sheets], ['journal', 'Журнал разработки', '≡', journal],
  ]],
  ['Совместная работа', [
    ['team', 'Команда', '◉', team], ['comms', 'Общение', '◉', commsView], ['live', 'FHub Live', '◈', liveView],
  ]],
  ['Инструменты', [
    ['ai', 'AI-центр', '✦', (hub) => intelligenceView(hub, ai)], ['ai-manager', 'AI Manager', '◈', aiManager],
    ['settings', 'Настройки', '⚙', settings],
  ]],
];
const tabs = sections.flatMap(([, items]) => items);

const tabButtons = new Map(tabs.map(([key, title, icon]) => [key, button([
  el('span', { class: 'fh-nav-icon', 'aria-hidden': 'true' }, icon), title,
], () => go(key), false, { class: 'fh-nav-item' })]));

const header = el('header', { class: 'fh-top' });
const version = el('span', null);
const launcherVersion = document.querySelector('#launcherVersion');
window.launcher?.getAppVersion?.()?.then((value) => {
  if (typeof value !== 'string' || !value.trim()) return;
  version.textContent = value;
  if (launcherVersion) launcherVersion.textContent = `Fraktum Launcher v${value}`;
}).catch(() => { /* Keep the application name if IPC is unavailable. */ });

const sidebar = el('nav', { class: 'fh-nav', 'aria-label': 'Разделы FHub' }, sections.map(([title, items]) =>
  el('div', { class: 'fh-nav-group', role: 'group', 'aria-label': title },
    el('span', { class: 'fh-nav-caption', 'aria-hidden': 'true' }, title), items.map(([key]) => tabButtons.get(key)))));
const content = el('div', { class: 'fh-content' });
const message = el('p', { class: 'fh-message', role: 'status', hidden: true });
const dialog = el('dialog', { class: 'fh-dialog', 'aria-labelledby': 'fhub-dialog-title' });
const dialogTitle = el('h2', { id: 'fhub-dialog-title' });
const dialogBody = el('div', { class: 'fh-dialog-body' });
dialog.append(el('header', null, dialogTitle, button('Закрыть', closeDialog)), dialogBody);
dialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeDialog();
});
dialog.addEventListener('close', () => {
  const serial = dialogSerial;
  const clearBody = () => {
    if (!dialog.open && serial === dialogSerial) dialogBody.replaceChildren();
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) clearBody();
  else setTimeout(clearBody, 160);
  if (renderPending) render(false);
});
root.append(header, message, el('div', { class: 'fh-shell' }, sidebar, content), dialog);

let data = empty();
let member = null;
let loading = false;
let loaded = false;
let loadFailure = '';
let restorePending = true;
let visible = false;
let section = 'overview';
let projectId = '';
let gameButton = gameButtons[0];
let syncing = false;
let refreshPending = false;
let syncState = 'offline';
let authVersion = 0;
let messageTimer;
let renderPending = false;
let dragging = false;
let dialogScope = null;
let dialogTrigger;
let dialogSerial = 0;
let refreshTimer;
let launcherAccount;
let mutations = 0;
let loginPending = false;
const transfers = new Map();
const filters = {
  tasks: { member: '', project: '', priority: '', status: '' },
  journal: { type: '' }, knowledge: { query: '', category: '' }, ai: { query: '', category: '' },
  repositories: { query: '', folder: null, expanded: new Set() },
};

function settings(hub) {
  return stack(el('h2', null, 'Настройки'), pane('Аккаунт FHub', row(hub.member.name, badge(roles[hub.member.role])),
    muted('FHub использует аккаунт Fraktum Launcher. Настройки профиля доступны в лаунчере.'),
    button('Копировать UUID аккаунта', () => hub.copy(hub.member.id))),
  pane('Звонки', callMicrophoneSetting(hub.member.id), muted('По умолчанию вход без микрофона. Настройка сохраняется на этом устройстве.')),
  pane('Синхронизация', row(badge(syncState === 'live' ? 'Realtime подключён' : 'Периодическое обновление', syncState === 'live' ? 'online' : ''),
    button('Обновить данные', () => hub.run(refresh)), button('Открыть команду', () => hub.go('team')))));
}

function toast(value, error = false) {
  message.hidden = false;
  message.textContent = value;
  message.classList.toggle('error', error);
  clearTimeout(messageTimer);
  if (!error) messageTimer = setTimeout(() => { message.hidden = true; }, 3500);
}

async function run(action) {
  try {
    await action();
  } catch (error) {
    if (dialog.open) {
      let alert = dialogBody.querySelector('.fh-action-error');
      if (!alert) {
        alert = el('p', { class: 'fh-form-error fh-action-error', role: 'alert' });
        dialogBody.prepend(alert);
      }
      alert.textContent = errorText(error);
      alert.scrollIntoView({ block: 'nearest' });
    } else toast(errorText(error), true);
  }
}

function openDialog(title, body, scope = projectId) {
  dialogSerial += 1;
  dialogScope = scope;
  dialogTitle.textContent = title;
  dialogBody.replaceChildren(body);
  dialogBody.scrollTop = 0;
  if (!dialog.open) {
    dialogTrigger = document.activeElement;
    dialog.showModal();
  }
  (dialogBody.querySelector('input:not([type=hidden]):not(:disabled), textarea:not(:disabled), select:not(:disabled)') ||
    dialog.querySelector('button')).focus({ preventScroll: true });
}

function closeDialog() {
  dialogSerial += 1;
  dialogScope = null;
  if (dialog.open) {
    dialog.close();
    if (document.activeElement === document.body) {
      const fallback = tabButtons.get(section);
      const target = dialogTrigger?.isConnected && dialogTrigger.getClientRects().length ? dialogTrigger : fallback;
      target?.focus({ preventScroll: true });
    }
  }
  dialogTrigger = null;
}

function form(title, node, submit, verb = 'Сохранить', scope = projectId) {
  const error = el('p', { class: 'fh-form-error', role: 'alert', hidden: true });
  const primary = el('button', { type: 'submit', class: 'fh-button primary' }, verb);
  node.append(error, row(primary, button('Отмена', closeDialog)));
  openDialog(title, node, scope);
  const serial = dialogSerial;
  node.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (primary.disabled) return;
    const returnFocus = document.activeElement === primary;
    primary.disabled = true;
    primary.setAttribute('aria-busy', 'true');
    primary.textContent = 'Выполняется…';
    error.hidden = true;
    try {
      await submit();
      if (serial === dialogSerial) closeDialog();
      await refresh();
    } catch (failure) {
      error.textContent = errorText(failure);
      error.hidden = false;
    } finally {
      primary.disabled = false;
      primary.removeAttribute('aria-busy');
      primary.textContent = verb;
      if (returnFocus && dialog.open && serial === dialogSerial &&
          (document.activeElement === document.body || document.activeElement === dialog)) {
        primary.focus({ preventScroll: true });
      }
    }
  });
}

function confirm(title, description, submit) {
  form(title, el('form', { class: 'fh-form' }, el('p', null, description)), submit, 'Подтвердить');
}

function project(id) {
  return data.entries.find((entry) => entry.kind === 'project' && entry.id === id);
}

function entries(kind, projectId = '') {
  return data.entries.filter((entry) => entry.kind === kind && (!projectId || entry.project_id === projectId));
}

function memberName(id) {
  return id ? data.members.find((item) => item.id === id)?.name || 'Участник' : 'Не назначен';
}

function manager() { return Boolean(member && ['owner', 'admin'].includes(member.role)); }
function hasGrant(id, project) {
  return data.grants.some((grant) => grant.member_id === id && grant.project_id === project);
}

function canWrite(projectId) {
  if (!member || member.role === 'observer') return false;
  if (projectId == null) return true;
  const item = project(projectId);
  return Boolean(item && item.attrs.status !== 'archived' && (manager() || hasGrant(member.id, projectId)));
}

function navigationStorage() {
  try { return window.localStorage; } catch { return null; }
}

function rememberNavigation() {
  if (member && !restorePending) saveNavigation(navigationStorage(), member.id, { section, projectId });
}

function setProject(id) {
  if (id === projectId) return;
  projectId = id;
  filters.tasks.project = '';
  filters.repositories.folder = null;
  filters.repositories.query = '';
  filters.repositories.expanded.clear();
}

function chooseProject(id) {
  setProject(id || '');
  rememberNavigation();
  render();
}

function go(key, id = projectId) {
  const sectionChanged = key !== section;
  section = key;
  content.scrollTop = 0;
  chooseProject(id);
  if (sectionChanged && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    content.firstElementChild?.animate([{ opacity: .63, transform: 'translateY(4px)' },
      { opacity: 1, transform: 'translateY(0)' }], { duration: 155, easing: 'ease-out' });
  }
}

function canReadScope(scope) {
  if (!scope) return true;
  return Boolean(project(scope) && (manager() || hasGrant(member.id, scope)));
}

async function refresh() {
  if (!visible || !member) return;
  if (syncing) {
    refreshPending = true;
    return;
  }
  syncing = true;
  if (!loaded) {
    loading = true;
    loadFailure = '';
    render(false);
  }
  const current = authVersion;
  try {
    do {
      refreshPending = false;
      const writeVersion = mutations;
      try {
        const response = await hub.command('snapshot');
        if (current !== authVersion || !member || !visible) return;
        if (writeVersion !== mutations) {
          refreshPending = true;
          continue;
        }
        const own = response.members.find((person) => person.id === member.id && person.active);
        if (!own) {
          reset();
          return;
        }
        const oldProjects = new Set(data.entries.filter((entry) => entry.kind === 'project').map((entry) => entry.id));
        for (const entry of response.entries) if (entry.kind === 'project') oldProjects.delete(entry.id);
        const scopeChanged = oldProjects.size > 0 || own.role !== member.role;
        if (scopeChanged) { resetGitHub(hub); resetLive(hub); resetIntelligence(hub); }
        data = response;
        member = own;
        if (restorePending) {
          const saved = restoreNavigation(navigationStorage(), member.id, tabs.map(([key]) => key), hub.projects().map((entry) => entry.id));
          section = saved.section;
          setProject(saved.projectId);
          restorePending = false;
          rememberNavigation();
        } else if (projectId && !project(projectId)) {
          setProject('');
          rememberNavigation();
        }
        if (dialog.open && (!canReadScope(dialogScope) || (scopeChanged && !dialogScope))) closeDialog();
        else if (dialog.open) {
          for (const node of dialogBody.querySelectorAll('[data-fhub-refresh]')) node.dispatchEvent(new Event('fhub:refresh'));
        }
        loaded = true;
        loading = false;
        loadFailure = '';
        render(false);
      } catch (error) {
        if (current !== authVersion || !visible) return;
        loading = false;
        if (/fetch|network|timeout|jwt|sess(?:ion|ии)|сеанс/i.test(String(error?.message))) syncState = 'offline';
        loadFailure = errorText(error);
        render(false);
      }
    } while (refreshPending);
  } finally {
    syncing = false;
    if (refreshPending && visible && member) scheduleRefresh();
  }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(), 250);
}

function render(force = true) {
  if (!visible || !member) return;
  const focused = document.activeElement;
  const focusRegion = content.contains(focused) ? content : header.contains(focused) ? header : null;
  if (!force && (dialog.open || dragging || (focusRegion && focused.matches('input, textarea, select, [contenteditable=true]')))) {
    renderPending = true;
    return;
  }
  renderPending = false;
  const projectPickerFocused = focused?.matches('.fh-top-project select');
  const selection = project(projectId);
  const count = data.members.filter((person) => online(person) && (!projectId ||
    ['owner', 'admin'].includes(person.role) || hasGrant(person.id, projectId))).length;
  const projectPicker = select([['', 'Все проекты'], ...hub.projects().map((entry) => [entry.id, entry.title])], projectId,
    { 'aria-label': 'Текущий проект', disabled: !loaded, onchange: (event) => chooseProject(event.target.value) });
  const repos = selection ? hub.entries('github', selection.id).filter((entry) => githubRepositoryUrl(entry.attrs.url)) : [];
  const github = repos.length === 1 ? githubActions(repos[0], hub.copy, 'GitHub ↗') :
    repos.length > 1 && button('GitHub', () => hub.dialog('Репозитории проекта', simpleList(repos, (entry) =>
      row(githubActions(entry, hub.copy))), selection.id));
  header.replaceChildren(el('div', { class: 'fh-product' }, el('strong', null, 'FHub'), version),
    el('div', { class: 'fh-row fh-top-project' }, projectPicker, selection?.attrs.version && badge(selection.attrs.version), github),
    el('div', { class: 'fh-row fh-top-actions' }, loaded && button('Поиск', () => searchDialog(hub), false, { title: 'Ctrl+K' }),
      loaded && button(data.unread ? `Уведомления · ${data.unread}` : 'Уведомления', () => notificationDialog(hub)),
      badge(loaded ? `${count} онлайн` : 'Онлайн-статус…', count ? 'online' : ''),
      el('span', { class: `fh-signal ${syncState}`, title: syncState === 'live' ? 'Realtime подключён' : 'Периодическое обновление' }),
      userChip));
  if (projectPickerFocused) projectPicker.focus({ preventScroll: true });
  for (const [key, control] of tabButtons) {
    control.disabled = !loaded;
    control.classList.toggle('selected', key === section);
    if (key === section) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  const active = tabs.find(([key]) => key === section);
  content.setAttribute('aria-busy', String(loading));
  const retry = () => button('Повторить', () => void refresh(), !loaded);
  content.replaceChildren(loading ? pane('Загружаем FHub', el('p', { class: 'fh-muted fh-loading-label', role: 'status', 'aria-busy': 'true' },
    'Получаем проекты и проверяем доступ…')) :
    loaded ? stack(loadFailure && el('div', { class: 'fh-row fh-refresh-status', role: 'status' },
      muted(`Показаны данные последней синхронизации. ${loadFailure}`), retry()), active[3](hub)) :
      pane('Рабочая область недоступна', muted(loadFailure || 'Не удалось загрузить проекты.'), row(retry())));
  if (focusRegion && !projectPickerFocused && document.activeElement === document.body) {
    // Restore only an unambiguous control after a background refresh. If a
    // record disappeared or labels repeat, the current section is a safe entry point.
    const options = focused.id
      ? [document.getElementById(focused.id)].filter(Boolean)
      : [...focusRegion.querySelectorAll('button, a')].filter(control => control.tagName === focused.tagName &&
        control.textContent === focused.textContent && control.getAttribute('href') === focused.getAttribute('href'));
    (options.length === 1 && !options[0].disabled ? options[0] : tabButtons.get(section))?.focus({ preventScroll: true });
  }
}

async function upload(files, project, folder, note, onUploaded, onProgress) {
  const selected = [...files];
  if (!selected.length) return true;
  if (!canWrite(project)) throw new Error('Выберите доступный проект');
  if (selected.some((file) => file.size > data.fileLimit)) throw new Error(`Лимит файла: ${(data.fileLimit / 1048576).toLocaleString('ru-RU')} МиБ`);
  for (const file of selected) {
    const transfer = crypto.randomUUID();
    try {
      if (onProgress) transfers.set(transfer, (event) => onProgress(event, file));
      const version = await hub.command('upload', { project, folder, note, transfer, name: file.name,
        bytes: new Uint8Array(await file.arrayBuffer()) });
      onUploaded?.(version, file);
    } finally { transfers.delete(transfer); }
  }
  await refresh();
  return true;
}

const hub = {
  get data() { return data; },
  get member() { return member; },
  get projectId() { return projectId; },
  filters, entries, project, projects: () => [...entries('project')].sort((a, b) => a.title.localeCompare(b.title)),
  memberName, manager, hasGrant, canWrite,
  assignees: (projectId) => data.members.filter((person) => person.active && (['owner', 'admin'].includes(person.role) ||
    person.role === 'developer' && hasGrant(person.id, projectId))),
  attachmentName: (id) => data.attachmentNames.find((version) => version.id === id)?.fhub_entries?.title || 'Вложение',
  render, go, chooseProject, refresh, run, errorText, upload, toast,
  async download(version, onProgress) {
    const transfer = crypto.randomUUID();
    try {
      if (onProgress) transfers.set(transfer, onProgress);
      return await hub.command('download', { version, transfer });
    } finally { transfers.delete(transfer); }
  },
  async open(id, kind) {
    if (kind === 'member') {
      const person = data.members.find((item) => item.id === id);
      if (person) { go('team'); showMember(hub, person); return; }
    }
    const route = {
      project: ['projects'], task: ['tasks', showTask], journal: ['journal', showPublication],
      document: ['knowledge', showDocument], prompt: ['ai', showAI], file: ['repositories', showVersions],
    }[kind];
    if (!route) return;
    const record = await hub.command('entry', id);
    if (!record) throw new Error('Запись удалена или доступ к ней изменился');
    closeDialog();
    if (kind === 'file') filters.repositories.source = 'storage';
    go(route[0], record.project_id || record.id);
    route[1]?.(hub, record);
  },
  dialog: openDialog, get dialogOpen() { return dialog.open; }, closeDialog, form, confirm,
  async command(operation, value) {
    const result = await window.fhub.command(operation, value);
    const failure=['github','comms','intelligence'].includes(operation) ? result?.[operation+'Failure'] : null;
    if (failure) {
      const { message, status } = failure;
      throw Object.assign(new Error(message), { status });
    }
    return result;
  },
  async save(entry) {
    const accountVersion = authVersion;
    const saved = await hub.command('save', entry);
    if (accountVersion !== authVersion) return saved;
    mutations += 1;
    data.entries = data.entries.filter((item) => item.id !== saved.id);
    if (!saved.removed) data.entries.push(saved);
    render(false);
    scheduleRefresh();
    return saved;
  },
  copy: (value) => run(async () => {
    try { await navigator.clipboard.writeText(value); }
    catch { throw new Error('Не удалось скопировать в буфер обмена. Повторите действие в активном окне лаунчера.'); }
    if (!dialog.open) { toast('Скопировано'); return; }
    let status = dialogBody.querySelector('.fh-copy-status');
    if (!status) {
      status = el('p', { class: 'fh-muted fh-copy-status', role: 'status' });
      dialogBody.prepend(status);
    }
    status.textContent = 'Скопировано';
  }),
  copyContext: (project) => project && hub.copy(redactContext(projectContext(project, data.entries))),
};

function show() {
  if (!member || visible) return;
  visible = true;
  gameButton = gameButtons.find((button) => button.classList.contains('active')) || gameButtons[0];
  gameButton.classList.remove('active');
  gameButton.removeAttribute('aria-current');
  game.hidden = true;
  root.hidden = false;
  navButton.classList.add('active');
  navButton.setAttribute('aria-current', 'page');
  loading = !loaded;
  render();
  void refresh();
}

function hide() {
  if (!visible) return;
  closeDialog();
  visible = false;
  root.hidden = true;
  launcherTopbar.append(userChip);
  game.hidden = false;
  navButton.classList.remove('active');
  navButton.removeAttribute('aria-current');
  gameButton.classList.add('active');
  gameButton.setAttribute('aria-current', 'page');
}

function reset() {
  resetGitHub(hub);
  resetLive(hub);
  disposeComms(hub);
  resetIntelligence(hub);
  resetAIManager(hub);
  authVersion += 1;
  member = null;
  data = empty();
  loaded = false;
  loadFailure = '';
  restorePending = true;
  syncState = 'offline';
  transfers.clear();
  syncing = false;
  refreshPending = false;
  header.replaceChildren();
  content.replaceChildren();
  message.hidden = true;
  message.textContent = '';
  projectId = '';
  section = 'overview';
  filters.tasks = { member: '', project: '', priority: '', status: '', query: '', overdue: false, archived: false };
  filters.journal.type = '';
  filters.knowledge = { query: '', category: '' };
  filters.ai = { query: '', category: '' };
  filters.repositories = { query: '', folder: null, expanded: new Set() };
  hide();
  navButton.hidden = true;
}

async function authenticate() {
  if (loginPending || !launcherAccount) return;
  loginPending = true;
  const check = authVersion;
  try {
    const authorized = await window.fhub.connect();
    if (check !== authVersion) return;
    if (!authorized) {
      reset();
      return;
    }
    if (member && member.id !== authorized.id) reset();
    member = authorized;
    startComms(hub);
    navButton.hidden = false;
    if (visible) scheduleRefresh();
  } catch (error) {
    if (check !== authVersion) return;
    syncState = 'offline';
    if (visible) { render(false); toast(errorText(error), true); }
  } finally { loginPending = false; }
}

if (window.fhub) {
  navButton.addEventListener('click', show);
  for (const button of gameButtons) button.addEventListener('click', hide, { capture: true });
  content.addEventListener('dragstart', () => { dragging = true; });
  content.addEventListener('dragend', () => { dragging = false; if (renderPending) render(false); });
  root.addEventListener('focusout', () => { if (renderPending) setTimeout(() => render(false), 0); });
  window.addEventListener('pagehide',()=>disposeComms(hub));
  window.fhub.subscribe((event) => {
    if (event?.type==='intelligence') {intelligenceEvent(hub,event);return;}
    if (event?.type==='runtime') {runtimeEvent(hub,event);return;}
    if (event?.type?.startsWith('comms')) {notifyComms(hub,event);return;}
    if (event?.transfer) { transfers.get(event.transfer)?.(event); return; }
    if (event === 'denied') reset();
    else {
      if (event !== 'data') syncState = event;
      if (visible) scheduleRefresh();
    }
  });
  window.sb?.onAuthStateChange(({ event, user }) => {
    if (event === 'SIGNED_OUT' || (!user && event !== 'ERROR')) {
      launcherAccount = null;
      reset();
      void window.fhub.disconnect();
    } else if (user && ['INITIAL_SESSION', 'SIGNED_IN', 'TOKEN_REFRESHED', 'USER_UPDATED'].includes(event)) {
      if (launcherAccount && launcherAccount !== user.id) { reset(); void window.fhub.disconnect(); }
      launcherAccount = user.id;
      // Supabase's auth callback runs inside its session lock.
      setTimeout(authenticate, 0);
    }
  });
  window.addEventListener('online', () => { void authenticate(); scheduleRefresh(); });
  document.addEventListener('keydown', (event) => {
    if (visible && loaded && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      searchDialog(hub);
    }
  });
  setInterval(() => {
    if (visible) void refresh();
    else if (member) {
      const currentVersion = authVersion;
      void window.fhub.command('access').then((current) => {
        if (currentVersion === authVersion && !current) reset();
      }).catch(() => { if (currentVersion === authVersion) syncState = 'offline'; });
    }
    if (launcherAccount && (!member || syncState === 'offline')) void authenticate();
  }, 30000);
}
