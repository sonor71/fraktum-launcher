import { forTask as intelligenceForTask } from './intelligence-view.mjs';
import {
  aiCategories, blockers, date, documentCategories, events, online, priorities, progress, projectStatuses,
  publicationTypes, roles, stages, visibleTasks,
} from './domain.mjs';
import { editEntry, editMember, showHistory } from './editors.mjs';
import { taskDescription } from './task-category.mjs';
import { openTaskImport } from './task-import-view.mjs';
import { tcgBuilds } from './distribution-view.mjs';
import { area, badge, button, el, field, label, link, markdown, meter, muted, pane, row, select, simpleList, stack } from './ui.mjs';

import { shareTask } from './comms-view.mjs';
import { liveTaskActions } from './live-view.mjs';
import { githubJournal, githubTaskPane, manageGitHubProject } from './github-view.mjs';
import { codexDialog, saveCodexResult, mentionPicker } from './collaboration.mjs';

const newest = (items) => [...items].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
const choices = (values) => values.map((value) => [value, value]);
const withAll = (label, items) => [['', label], ...items];
const blank = (text) => el('div', { class: 'fh-empty' }, text);
const text = (value) => value ? el('p', { class: 'fh-text' }, value) : null;

function heading(title, ...actions) {
  return el('header', { class: 'fh-heading' }, el('h2', null, title), row(actions));
}

function entryButton(entry, action) {
  return button(entry.title, action, false, { class: 'fh-entry-link' });
}

function activityLine(hub, event) {
  return stack(el('strong', null, event.detail.title), row(
    badge(events[event.event] || event.event), hub.memberName(event.actor),
    el('time', { dateTime: event.created_at }, date(event.created_at)),
  ));
}

function remove(hub, entry) {
  hub.confirm('Удалить запись', `Удалить «${entry.title}»?`, () => hub.save({ ...entry, removed: true }));
}

function attachments(hub, entry) {
  if (!entry.attrs.attachments?.length) return null;
  return pane('Вложения', simpleList(entry.attrs.attachments, (version) => row(
    hub.attachmentName(version),
    button('Скачать', () => hub.run(() => hub.command('download', version))),
  )));
}

function discussion(hub, entry) {
  const comments = () => hub.entries('comment', entry.project_id).filter((comment) => comment.parent_id === entry.id);
  const items = el('div', { class: 'fh-thread', 'data-fhub-refresh': '' });
  function render(entries) {
    items.replaceChildren(simpleList([...entries].sort((a, b) => a.created_at.localeCompare(b.created_at)), (comment) =>
      stack(row(el('strong', null, hub.memberName(comment.author)), muted(date(comment.created_at))),
        text(comment.body))));
  }
  render(comments());
  items.addEventListener('fhub:refresh', () => render(comments()));
  const input = area('', { required: true, rows: 2, maxLength: 10000, placeholder: 'Написать комментарий' });
  const mentions = mentionPicker(hub, () => entry.project_id, input);
  const submit = el('button', { type: 'submit', class: 'fh-button primary' }, 'Отправить');
  const form = el('form', { class: 'fh-form' }, label('Комментарий', input), mentions.node, submit);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const comment = input.value.trim();
    if (!comment || submit.disabled) return;
    submit.disabled = true;
    hub.run(async () => {
      const created = await hub.save({
        kind: 'comment', project_id: entry.project_id, parent_id: entry.id, title: 'Комментарий', body: comment, attrs: { mentions: Array.from(mentions.values) },
      });
      input.value = '';
      mentions.values.clear();
      mentions.refresh();
      const current = comments();
      render(current.some((item) => item.id === created.id) ? current : [...current, created]);
    }).finally(() => { submit.disabled = false; });
  });
  return pane('Обсуждение', items, hub.canWrite(entry.project_id) ? form : null);
}

