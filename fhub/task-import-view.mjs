import { priorities, stages } from './domain.mjs';
import { taskCategories } from './task-category.mjs';
import {
  existingTaskKeys, importFields, importTaskKey, maxImportLength, maxImportTasks,
  parseTaskImport, saveTaskImport, taskImportTemplate, validateImportedTask,
} from './task-import.mjs';
import { area, button, el, field, label, muted, row, select, stack } from './ui.mjs';

let running = false;

export function openTaskImport(hub, defaultProject) {
  const account = hub.member.id;
  const source = area('', { rows: 9, maxLength: maxImportLength, spellcheck: false,
    placeholder: 'Название: Проверить фильтры задач\nОписание: Проверить сочетания фильтров на доске.\n---\nНазвание: Обновить документацию' });
  const errors = el('p', { class: 'fh-form-error', role: 'alert', hidden: true });
  const summary = el('p', { class: 'fh-muted fh-import-summary', role: 'status' });
  const preview = el('div', { class: 'fh-stack fh-import-preview' });
  const parse = button('Распознать задачи', prepare, true);
  const template = button('Скопировать шаблон для ИИ', () => hub.copy(taskImportTemplate()));
  const submit = button('Создать задачи', commit, true, { disabled: true });
  const editor = el('div', { class: 'fh-stack fh-task-import' },
    muted(`Вставьте JSON или текст с подписанными полями. Разделяйте задачи строкой «---». До ${maxImportTasks} задач за раз.`),
    label('Текст или JSON', source), row(parse, template), errors, summary, preview, row(submit));
  let rows = [];
  let busy = false;
  let created = 0;
  let notice = '';
  let sourceChanged = false;
  const projects = () => hub.projects().filter((project) => hub.canWrite(project.id)).map(({ id, title }) => [id, title]);
  const context = () => ({
    defaultProject, projects: projects(), assignees: (project) => hub.assignees(project).map(({ id, name }) => [id, name]),
  });
  const active = () => hub.member?.id === account && editor.isConnected && hub.dialogOpen;

  function prepare() {
    try {
      const tasks = parseTaskImport(source.value);
      rows = tasks.map((candidate, index) => makeRow(candidate, index));
      errors.hidden = true;
      notice = '';
      sourceChanged = false;
      preview.replaceChildren(...rows.map((item) => item.panel));
      update();
      if (rows[0]) rows[0].panel.open = true;
    } catch (error) {
      rows = [];
      preview.replaceChildren();
      summary.textContent = created ? `Создано задач · ${created}` : '';
      errors.textContent = error.message;
      errors.hidden = false;
      submit.disabled = true;
      source.focus();
    }
  }

  function makeRow(candidate, index) {
    const { entry, category } = validateImportedTask(candidate, context());
    for (const [key, resolved] of Object.entries({
      project: entry.project_id, assignee: entry.attrs.assignee, priority: entry.attrs.priority, status: entry.attrs.status, category,
    })) {
      if (resolved && !candidate.invalid[key]) candidate.values[key] = resolved;
    }
    const selected = field('', { type: 'checkbox', checked: true, 'aria-label': `Импортировать задачу ${index + 1}` });
    const caption = el('strong');
    const status = el('span', { class: 'fh-import-state' });
    const messages = el('ul', { class: 'fh-import-messages', hidden: true });
    const selectors = {
      project: projects(), category: taskCategories.map((name) => [name, name]),
      status: Object.entries(stages), priority: Object.entries(priorities),
      assignee: context().assignees(entry.project_id),
    };
    const controls = {};
    const fields = el('div', { class: 'fh-form-grid' });
    const longFields = stack();
    function options(key) {
      const original = candidate.values[key] || '';
      const items = selectors[key];
      const emptyLabels = { project: 'Выберите проект', category: 'Без категории', assignee: 'Не назначен' };
      const choices = [['', emptyLabels[key] || 'По умолчанию'], ...items];
      if (original && !items.some(([id]) => id === original)) choices.push([original, `Уточните · ${original.slice(0, 100)}`]);
      return choices;
    }
    for (const [key, name] of Object.entries(importFields)) {
      const value = candidate.values[key] || '';
      const long = ['description', 'criteria', 'prompt'].includes(key);
      const control = key in selectors ? select(options(key), value) : long ? area(value, { rows: 3 }) :
        field(value, key === 'due' ? { placeholder: 'ГГГГ-ММ-ДД', inputMode: 'numeric' } : {});
      controls[key] = control;
      control.addEventListener('input', () => {
        candidate.values[key] = control.value;
        delete candidate.invalid[key];
        if (key === 'project') {
          selectors.assignee = context().assignees(control.value);
          controls.assignee.replaceChildren(...options('assignee').map(([id, name]) => el('option', { value: id }, name)));
          controls.assignee.value = candidate.values.assignee || '';
        }
        update();
      });
      (long ? longFields : fields).append(label(name, control));
    }
    selected.addEventListener('change', update);
    const panel = el('details', { class: 'fh-task-details fh-import-card' },
      el('summary', null, caption, status),
      stack(label('Включить в импорт', selected), messages, fields, longFields));
    return { candidate, panel, selected, caption, status, messages, controls, index, state: '', error: '' };
  }

  function update() {
    const contextNow = context();
    const existing = existingTaskKeys(hub.entries('task'));
    const seen = new Set();
    const ready = [];
    let problems = 0;
    for (const item of rows) {
      const { errors, entry } = validateImportedTask(item.candidate, contextNow);
      const invalid = Object.keys(errors).length > 0;
      const key = !invalid && importTaskKey(entry);
      const duplicate = key && (existing.has(key) || seen.has(key));
      const selected = item.selected.checked;
      const done = ['saved', 'duplicate'].includes(item.state);
      if (selected && !done && !invalid && !duplicate) {
        seen.add(key);
        ready.push({ item, entry });
      }
      if (!done && (invalid || duplicate || item.error)) problems += 1;
      item.caption.textContent = `${item.index + 1}. ${entry.title || 'Без названия'}`;
      item.status.textContent = item.state === 'saved' ? 'Создана' : item.state === 'duplicate' || duplicate ? 'Похожая задача' :
        invalid ? 'Требует правки' : item.error ? 'Ошибка сохранения' : selected ? 'Готова' : 'Пропущена';
      item.panel.dataset.state = item.state === 'saved' ? 'saved' : invalid || item.error || duplicate || item.state === 'duplicate' ? 'warning' : 'ready';
      item.selected.disabled = busy || done;
      for (const [key, control] of Object.entries(item.controls)) {
        control.disabled = busy || done;
        if (errors[key]) control.setAttribute('aria-invalid', 'true');
        else control.removeAttribute('aria-invalid');
      }
      const messages = [
        ...Object.entries(errors).map(([key, text]) => `${importFields[key]} · ${text}`), ...item.candidate.notes,
        (duplicate || item.state === 'duplicate') && item.state !== 'saved' && 'Задача с таким названием уже есть в этом проекте или в выбранном списке. Дубликат будет пропущен.',
        item.error,
      ].filter(Boolean);
      item.messages.hidden = messages.length === 0;
      item.messages.replaceChildren(...messages.map((text) => el('li', null, text)));
    }
    const count = ready.length;
    summary.textContent = [rows.length ? `Распознано · ${rows.length}` : '',
      rows.length ? `Готово к созданию · ${count}` : '', problems ? `Проверить · ${problems}` : '',
      created ? `Создано · ${created}` : '', notice, sourceChanged ? 'Распознайте изменённый текст.' : ''].filter(Boolean).join('   •   ');
    submit.textContent = busy ? 'Создаём задачи…' : count ? `Создать задачи (${count})` : 'Создать задачи';
    submit.disabled = busy || sourceChanged || !count;
    submit.setAttribute('aria-busy', String(busy));
    source.disabled = busy;
    parse.disabled = busy;
    return ready;
  }

  async function commit() {
    if (busy || sourceChanged || !active()) return;
    if (running) { notice = 'Дождитесь завершения предыдущего импорта.'; update(); return; }
    const ready = update();
    if (!ready.length) return;
    busy = running = true;
    notice = '';
    update();
    try {
      await saveTaskImport(ready, {
        snapshot: () => hub.command('snapshot'),
        canContinue: active,
        save: (entry) => {
          if (!hub.canWrite(entry.project_id)) throw new Error('Права на создание задач в проекте изменились.');
          return hub.save(entry);
        },
        onResult({ item }, state, error) {
          item.state = state;
          item.error = error ? hub.errorText(error) : '';
          if (state === 'saved') created += 1;
          if (state === 'failed') {
            item.panel.open = true;
            notice = 'Импорт остановлен. Уже созданные задачи сохранены. Повтор проверит актуальные дубликаты.';
          }
          if (active()) update();
        },
      });
    } catch (error) { notice = `Не удалось проверить актуальный список задач. ${hub.errorText(error)}`; }
    finally {
      busy = running = false;
      if (active()) {
        update();
        if (notice) summary.scrollIntoView({ block: 'nearest' });
      } else if (created && hub.member?.id === account) hub.toast(`Создано задач · ${created}`);
    }
  }

  source.addEventListener('input', () => {
    errors.hidden = true;
    sourceChanged = Boolean(rows.length);
    update();
  });
  hub.dialog('Импорт задач', editor, null);
}
