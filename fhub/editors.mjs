import {
  aiCategories, date, documentCategories, events, priorities, projectStatuses, publicationTypes, roles, stages,
} from './domain.mjs';
import { area, badge, button, el, field, label, markdown, muted, row, select, simpleList, stack } from './ui.mjs';

import { mentionPicker } from './collaboration.mjs';
import { taskBody, taskCategories, taskDescription } from './task-category.mjs';

const choices = (values) => values.map((value) => [value, value]);
const optional = (items, empty = 'Не выбрано') => [['', empty], ...items];

const editSpecs = {
  project: { name: 'Проект', body: 'Описание', fields: [
    ['status', 'Статус', projectStatuses, 'planning'], ['version', 'Версия', 'text', '', 40],
    ['icon', 'Значок проекта', 'text', '', 8], ['build_url', 'Ссылка на тестовую сборку', 'url', '', 1000],
  ] },
  task: { name: 'Задача', body: 'Описание', fields: [
    ['status', 'Статус', stages, 'planned'], ['priority', 'Приоритет', priorities, 'normal'], ['due', 'Срок', 'date'],
    ['assignee', 'Исполнитель', 'assignees'], ['model', 'Рекомендуемая ИИ-модель', 'models'],
    ['reasoning', 'Уровень рассуждений', 'text', '', 120], ['blocked_reason', 'Причина блокировки', 'textarea'],
    ['prompt', 'Промт для ИИ', 'textarea'], ['criteria', 'Критерии выполнения', 'textarea'],
  ], attachments: true },
  journal: { name: 'Публикация', body: 'Текст', fields: [
    ['type', 'Тип публикации', publicationTypes, 'update'], ['version', 'Версия проекта', 'text', '', 40],
  ], attachments: true },
  document: { name: 'Документ', body: 'Текст Markdown', fields: [
    ['category', 'Категория', documentCategories, documentCategories[0]],
  ], attachments: true },
  github: { name: 'GitHub-репозиторий', fields: [['url', 'Адрес репозитория GitHub', 'github', '', 500]] },
  folder: { name: 'Папка', fields: [] },
  file: { name: 'Файл', fields: [] },
  model: { name: 'Модель', body: 'Когда использовать', fields: [
    ['category', 'Тип задачи', aiCategories, aiCategories[0]], ['reasoning', 'Уровень рассуждений', 'text', '', 120],
  ] },
  prompt: { name: 'Материал ИИ', body: 'Промт', fields: [
    ['category', 'Категория', aiCategories, aiCategories[0]], ['model', 'Модель', 'models'],
    ['reasoning', 'Уровень рассуждений', 'text', '', 120], ['result', 'Результат', 'textarea'],
  ] },
};

function subtaskEditor(initial) {
  const values = initial.map((item) => ({ ...item }));
  const items = el('div', { class: 'fh-stack' });
  function render() {
    items.replaceChildren(...values.map((item, index) => {
      const done = field('', { type: 'checkbox', checked: item.done, 'aria-label': `Подзадача ${index + 1} выполнена` });
      done.addEventListener('change', () => { item.done = done.checked; });
      const description = field(item.text, { required: true, maxLength: 240, 'aria-label': `Подзадача ${index + 1}` });
      description.addEventListener('input', () => { item.text = description.value; });
      return row(done, description, button('Удалить', () => { values.splice(index, 1); render(); }));
    }));
  }
  render();
  return {
    node: stack(el('h4', null, 'Подзадачи'), items, row(button('Добавить подзадачу', () => {
      if (values.length < 100) {
        values.push({ text: '', done: false });
        render();
        items.lastElementChild.querySelector('input[type=text]').focus();
      }
    }))),
    values,
  };
}