export function showTask(hub, entry) {
  const attrs = entry.attrs;
  const { category, description } = taskDescription(entry.body);
  const writable = hub.canWrite(entry.project_id);
  const subtasks = attrs.subtasks || [];
  const related = hub.entries('task', entry.project_id);
  const dependencies = related.filter((item) => (attrs.dependencies || []).includes(item.id));
  const blocking = blockers(entry, related);
  const docs = hub.entries('document', entry.project_id).filter((item) => (attrs.documents || []).includes(item.id));
  const linkedPrompts = hub.entries('prompt', entry.project_id).filter((item) => item.parent_id === entry.id);
  const move = select(Object.entries(stages), attrs.status, { disabled: !writable });
  const subtasksPane = pane('Подзадачи', meter(progress(subtasks, (item) => item.done)),
    simpleList(subtasks, (item, index) => {
      const check = field('', { type: 'checkbox', checked: item.done, disabled: !writable });
      check.addEventListener('change', () => hub.run(async () => {
        try {
          const changed = await hub.save({ ...entry, attrs: { ...attrs, subtasks: subtasks.map((old, i) => i === index ? { ...old, done: check.checked } : old) } });
          showTask(hub, changed);
        } catch (error) {
          check.checked = item.done;
          throw error;
        }
      }));
      return el('label', { class: 'fh-check' }, check, item.text);
    }, 'Подзадачи не добавлены'));
  move.addEventListener('change', () => hub.run(async () => {
    try {
      const changed = await hub.save({ ...entry, attrs: { ...attrs, status: move.value } });
      showTask(hub, changed);
    } catch (error) {
      move.value = attrs.status;
      throw error;
    }
  }));
  hub.dialog(entry.title, stack(
    row(badge(priorities[attrs.priority], attrs.priority), category && badge(category), hub.project(entry.project_id)?.title,
      `Автор · ${hub.memberName(entry.author)}`, `Исполнитель · ${hub.memberName(attrs.assignee)}`,
      attrs.due && `Срок · ${attrs.due}`),
    label('Статус', move), text(description), subtasksPane,
    blocking.length && pane('Заблокировано', simpleList(blocking, (reason) => reason)),
    dependencies.length && pane('Зависимости', simpleList(dependencies, (task) =>
      row(entryButton(task, () => showTask(hub, task)), badge(stages[task.attrs.status])))),
    docs.length && pane('Документы', simpleList(docs, (doc) => entryButton(doc, () => showDocument(hub, doc)))),

    attrs.criteria && pane('Критерии выполнения', text(attrs.criteria)),
    (attrs.model || attrs.prompt || linkedPrompts.length) && pane('Работа с ИИ',
      attrs.model && badge(attrs.model), attrs.prompt && el('pre', null, attrs.prompt),
      attrs.prompt && button('Копировать промт', () => hub.copy(attrs.prompt)),
      simpleList(linkedPrompts, (item) => entryButton(item, () => showAI(hub, item)), 'Нет связанных материалов')),
    attachments(hub, entry), discussion(hub, entry), githubTaskPane(hub, entry), liveTaskActions(hub, entry), button('Отправить в чат',()=>hub.run(()=>shareTask(hub,entry))),
    row(button('История', () => showHistory(hub, entry)),
      button('Контекст для Codex', () => codexDialog(hub, entry)),
      button('Подготовить с ИИ',()=>intelligenceForTask(hub,entry)),
      writable && button('Результат Codex', () => saveCodexResult(hub, entry)),
      writable && button('Дублировать', () => editEntry(hub, 'task', null, {
        project: entry.project_id, title: `Копия · ${entry.title}`.slice(0, 180), body: entry.body,
        attrs: { ...attrs, status: 'planned', archived: false, due: '', assignee: '', mentions: [],
          subtasks: subtasks.map((item) => ({ ...item, done: false })) },
      })),
      writable && attrs.status === 'done' && button(attrs.archived ? 'Вернуть из архива' : 'В архив', () => hub.run(async () => {
        const updated = await hub.save({ ...entry, attrs: { ...attrs, archived: !attrs.archived } });
        showTask(hub, updated);
      })),
      writable && button('Редактировать', () => editEntry(hub, 'task', entry)),
      writable && button('Сохранить материал ИИ', () => editEntry(hub, 'prompt', null, { project: entry.project_id, parent: entry.id })),
      writable && button('Удалить', () => remove(hub, entry))),
  ), entry.project_id);
}

