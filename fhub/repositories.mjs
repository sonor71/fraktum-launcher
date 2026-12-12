import { githubWorkspace } from './github-view.mjs';
import { date } from './domain.mjs';
import { editEntry } from './editors.mjs';
import { area, badge, button, el, field, label, githubActions, muted, pane, row, simpleList, stack } from './ui.mjs';

function size(value) {
  return new Intl.NumberFormat('ru-RU', { style: 'unit', unit: value >= 1024 ? 'kilobyte' : 'byte', maximumFractionDigits: 1 })
    .format(value >= 1024 ? value / 1024 : value);
}

export function showVersions(hub, entry) {
  const panel = stack(muted('Загружаем версии…'));
  const writable = hub.canWrite(entry.project_id);
  hub.dialog(entry.title, stack(row(
    writable && button('Переименовать', () => editEntry(hub, 'file', entry)),
    writable && button('Удалить', () => hub.confirm('Удалить файл', `Перенести «${entry.title}» в корзину? Завершённые версии сохранятся.`, () => hub.save({ ...entry, removed: true }))),
  ), panel), entry.project_id);

  void hub.command('versions', entry.id).then((versions) => {
    const current = entry.attrs.current_version;
    const viewer = el('div', { class: 'fh-preview' });
    let selected;
    async function show(version) {
      selected = version.id;
      viewer.replaceChildren(muted('Загружаем предпросмотр…'));
      try {
        const preview = await hub.command('preview', version.id);
        if (!viewer.isConnected || selected !== version.id) return;
        viewer.replaceChildren();
        if (preview?.mime) {
          const url = URL.createObjectURL(new Blob([preview.bytes], { type: preview.mime }));
          const image = el('img', { alt: entry.title });
          image.addEventListener('load', () => URL.revokeObjectURL(url), { once: true });
          image.addEventListener('error', () => {
            URL.revokeObjectURL(url);
            image.replaceWith(muted('Не удалось прочитать изображение'));
          }, { once: true });
          image.src = url;
          viewer.append(image);
        } else {
          viewer.append(preview?.text != null ? el('pre', null, preview.text) :
            muted('Для этого файла доступно скачивание'));
        }
      } catch (error) {
        if (viewer.isConnected && selected === version.id) viewer.replaceChildren(muted(hub.errorText(error)));
      }
    }
    const downloadStatus = el('p', { class: 'fh-muted', role: 'status' });
    panel.replaceChildren(viewer, downloadStatus, pane('История версий', simpleList(versions, (version) => stack(
      row(version.version_no && badge(`Версия ${version.version_no}`), date(version.ready_at), hub.memberName(version.author), size(version.size_bytes),
        version.id === current && badge('Актуальная', 'online'), version.source_id && badge('Восстановленная')),
      version.note && el('p', { class: 'fh-text' }, version.note),
      row(button('Предпросмотр', () => void show(version)),
        button('Скачать', () => hub.run(async () => {
          const saved = await hub.download(version.id, (event) => {
            downloadStatus.textContent = `Скачано ${size(event.sent)} из ${size(event.total)}`;
          });
          downloadStatus.textContent = saved ? 'Файл сохранён' : '';
        })),
        writable && version.id !== current && button('Восстановить', () =>
          hub.confirm('Восстановить версию', `Сделать версию от ${date(version.ready_at)} актуальной?`, async () => {
            await hub.command('restore', version.id);
            await hub.refresh();
          }))),
    ), 'Версии появятся после завершения загрузки')));
    const first = versions.find((version) => version.id === current);
    if (first) void show(first);
    else viewer.append(muted('Файл ещё загружается'));
  }, (error) => { panel.replaceChildren(muted(hub.errorText(error))); });
}

function uploadForm(hub, project, folder) {
  const files = field('', { type: 'file', required: true, multiple: true });
  const note = area('', { maxLength: 2000, rows: 3 });
  const status = el('p', { class: 'fh-muted', role: 'status' });
  const done = new Set();
  files.addEventListener('change', () => done.clear());
  const form = el('form', { class: 'fh-form' }, label(`Файлы до ${(hub.data.fileLimit / 1048576).toLocaleString('ru-RU')} МиБ каждый`, files), label('Комментарий к версиям', note), status);
  hub.form('Загрузить файлы', form, async () => {
    const selected = [...files.files].filter((file) => !done.has(file.name));
    await hub.upload(selected, project.id, folder, note.value, (_version, file) => {
      done.add(file.name);
      status.textContent = `Загружено ${done.size} из ${files.files.length}`;
    }, (event, file) => {
      status.textContent = event.phase === 'finalizing' ? `${file.name} · проверяем версию…` :
        `${file.name} · отправлено ${size(event.sent)} из ${size(event.total)}`;
    });
  }, 'Загрузить', project.id);
}

export function repositories(hub) {
  const filter = hub.filters.repositories;
  const source = filter.source || 'github';
  function change(target) {
    filter.source = target;
    hub.render();
  }
  return stack(el('header', { class: 'fh-heading' }, el('h2', null, 'Репозитории'),
    el('nav', { class: 'fh-source-tabs', 'aria-label': 'Источник файлов' }, button('Код GitHub', () => change('github'), source === 'github', { 'aria-pressed': String(source === 'github') }),
    button('Хранилище FHub', () => change('storage'), source === 'storage', { 'aria-pressed': String(source === 'storage') }))),
  source === 'github' ? githubWorkspace(hub) : storageRepositories(hub));
}