function attachmentsEditor(hub, entry, controls) {
  const chooser = el('select', { 'aria-label': 'Файл из проекта' });
  const selected = el('div', { class: 'fh-stack' });
  const files = new Map((entry.attrs.attachments || []).map((version) => [version, hub.attachmentName(version)]));
  const uploaded = new Set();
  const uploads = field('', { type: 'file', multiple: true });
  function refreshChoices() {
    const available = hub.entries('file', controls.project.value).filter((file) => file.attrs.current_version);
    chooser.replaceChildren(el('option', { value: '' }, 'Выбрать файл проекта'), ...available.map((file) =>
      el('option', { value: file.attrs.current_version }, file.title)));
  }
  function render() {
    selected.replaceChildren(...Array.from(files, ([version, name]) =>
      row(name, button('Убрать', () => { files.delete(version); render(); }))));
  }
  controls.project.addEventListener('change', () => {
    files.clear();
    uploaded.clear();
    refreshChoices();
    render();
  });
  uploads.addEventListener('change', () => uploaded.clear());
  refreshChoices();
  render();
  return {
    node: stack(el('h4', null, 'Вложения'), selected, row(chooser, button('Прикрепить', () => {
      if (chooser.value && files.size < 30) {
        files.set(chooser.value, chooser.selectedOptions[0].textContent);
        render();
      }
    })), label('Загрузить новые файлы', uploads)),
    async values() {
      const pending = [...uploads.files].filter((file) => !uploaded.has(file.name));
      if (files.size + pending.length > 30) throw new Error('Допускается до 30 вложений');
      const completed = await hub.upload(pending, controls.project.value, null, `Вложение к записи «${controls.title.value}»`, (version, file) => {
        files.set(version.id, file.name);
        uploaded.add(file.name);
        render();
      });
      if (completed) uploads.value = '';
      return [...files.keys()];
    },
  };
}