export function showPublication(hub, entry) {
  const writable = hub.canWrite(entry.project_id);
  hub.dialog(entry.title, stack(row(badge(publicationTypes[entry.attrs.type]), hub.project(entry.project_id)?.title,
    entry.attrs.version && badge(entry.attrs.version), hub.memberName(entry.author), date(entry.created_at)),
  text(entry.body), entry.attrs.task_id && button('Перейти к задаче', () => hub.run(() => hub.open(entry.attrs.task_id, 'task'))),
  attachments(hub, entry), discussion(hub, entry),
  writable && row(button('Редактировать', () => editEntry(hub, 'journal', entry)), button('Удалить', () => remove(hub, entry)))), entry.project_id);
}

export function overview(hub) {
  const projects = hub.projects().filter((project) => project.attrs.status !== 'archived');
  const current = hub.projectId;
  const tasks = hub.entries('task', current);
  const active = tasks.filter((task) => task.attrs.status !== 'done');
  const finished = newest(tasks.filter((task) => task.attrs.status === 'done'));
  const priority = active.filter((task) => ['high', 'urgent'].includes(task.attrs.priority))
    .sort((a, b) => Number(b.attrs.priority === 'urgent') - Number(a.attrs.priority === 'urgent') ||
      (a.attrs.due || '9999').localeCompare(b.attrs.due || '9999'));
  const onlineMembers = hub.data.members.filter((member) => online(member) && (!current ||
    ['owner', 'admin'].includes(member.role) || hub.hasGrant(member.id, current)));
  const journal = newest(hub.entries('journal', current));
  const recent = hub.data.activity.filter((event) => !current || event.project_id === current);
  const taskList = (items) => simpleList(items.slice(0, 5), (task) => row(entryButton(task, () => showTask(hub, task)),
    badge(priorities[task.attrs.priority], task.attrs.priority)));
  const journalList = (type) => simpleList(journal.filter((entry) => type.includes(entry.attrs.type)).slice(0, 4), (entry) =>
    row(entryButton(entry, () => showPublication(hub, entry)), badge(entry.attrs.version)));
  return stack(heading('Обзор'),
    el('div', { class: 'fh-metrics' }, [
      ['Активные проекты', projects.filter((project) => project.attrs.status === 'active').length], ['Участники онлайн', onlineMembers.length],
      ['Открытые задачи', active.length], ['Выполнено', finished.length],
    ].map(([label, count]) => el('div', { class: 'fh-metric' }, el('span', null, label), el('strong', null, count)))),
    el('div', { class: 'fh-columns' },
      pane('Прогресс проектов', simpleList((current ? projects.filter((project) => project.id === current) : projects), (project) => {
        const items = hub.entries('task', project.id);
        const percent = progress(items, (task) => task.attrs.status === 'done');
        return stack(row(entryButton(project, () => hub.go('projects', project.id)), badge(projectStatuses[project.attrs.status]),
          project.attrs.version && badge(project.attrs.version)), meter(percent));
      }, 'Нет активных проектов')),
      pane('Приоритетные задачи', taskList(priority)),
      pane('Активные задачи', taskList(active)),
      pane('Недавно выполнено', taskList(finished)),
      pane('Последние обновления', journalList(['update', 'fix', 'feature'])),
      pane('Предстоящие обновления', journalList(['upcoming'])),
      pane('Известные проблемы', journalList(['issue'])),
      pane('Команда онлайн', simpleList(onlineMembers, (member) => row(badge('Онлайн', 'online'), member.name), 'Никого нет онлайн')),
      pane('Последние действия', simpleList(recent.slice(0, 10), (event) => activityLine(hub, event))),
    ));
}