function storageRepositories(hub) {
  const project = hub.project(hub.projectId);
  if (!project) {
    return stack(el('h2', null, 'Репозитории'), pane('Репозитории проектов',
      simpleList(hub.projects(), (item) => button(item.title, () => hub.chooseProject(item.id)), 'Нет доступных проектов')));
  }
  const writable = hub.canWrite(project.id);
  const items = hub.data.entries.filter((entry) => entry.project_id === project.id && (entry.kind === 'folder' || (entry.kind === 'file' && entry.attrs.current_version)));
  const links = hub.entries('github', project.id);
  const filter = hub.filters.repositories;
  const folders = new Map(items.filter((entry) => entry.kind === 'folder').map((entry) => [entry.id, entry]));
  const childrenByFolder = new Map();
  for (const item of items) {
    const children = childrenByFolder.get(item.parent_id) || [];
    children.push(item);
    childrenByFolder.set(item.parent_id, children);
  }
  const folder = folders.get(filter.folder)?.id || null;
  const tree = el('div', { class: 'fh-file-tree', 'aria-label': 'Дерево папок и файлов' });
  const search = field(filter.query || '', { type: 'search', placeholder: 'Имя или путь файла', 'aria-label': 'Поиск по файлам' });

  function path(item) {
    const parts = [item.title];
    let parent = folders.get(item.parent_id);
    while (parent) {
      parts.unshift(parent.title);
      parent = folders.get(parent.parent_id);
    }
    return parts.join(' / ');
  }

  function build(parent) {
    const children = (childrenByFolder.get(parent) || []).sort((a, b) =>
      a.kind === b.kind ? a.title.localeCompare(b.title) : a.kind === 'folder' ? -1 : 1);
    return simpleList(children, (entry) => {
      if (entry.kind === 'file') {
        const version = hub.data.attachmentNames.find((item) => item.id === entry.attrs.current_version);
        return row(button(`▤ ${entry.title}`, () => showVersions(hub, entry), false, { class: 'fh-entry-link' }),
          version && badge(`v${version.version_no}`), version && muted(`${size(version.size_bytes)} · ${date(version.ready_at)}`));
      }
      const expanded = filter.expanded.has(entry.id);
      if (!expanded) return button(`▸ ${entry.title}`, () => {
        filter.expanded.add(entry.id);
        filter.folder = entry.id;
        hub.render();
      }, false, { class: 'fh-entry-link', 'aria-expanded': 'false' });
      return stack(row(button(`▾ ${entry.title}`, () => {
        filter.expanded.delete(entry.id);
        for (let selected = folders.get(filter.folder); selected; selected = folders.get(selected.parent_id)) {
          if (selected.id === entry.id) {
            filter.folder = entry.parent_id;
            break;
          }
        }
        hub.render();
      }, false, { class: 'fh-entry-link', 'aria-expanded': 'true' }),
      button('Выбрать', () => { filter.folder = entry.id; hub.render(); }, false, { 'aria-label': `Выбрать папку ${entry.title}` })),
      build(entry.id));
    }, 'Папка пуста');
  }

  function renderTree() {
    const query = search.value.trim().toLocaleLowerCase();
    if (!query) tree.replaceChildren(build(null));
    else tree.replaceChildren(simpleList(items.filter((entry) => path(entry).toLocaleLowerCase().includes(query)), (entry) =>
      button(path(entry), () => {
        if (entry.kind === 'file') showVersions(hub, entry);
        else {
          search.value = '';
          filter.query = '';
          filter.folder = entry.id;
          for (let parent = entry; parent; parent = folders.get(parent.parent_id)) filter.expanded.add(parent.id);
          hub.render();
        }
      }, false, { class: 'fh-entry-link' }), 'Совпадений нет'));
  }

  search.addEventListener('input', () => { filter.query = search.value; renderTree(); });
  renderTree();
  const currentFolder = folders.get(folder);
  return stack(el('header', { class: 'fh-heading' }, el('h2', null, 'Репозитории')),
    pane('Файлы проекта',
      row(button('Корень', () => { filter.folder = null; hub.render(); }),
        currentFolder && path(currentFolder)),
      writable && row(
        button('Корзина', () => {
          const trash = (hub.data.trash || []).filter((entry) => entry.project_id === project.id &&
            (hub.manager() || entry.author === hub.member.id));
          hub.dialog('Корзина проекта', simpleList(trash, (entry) => row(
            badge(entry.kind === 'folder' ? 'Папка' : 'Файл'), entry.title,
            button('Восстановить', () => hub.confirm('Вернуть из корзины', `Восстановить «${entry.title}» в исходной папке?`, async () => {
              await hub.command('restoreDeleted', { id: entry.id, revision: entry.revision });
              await hub.refresh();
            })),
          ), 'Удалённых материалов нет'), project.id);
        }),
        button('Загрузить файлы', () => uploadForm(hub, project, folder), true),
        button('Новая папка', () => editEntry(hub, 'folder', null, { project: project.id, parent: folder })),
        currentFolder && button('Удалить папку', () => hub.confirm('Удалить папку',
          `Удалить пустую папку «${currentFolder.title}»?`, () => hub.save({ ...currentFolder, removed: true }))),
      ), search, tree),
    pane('Подключённые GitHub-репозитории', writable && row(
      button('Привязать репозиторий', () => editEntry(hub, 'github', null, { project: project.id })),
    ), simpleList(links, (entry) => row(githubActions(entry, hub.copy),
      writable && button('Редактировать', () => editEntry(hub, 'github', entry)),
      writable && button('Отвязать', () => hub.confirm('Отвязать репозиторий', `Отвязать «${entry.title}»?`,
        () => hub.save({ ...entry, removed: true })))), 'Репозитории ещё не подключены')),
  );
}