export function editEntry(hub, kind, existing, defaults = {}) {
  const spec = editSpecs[kind];
  const entry = existing || { kind, project_id: defaults.project || hub.projectId, parent_id: defaults.parent || null, attrs: defaults.attrs || {} };
  const title = field(entry.title ?? defaults.title ?? '', { required: true, maxLength: ['folder','file'].includes(kind) ? 160 : 180 });
  const form = el('form', { class: 'fh-form' }, label(['folder','file'].includes(kind) ? 'Имя' : 'Название', title));
  const scoped = !['project', 'model'].includes(kind);
  const projects = hub.projects().filter((project) => project.id === entry.project_id || hub.canWrite(project.id));
  const project = select(optional(projects.map((item) => [item.id, item.title]), 'Выберите проект'), scoped ? entry.project_id : '', {
    required: scoped, disabled: Boolean(existing || defaults.parent),
  });
  if (scoped) form.append(label('Проект', project));
  const originalBody = entry.body || defaults.body || '';
  const taskContent = kind === 'task' ? taskDescription(originalBody) : null;
  const body = area(taskContent?.description ?? originalBody, { maxLength: 100000, rows: kind === 'document' ? 13 : 4 });
  if (spec.body) form.append(label(spec.body, body));
  const category = taskContent && select(optional(choices(taskCategories), 'Без категории'), taskContent.category);
  if (category) form.append(label('Категория', category));
  if (kind === 'document') {
    const preview = el('details', null, el('summary', null, 'Предпросмотр Markdown'));
    preview.addEventListener('toggle', () => { if (preview.open) refresh(); });
    function refresh() { if (preview.open) preview.replaceChildren(preview.firstChild, markdown(body.value)); }
    body.addEventListener('input', refresh);
    form.append(preview);
  }

  const controls = [];
  const taskDetails = kind === 'task' && el('details', { class: 'fh-task-details', open: Boolean(existing?.attrs.criteria || existing?.attrs.blocked_reason || existing?.attrs.prompt) },
    el('summary', null, 'Критерии, блокировки и промт'));
  const detailBody = taskDetails && stack();
  if (taskDetails) taskDetails.append(detailBody);
  const grid = el('div', { class: 'fh-form-grid' });
  for (const [key, name, type, fallback = '', maxLength] of spec.fields) {
    const value = entry.attrs[key] ?? fallback;
    let control;
    if (type === 'assignees') {
      control = select([], '');
      const refresh = (selected) => {
        const options = hub.assignees(project.value).map((member) => [member.id, member.name]);
        if (selected && !options.some(([id]) => id === selected)) options.push([selected, hub.memberName(selected)]);
        control.replaceChildren(...optional(options, 'Не назначен').map(([id, name]) => el('option', { value: id }, name)));
        control.value = selected;
      };
      refresh(value);
      project.addEventListener('change', () => refresh(''));
    } else if (type === 'models') {
      const models = hub.entries('model').map((item) => item.title);
      if (value && !models.includes(value)) models.push(value);
      control = select(optional(choices([...new Set(models)])), value);
    } else if (Array.isArray(type)) control = select(choices(type), value);
    else if (typeof type === 'object') control = select(Object.entries(type), value);
    else if (type === 'textarea') control = area(value, { maxLength: key === 'blocked_reason' ? 1000 : 30000 });
    else control = field(key === 'version' && kind === 'journal' && !existing ? hub.project(project.value)?.attrs.version || '' : value,
      { type: type === 'github' ? 'url' : type, required: type === 'github', maxLength });
    controls.push([key, control]);
    (type === 'textarea' ? detailBody || form : grid).append(label(name, control));
  }
  if (grid.childElementCount) form.append(grid);
  if (taskDetails) form.append(taskDetails);
  const subtasks = kind === 'task' ? subtaskEditor(entry.attrs.subtasks || []) : null;
  if (subtasks) form.append(subtasks.node);

  let mentions;
  let dependencies;
  let documents;
  if (kind === 'task') {
    mentions = mentionPicker(hub, () => project.value, body, entry.attrs.mentions || []);
    dependencies = select([], '', { multiple: true, size: 4 });
    documents = select([], '', { multiple: true, size: 4 });
    function related(useExisting) {
      for (const [control, kind, selected] of [
        [dependencies, 'task', entry.attrs.dependencies || []], [documents, 'document', entry.attrs.documents || []],
      ]) {
        control.replaceChildren(...hub.entries(kind, project.value).filter((option) => option.id !== entry.id)
          .map((option) => el('option', { value: option.id, selected: useExisting && selected.includes(option.id) }, option.title)));
      }
    }
    related(true);
    project.addEventListener('change', () => { mentions.values.clear(); mentions.refresh(); related(false); });
    form.append(el('details', { class: 'fh-task-details', open: Boolean(entry.attrs.dependencies?.length || entry.attrs.documents?.length || entry.attrs.mentions?.length) },
      el('summary', null, 'Связи и участники'), stack(
        el('div', { class: 'fh-form-grid' }, label('Зависит от задач', dependencies), label('Связанные документы', documents)),
        muted('Для выбора нескольких записей удерживайте Ctrl или ⌘.'), mentions.node)));
  }

  let task;
  if (kind === 'prompt' && !existing) {
    task = select([], '');
    const refresh = () => {
      const options = optional(hub.entries('task', project.value).map((item) => [item.id, item.title]), 'Без задачи');
      task.replaceChildren(...options.map(([id, name]) => el('option', { value: id }, name)));
    };
    project.addEventListener('change', refresh);
    refresh();
    task.value = entry.parent_id || '';
    form.append(label('Связанная задача', task));
  }
  if (kind === 'journal' && !existing) project.addEventListener('change', () => {
    const version = controls.find(([key]) => key === 'version')[1];
    version.value = hub.project(project.value)?.attrs.version || '';
  });

  const attachments = spec.attachments ? attachmentsEditor(hub, entry, { project, title }) : null;
  if (attachments) form.append(attachments.node);
  hub.form(existing ? `Редактировать · ${spec.name}` : `Создать · ${spec.name}`, form, async () => {
    const storedBody = category ? taskBody(category.value, body.value) : body.value;
    if (storedBody.length > 100000) throw new Error('Описание вместе с категорией длиннее 100 000 символов.');
    const attrs = Object.fromEntries(controls.map(([key, control]) => [key, control.value.trim()]));
    if (subtasks) {
      attrs.subtasks = subtasks.values.map(({ text, done }) => ({ text: text.trim(), done }));
      attrs.mentions = Array.from(mentions.values);
      attrs.dependencies = Array.from(dependencies.selectedOptions, (option) => option.value);
      attrs.documents = Array.from(documents.selectedOptions, (option) => option.value);
      attrs.archived = Boolean(entry.attrs.archived && attrs.status === 'done');
    }
    if (attachments) attrs.attachments = await attachments.values();
    const saved = await hub.save({
      ...entry, title: title.value.trim(), body: storedBody, attrs,
      project_id: scoped ? project.value : null, parent_id: task ? task.value || null : entry.parent_id,
    });
    if (kind === 'task') hub.toast(existing ? 'Изменения задачи сохранены' : 'Задача создана');
    return saved;
  }, 'Сохранить', existing?.project_id || defaults.project || hub.projectId);
}