export function projects(hub) {
  const project = hub.project(hub.projectId);
  const all = hub.projects();
  const names = ['FRAKTUM TCG', 'FLiterature', 'Fraktum Launcher', 'FHub', 'Natter'];
  const availableNames = names.filter((name) => !all.some((item) => item.title.toLowerCase() === name.toLowerCase()));
  const starter = select(withAll('Создать проект из списка', choices(availableNames)), '', { 'aria-label': 'Проекты Fraktum Studio' });
  starter.addEventListener('change', () => {
    if (starter.value) editEntry(hub, 'project', null, { title: starter.value });
    starter.value = '';
  });
  const active = project && project.attrs.status !== 'archived';
  const actions = hub.manager() ? [availableNames.length > 0 && starter, button('Новый проект', () => editEntry(hub, 'project'), true)] : [];
  const cards = all.map((item) => {
    const tasks = hub.entries('task', item.id);
    return pane(item.title,
      row(badge(item.attrs.icon || '◇'), badge(projectStatuses[item.attrs.status]), item.attrs.version && badge(item.attrs.version)),
      text(item.body), meter(progress(tasks, (task) => task.attrs.status === 'done')),
      button('Открыть проект', () => hub.chooseProject(item.id)));
  });
  return stack(heading('Проекты', ...actions), project ? stack(
    pane(project.title, row(project.attrs.icon || '◇', badge(projectStatuses[project.attrs.status]),
      project.attrs.version && badge(project.attrs.version)), text(project.body),
    meter(progress(hub.entries('task', project.id), (task) => task.attrs.status === 'done')),
    row(project.attrs.build_url && link('Тестовая сборка', project.attrs.build_url),
      button('Репозитории', () => hub.go('repositories')), button('Задачи', () => hub.go('tasks')),
      button('Документация', () => hub.go('knowledge')), button('Журнал', () => hub.go('journal')),
      button('Скопировать контекст', () => hub.copyContext(project)),
      hub.manager() && button('Редактировать', () => editEntry(hub, 'project', project)),
      hub.manager() && active && button('Настройки GitHub', () => manageGitHubProject(hub, project.id)),
      hub.manager() && active && button('Архивировать', () => hub.confirm('Архивировать проект', `Архивировать «${project.title}»?`,
        () => hub.save({ ...project, attrs: { ...project.attrs, status: 'archived' } }))))),
    el('div', { class: 'fh-columns' },
      pane('Участники', simpleList(hub.data.members.filter((member) => member.active &&
        (hub.hasGrant(member.id, project.id) || ['owner', 'admin'].includes(member.role))), (member) =>
        row(member.name, badge(roles[member.role]), online(member) && badge('Онлайн', 'online'))),
      hub.manager() && button('Управлять доступом', () => hub.go('team'))),
      pane('История проекта', simpleList(hub.data.activity.filter((event) => event.project_id === project.id).slice(0, 6), (event) =>
        activityLine(hub, event)), button('Редакции проекта', () => showHistory(hub, project))),
    ), /^fraktum[ -]+tcg(?:[ -]+alfa)?$/i.test(project.title.trim()) && hub.canWrite(project.id) && tcgBuilds(hub, project),
    button('Все проекты', () => hub.chooseProject('')),
  ) : cards.length ? el('div', { class: 'fh-columns' }, cards) : blank('Проекты появятся после создания или выдачи доступа'));
}

export function tasks(hub) {
  const filter = hub.filters.tasks;
  const set = (key) => (event) => { filter[key] = event.target.value; hub.render(); };
  const effective = { ...filter, project: filter.project || hub.projectId };
  const writable = hub.projects().some((project) => hub.canWrite(project.id));
  const control = (key, title, labels) => label(title, select(withAll('Все', labels), filter[key], { onchange: set(key) }));
  const search = field(filter.query || '', { type: 'search', placeholder: 'Найти задачу', 'aria-label': 'Найти задачу',
    oninput: (event) => { filter.query = event.target.value; board.replaceChildren(...lanes()); } });
  const switchFilter = (key, title) => el('label', { class: 'fh-check' }, field('', {
    type: 'checkbox', checked: Boolean(filter[key]), onchange: (event) => { filter[key] = event.target.checked; hub.render(); },
  }), title);
  const board = el('div', { class: 'fh-board' });
  board.replaceChildren(...lanes());
  const targetProject = effective.project === '*' ? '' : effective.project;
  return el('div', { class: 'fh-stack fh-tasks' }, heading('Задачи',
    writable && button('Импорт задач', () => openTaskImport(hub, targetProject)),
    writable && button('Новая задача', () => editEntry(hub, 'task', null, { project: targetProject }), true)),
  el('div', { class: 'fh-row fh-task-search' }, search, button('Мои задачи', () => {
    filter.member = filter.member === hub.member.id ? '' : hub.member.id;
    hub.render();
  }, filter.member === hub.member.id, { 'aria-pressed': String(filter.member === hub.member.id) }), switchFilter('overdue', 'Просроченные'), switchFilter('archived', 'Архив'),
  select([['recent','По обновлению'], ['due','По сроку'], ['priority','По приоритету']], filter.sort || 'recent',
    { 'aria-label': 'Сортировка задач', onchange: set('sort') })),
  el('div', { class: 'fh-form-grid fh-filters fh-task-filters' },
    control('member', 'Исполнитель', hub.data.members.map((member) => [member.id, member.name])),
    label('Проект', select(withAll(hub.projectId ? 'Выбранный проект' : 'Все', [
      ...(hub.projectId ? [['*', 'Все проекты']] : []), ...hub.projects().map((project) => [project.id, project.title]),
    ]), filter.project, { onchange: set('project') })),
    control('priority', 'Приоритет', Object.entries(priorities)), control('status', 'Статус', Object.entries(stages))), board);

  function lanes() {
    const matches = visibleTasks(newest(hub.data.entries), { ...effective, query: filter.query });
    return Object.entries(stages).filter(([status]) => !filter.status || status === filter.status)
    .map(([status, name]) => {
      const cards = matches.filter((task) => task.attrs.status === status);
      const lane = el('section', { class: `fh-lane ${status}` },
        el('header', null, el('h3', null, name), badge(cards.length)), cards.length ? cards.map((task) => {
          const editable = hub.canWrite(task.project_id) && !task.attrs.archived;
          const attrs = task.attrs;
          const { category } = taskDescription(task.body);
          const percent = progress(attrs.subtasks || [], (subtask) => subtask.done);
          return el('article', { class: 'fh-task', draggable: editable,
            ondragstart: (event) => {
              if (editable) {
                event.dataTransfer.setData('application/x-fhub-task', `${task.id}:${task.revision}`);
                event.dataTransfer.effectAllowed = 'move';
              }
            } },
          el('div', { class: 'fh-task-project' }, hub.project(task.project_id)?.title || 'Без проекта'),
          button(task.title, () => showTask(hub, task), false, { class: 'fh-entry-link fh-task-title' }),
          row(badge(priorities[attrs.priority], attrs.priority), category && badge(category), percent !== null && badge(`Подзадачи · ${percent}%`),
            blockers(task, hub.entries('task', task.project_id)).length > 0 && badge('Заблокирована', 'high')),
          el('footer', { class: 'fh-row fh-task-meta' }, muted(hub.memberName(attrs.assignee)),
            attrs.due && el('time', { dateTime: attrs.due }, date(attrs.due))));
        }) : muted('Нет задач'));
      lane.addEventListener('dragover', (event) => {
        if (!event.dataTransfer.types.includes('application/x-fhub-task')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        lane.classList.add('drop');
      });
      lane.addEventListener('dragleave', (event) => {
        if (!lane.contains(event.relatedTarget)) lane.classList.remove('drop');
      });
      lane.addEventListener('drop', (event) => {
        event.preventDefault();
        lane.classList.remove('drop');
        const [id, revision] = event.dataTransfer.getData('application/x-fhub-task').split(':');
        const task = hub.entries('task').find((entry) => entry.id === id);
        if (task && hub.canWrite(task.project_id) && task.attrs.status !== status) {
          hub.run(async () => {
            if (task.revision !== Number(revision)) throw new Error('Задача изменилась во время перемещения. Повторите действие');
            lane.setAttribute('aria-busy', 'true');
            try {
              await hub.save({ ...task, attrs: { ...task.attrs, status } });
              hub.toast(`Задача перемещена в «${name}»`);
            } finally { lane.removeAttribute('aria-busy'); }
          });
        }
      });
      return lane;
    });
  }
}

export function journal(hub) {
  const types = Object.entries(publicationTypes);
  const writable = hub.projects().some((project) => hub.canWrite(project.id));
  const filter = hub.filters.journal;
  const list = newest(hub.entries('journal', hub.projectId)).filter((entry) => !filter.type || entry.attrs.type === filter.type)
    .map((entry) => ({ entry, when: entry.created_at }));
  const automated = hub.data.timeline.filter((event) =>
    (!hub.projectId || event.project_id === hub.projectId) && ['task_done', 'file_uploaded', 'file_restored'].includes(event.event))
    .map((event) => ({ event, when: event.created_at }));
  const items = [...(filter.type === 'auto' ? [] : list), ...(!filter.type || filter.type === 'auto' ? automated : [])]
    .sort((a, b) => b.when.localeCompare(a.when));
  return stack(heading('Журнал разработки', writable && button('Новая публикация', () => editEntry(hub, 'journal'), true)),
    row(select(withAll('Все публикации', [...types, ['auto', 'Автоматические события'], ['github', 'GitHub']]), filter.type, {
      'aria-label': 'Тип публикации', onchange: (event) => { filter.type = event.target.value; hub.render(); },
    })),
    filter.type === 'github' ? githubJournal(hub) : items.length ? items.map(({ entry, event }) => entry ? pane(entry.title,
      row(badge(publicationTypes[entry.attrs.type]), hub.project(entry.project_id)?.title, entry.attrs.version && badge(entry.attrs.version),
        hub.memberName(entry.author), date(entry.created_at)),
      text(entry.body.length > 500 ? `${entry.body.slice(0, 500)}…` : entry.body), button('Открыть публикацию', () => showPublication(hub, entry))) :
      pane(events[event.event], row(hub.project(event.project_id)?.title, event.detail.version && badge(event.detail.version)),
        activityLine(hub, event))) : blank('Нет публикаций в выбранном разделе'));
}

export function showDocument(hub, entry) {
  const writable = hub.canWrite(entry.project_id);
  hub.dialog(entry.title, stack(row(badge(entry.attrs.category), hub.project(entry.project_id)?.title, date(entry.updated_at),
    hub.memberName(entry.updated_by)), markdown(entry.body), attachments(hub, entry),
  row(button('История редакций', () => showHistory(hub, entry, writable)),
    button('Копировать Markdown', () => hub.copy(entry.body)),
    writable && button('Редактировать', () => editEntry(hub, 'document', entry)),
    writable && button('Удалить', () => remove(hub, entry)))), entry.project_id);
}

function searchInput(filter, refresh, placeholder) {
  const input = field(filter.query || '', { type: 'search', placeholder, 'aria-label': placeholder });
  input.addEventListener('input', () => { filter.query = input.value; refresh(); });
  return input;
}

function categoryPicker(filter, categories, refresh) {
  return select(withAll('Все категории', choices(categories)), filter.category, {
    'aria-label': 'Категория', onchange: (event) => { filter.category = event.target.value; refresh(); },
  });
}

function matches(query, ...values) {
  return !query || values.some((value) => String(value || '').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
}

export function knowledge(hub) {
  const filter = hub.filters.knowledge;
  const list = el('div', { class: 'fh-stack' });
  const refresh = () => {
    const documents = newest(hub.entries('document', hub.projectId)).filter((entry) =>
      (!filter.category || entry.attrs.category === filter.category) && matches(filter.query, entry.title, entry.body));
    list.replaceChildren(documents.length ? simpleList(documents, (entry) => row(entryButton(entry, () => showDocument(hub, entry)),
      badge(entry.attrs.category), hub.project(entry.project_id)?.title, muted(date(entry.updated_at)))) : blank('Документы не найдены'));
  };
  refresh();
  return stack(heading('База знаний',
    hub.projectId && button('Копировать контекст', () => hub.copyContext(hub.project(hub.projectId))),
    hub.projects().some((project) => hub.canWrite(project.id)) && button('Новый документ', () => editEntry(hub, 'document'), true)),
  row(searchInput(filter, refresh, 'Поиск по документации'), categoryPicker(filter, documentCategories, refresh)), list);
}

export function showAI(hub, entry) {
  const writable = hub.canWrite(entry.project_id);
  const linkedTask = hub.entries('task', entry.project_id).find((task) => task.id === entry.parent_id);
  hub.dialog(entry.title, stack(
    row(badge(entry.attrs.category), badge(entry.attrs.model || entry.title), entry.attrs.reasoning && badge(entry.attrs.reasoning),
      entry.project_id && hub.project(entry.project_id)?.title, hub.memberName(entry.author), date(entry.updated_at)),
    linkedTask && entryButton(linkedTask, () => showTask(hub, linkedTask)),
    pane(entry.kind === 'model' ? 'Когда использовать' : 'Промт', el('pre', null, entry.body)),
    entry.attrs.result && pane('Результат', el('pre', null, entry.attrs.result)),
    row(entry.kind === 'prompt' && button('Копировать промт', () => hub.copy(entry.body)),
      entry.attrs.result && button('Копировать результат', () => hub.copy(entry.attrs.result)),
      button('История', () => showHistory(hub, entry)),
      writable && button('Редактировать', () => editEntry(hub, entry.kind, entry)),
      writable && button('Удалить', () => remove(hub, entry))),
  ), entry.project_id);
}

export function ai(hub) {
  const filter = hub.filters.ai;
  const results = el('div', { class: 'fh-columns' });
  const refresh = () => {
    const filtered = (kind, project) => newest(hub.entries(kind, project)).filter((entry) =>
      (!filter.category || entry.attrs.category === filter.category) &&
      matches(filter.query, entry.title, entry.body, entry.attrs.result, entry.attrs.model));
    results.replaceChildren(pane('Модели и рекомендации', simpleList(filtered('model'), (entry) =>
      stack(entryButton(entry, () => showAI(hub, entry)), row(badge(entry.attrs.category), badge(entry.attrs.reasoning))))),
    pane('Промты и результаты', simpleList(filtered('prompt', hub.projectId), (entry) =>
      stack(entryButton(entry, () => showAI(hub, entry)), row(badge(entry.attrs.category), date(entry.updated_at)),
        text(hub.project(entry.project_id)?.title)))));
  };
  refresh();
  return stack(heading('AI-центр',
    hub.projectId && button('Копировать контекст', () => hub.copyContext(hub.project(hub.projectId))),
    hub.canWrite(null) && button('Добавить модель', () => editEntry(hub, 'model')),
    hub.projects().some((project) => hub.canWrite(project.id)) && button('Сохранить промт или результат', () => editEntry(hub, 'prompt'), true)),
  row(searchInput(filter, refresh, 'Поиск по материалам ИИ'), categoryPicker(filter, aiCategories, refresh)), results);
}

export function team(hub) {
  const manager = hub.manager();
  const project = hub.project(hub.projectId);
  const members = hub.data.members;
  return stack(heading('Команда', manager && button('Управление пользователями', () => showAdminUsers(hub), true),
    manager && button('Пригласить по UUID', () => editMember(hub))),
    project && muted(`Доступ к проекту «${project.title}»`),
    simpleList(members, (member) => {
      const canEdit = canManageMember(hub, member);
      const managers = ['owner', 'admin'].includes(member.role);
      const granted = project && (managers || hub.hasGrant(member.id, project.id));
      const last = hub.data.activity.find((event) => event.actor === member.id && (!project || event.project_id === project.id));
      return el('div', { class: 'fh-member' },
        el('span', { class: `fh-avatar ${online(member) ? 'online' : ''}`, 'aria-hidden': 'true' }, member.name.slice(0, 1).toUpperCase()),
        stack(button(member.name, () => showMember(hub, member), false, { class: 'fh-entry-link' }), row(badge(roles[member.role]), badge(
          !member.active ? 'Доступ отключён' : online(member) ? 'Онлайн' : 'Офлайн', online(member) ? 'online' : ''),
        granted && badge('В проекте')), last && muted(`${events[last.event]} · ${last.detail.title} · ${date(last.created_at)}`)),
        row(canEdit && button('Роль и доступ', () => editMember(hub, member)),
          manager && project && !managers && member.active && button(granted ? 'Убрать из проекта' : 'Добавить в проект', () => hub.run(async () => {
            await hub.command('grant', { project: project.id, member: member.id, granted: !granted });
            await hub.refresh();
          }))));
    }, 'Сотрудники не добавлены'));
}

function canManageMember(hub, member) {
  return hub.manager() && member.id !== hub.member.id && member.role !== 'owner'
    && (member.role !== 'admin' || hub.member.role === 'owner');
}

function showAdminUsers(hub) {
  const panel = stack();
  const results = stack();
  const query = field('', { type: 'search', maxLength: 160, placeholder: 'Имя, email или UUID' });
  let page = 0;
  let generation = 0;
  const form = el('form', { class: 'fh-row', onsubmit: event => {
    event.preventDefault();
    page = 0;
    void load();
  } }, query, el('button', { type: 'submit', class: 'fh-button' }, 'Найти'));

  async function load() {
    const current = ++generation;
    results.replaceChildren(muted('Загружаем пользователей…'));
    try {
      const items = await hub.command('adminUsers', { query: query.value.trim(), page });
      if (current !== generation || !panel.isConnected) return;
      results.replaceChildren(simpleList(items, person => row(
        stack(person.name, muted(person.email || person.id), muted(person.id)),
        badge(roles[person.role]), badge(person.active ? 'В FHub' : 'Без доступа'),
        !person.confirmed && badge('Почта не подтверждена'),
        canManageMember(hub, person) && button('Роль и доступ', () => editMember(hub, person)),
      ), 'Пользователи не найдены'), row(
        page > 0 && button('Назад', () => { page--; void load(); }),
        items.length === 25 && button('Далее', () => { page++; void load(); })));
    } catch (error) {
      if (current === generation && panel.isConnected) results.replaceChildren(muted(hub.errorText(error)));
    }
  }

  panel.append(form, row(button('Журнал доступа', () => showAdminAudit(hub))), results);
  hub.dialog('Управление пользователями', panel, '');
  void load();
}

function showAdminAudit(hub) {
  const panel = stack();
  const state = value => value ? [roles[value.role], value.active ? 'доступ включён' : 'доступ отключён'].filter(Boolean).join(', ') : '—';
  async function load(before = null) {
    panel.replaceChildren(muted('Загружаем журнал…'));
    try {
      const events = await hub.command('adminAudit', before);
      if (!panel.isConnected) return;
      panel.replaceChildren(simpleList(events, item => stack(
        row(date(item.happened_at), badge(item.action === 'project' ? 'Проект' : 'FHub')),
        muted(`Кто: ${item.actor || 'Оператор'} · Учётная запись: ${item.target}`),
        item.project && muted(`Проект: ${item.project}`),
        muted(`${state(item.previous)} → ${state(item.current_value)}`),
      ), 'Записей пока нет'),
      events.length === 25 ? button('Ранние записи', () => void load(events.at(-1).id)) : null);
    } catch (error) {
      if (panel.isConnected) panel.replaceChildren(muted(hub.errorText(error)));
    }
  }
  hub.dialog('Журнал доступа', panel, '');
  void load();
}

export function showMember(hub, person) {
  const panel = el('div', { class: 'fh-stack', 'data-fhub-refresh': '' }, muted('Загружаем активность…'));
  async function refresh() {
    try {
      const current = hub.data.members.find((member) => member.id === person.id) || person;
      const activity = await hub.command('memberActivity', current.id);
      if (!panel.isConnected) return;
      const assigned = hub.entries('task').filter((task) => task.attrs.assignee === current.id);
      const publications = newest(hub.entries('journal').filter((item) => item.author === current.id));
      const items = (entries) => simpleList(entries.slice(0, 10), (entry) =>
        entryButton(entry, () => hub.run(() => hub.open(entry.id, entry.kind))));
      panel.replaceChildren(
        row(badge(roles[current.role]), badge(online(current) ? 'Онлайн' : 'Офлайн', online(current) ? 'online' : ''),
          current.last_seen && muted(`Последняя активность · ${date(current.last_seen)}`)),
        pane('Текущие задачи', items(newest(assigned.filter((task) => task.attrs.status !== 'done')))),
        pane('Недавно выполнено', items(newest(assigned.filter((task) => task.attrs.status === 'done')))),
        pane('Последние публикации', items(publications)),
        pane('Последние изменения', simpleList(activity, (event) => activityLine(hub, event))),
      );
    } catch (error) {
      if (panel.isConnected) panel.replaceChildren(muted(hub.errorText(error)));
    }
  }
  hub.dialog(person.name, panel, '');
  panel.addEventListener('fhub:refresh', refresh);
  void refresh();
}