export function showHistory(hub, entry, restoreMarkdown = false) {
  const content = stack(muted('Загружаем историю…'));
  hub.dialog(`История · ${entry.title}`, content);
  void hub.command('history', entry.id).then((history) => {
    content.replaceChildren(simpleList(history, (event) => {
      const details = el('details', null, el('summary', null,
        `${date(event.created_at)} · ${hub.memberName(event.actor)} · ${events[event.event] || event.event} · v${event.detail.revision}`));
      if (event.detail.body != null) {
        details.append(el('strong', null, event.detail.title), entry.kind === 'document'
          ? markdown(event.detail.body) : el('pre', null, event.detail.body));
        if (entry.kind === 'task') {
          const attrs = event.detail.attrs || {};
          details.append(row(badge(stages[attrs.status]), badge(priorities[attrs.priority]), hub.memberName(attrs.assignee)),
            attrs.due && muted(`Срок · ${attrs.due}`), attrs.criteria && el('pre', null, attrs.criteria),
            attrs.prompt && el('pre', null, attrs.prompt),
            simpleList(attrs.subtasks || [], (subtask) => `${subtask.done ? '✓' : '○'} ${subtask.text}`, 'Без подзадач'));
        }
      }
      if (restoreMarkdown && event.detail.revision !== entry.revision) {
        details.append(button('Использовать эту редакцию', () => hub.run(async () => {
          await hub.save({ ...entry, title: event.detail.title, body: event.detail.body, attrs: event.detail.attrs });
          hub.closeDialog();
        })));
      }
      return details;
    }));
  }, (error) => { content.replaceChildren(muted(hub.errorText(error))); });
}

export function editMember(hub, existing) {
  const availableRoles = Object.entries(roles).filter(([role]) => role !== 'owner' && (role !== 'admin' || hub.member.role === 'owner'));
  const memberId = field(existing?.id, { required: true, disabled: Boolean(existing), maxLength: 36, placeholder: 'UUID аккаунта лаунчера' });
  const name = field(existing?.name, { required: true, maxLength: 100 });
  const role = select(availableRoles, existing?.role || 'observer');
  const active = field('', { type: 'checkbox', checked: existing?.active ?? true });
  const form = el('form', { class: 'fh-form' }, label('UUID аккаунта лаунчера', memberId), label('Имя в FHub', name),
    label('Роль', role), el('label', { class: 'fh-check' }, active, 'Доступ к FHub включён'));
  hub.form(existing ? 'Доступ сотрудника' : 'Приглашение сотрудника', form, () => hub.command('member', {
    id: memberId.value.trim(), name: name.value.trim(), role: role.value, active: active.checked,
  }));
}
