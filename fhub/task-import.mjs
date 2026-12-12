import { priorities, stages } from './domain.mjs';
import { taskBody, taskCategories } from './task-category.mjs';

export const maxImportTasks = 30;
export const maxImportLength = 1000000;

export const importFields = {
  title: 'Название', description: 'Описание', project: 'Проект', category: 'Категория',
  priority: 'Приоритет', status: 'Статус', assignee: 'Исполнитель', due: 'Срок выполнения',
  criteria: 'Критерии выполнения', prompt: 'Промпт для ИИ-разработчика',
};
const normalize = (value) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru-RU');
const aliases = new Map([
  ...Object.entries(importFields).flatMap(([key, label]) => [[key, key], [normalize(label), key]]),
  ['срок', 'due'], ['критерии', 'criteria'], ['промт', 'prompt'], ['промпт', 'prompt'],
  ['промт для ии', 'prompt'], ['промпт для ии', 'prompt'],
  ['промт для ии-разработчика', 'prompt'], ['body', 'description'],
]);
const multiline = new Set(['description', 'criteria', 'prompt']);

function parseText(input) {
  const tasks = [];
  let fields = {};
  let notes = [];
  let active;
  let fenced = false;
  function flush() {
    if (Object.keys(fields).length || notes.length) tasks.push({ fields, notes });
    fields = {};
    notes = [];
    active = undefined;
  }
  for (const line of input.split(/\r?\n/)) {
    if (!fenced && /^(?:\s*---+\s*|\s*#{1,6}\s+Задача(?:\s+\d+)?\s*:?[\s]*|\s*Задача\s+\d+\s*:\s*)$/iu.test(line)) {
      flush();
      continue;
    }
    const match = fenced ? null : line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?([^:]+):(?:\*\*)?\s*(.*)$/u);
    const key = match && aliases.get(normalize(match[1].replace(/\*\*$/u, '')));
    if (key) {
      if (key === 'title' && 'title' in fields) flush();
      if (key in fields) notes.push(`Поле «${importFields[key]}» указано повторно. Проверьте последнее значение.`);
      fields[key] = match[2];
      active = key;
    } else if (multiline.has(active)) {
      fields[active] += (fields[active] ? '\n' : '') + line;
      if (/^\s*```/u.test(line)) fenced = !fenced;
    } else if (line.trim()) {
      if (!notes.includes('Часть текста не распознана. Проверьте поля задачи.')) {
        notes.push('Часть текста не распознана. Проверьте поля задачи.');
      }
    }
  }
  flush();
  return tasks;
}

export function parseTaskImport(source) {
  if (source.length > maxImportLength) throw new Error('Вставьте не более 1 000 000 символов за раз.');
  let input = source.trim();
  if (!input) throw new Error('Вставьте текст или JSON с задачами.');
  const wrapper = input.match(/^```(?:json|text|plaintext)?[ \t]*\r?\n([\s\S]*)\r?\n```$/iu);
  if (wrapper) input = wrapper[1].trim();
  let items;
  if (input.startsWith('{') || input.startsWith('[')) {
    let json;
    try { json = JSON.parse(input); }
    catch { throw new Error('Некорректный JSON. Проверьте кавычки, запятые и скобки.'); }
    const objects = Array.isArray(json) ? json : Array.isArray(json?.tasks) ? json.tasks : [json];
    items = objects.map((fields) => fields && typeof fields === 'object' && !Array.isArray(fields)
      ? { fields, notes: [] }
      : { fields: {}, notes: ['Каждая задача в JSON должна быть объектом.'] });
  } else items = parseText(input);
  if (!items.length) throw new Error('Задачи не найдены. Проверьте формат по шаблону.');
  if (items.length > maxImportTasks) throw new Error(`Разделите список на группы до ${maxImportTasks} задач.`);
  return items.map(({ fields, notes }) => {
    const values = {};
    const invalid = {};
    for (const [label, raw] of Object.entries(fields)) {
      const key = aliases.get(normalize(label));
      if (!key) { notes.push(`Неизвестное поле «${label.slice(0, 100)}» пропущено.`); continue; }
      if (raw != null && typeof raw !== 'string') {
        invalid[key] = 'Значение должно быть строкой.';
      } else {
        values[key] = (raw ?? '').trim();
      }
    }
    return { values, invalid, notes };
  });
}

// Exact IDs take precedence over a name, which can match several records.
function identify(options, value) {
  const byId = options.find(([id]) => id === value);
  if (byId) return byId[0];
  const matches = options.filter(([, label]) => normalize(label) === normalize(value));
  return matches.length === 1 ? matches[0][0] : '';
}

const categoryOptions = taskCategories.map((name) => [name, name]);
const statusOptions = Object.entries(stages);
const priorityOptions = Object.entries(priorities);

export function validateImportedTask({ values, invalid }, context) {
  const errors = { ...invalid };
  const title = values.title?.trim() || '';
  if (!title) errors.title ||= 'Укажите название.';
  else if (title.length > 180) errors.title = 'Название длиннее 180 символов.';
  const project = identify(context.projects, values.project || context.defaultProject || '');
  if (!project) errors.project ||= 'Выберите доступный проект. Имена с несколькими совпадениями необходимо уточнить.';
  const status = identify(statusOptions, values.status || 'planned');
  if (!status) errors.status ||= 'Выберите доступный статус.';
  const priority = identify(priorityOptions, values.priority || 'normal');
  if (!priority) errors.priority ||= 'Выберите доступный приоритет.';
  const category = values.category ? identify(categoryOptions, values.category) : '';
  if (values.category && !category) errors.category ||= 'Выберите категорию из списка.';
  const assignee = values.assignee && project ? identify(context.assignees(project), values.assignee) : '';
  if (values.assignee && !assignee) errors.assignee ||= 'Выберите участника с доступом к проекту.';
  const due = values.due || '';
  const day = /^\d{4}-\d{2}-\d{2}$/u.test(due) && !due.startsWith('0000-') ? new Date(due + 'T00:00:00Z') : null;
  if (due && (!day || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== due)) {
    errors.due ||= 'Укажите существующую дату в формате ГГГГ-ММ-ДД.';
  }
  const body = taskBody(category, values.description || '');
  if (body.length > 100000) errors.description ||= 'Описание вместе с категорией длиннее 100 000 символов.';
  for (const key of ['criteria', 'prompt']) {
    if ((values[key]?.length || 0) > 30000) errors[key] ||= 'Не более 30 000 символов.';
  }
  const entry = { kind: 'task', project_id: project, title, body,
    attrs: { status, priority, assignee: assignee || '', due, criteria: values.criteria || '', prompt: values.prompt || '' } };
  for (const [key, value] of Object.entries(values)) {
    if (value.includes('\0')) errors[key] ||= 'Удалите нулевой символ из поля.';
  }
  if (new TextEncoder().encode(JSON.stringify(entry.attrs)).length > 120000) {
    errors.prompt ||= 'Сократите критерии или промпт. Их общий объём превышает лимит хранения.';
  }
  return { errors, entry, category };
}

export function importTaskKey(entry) {
  return JSON.stringify([entry.project_id, normalize(entry.title)]);
}

export function existingTaskKeys(entries) {
  return new Set(entries.filter((entry) => entry.kind === 'task' && !entry.removed).map(importTaskKey));
}

// Stops on the first write error. Earlier confirmed rows stay saved, and a fresh
// snapshot on the next attempt also catches writes whose response was lost.
export async function saveTaskImport(rows, { snapshot, save, canContinue, onResult }) {
  const keys = existingTaskKeys((await snapshot()).entries);
  if (!canContinue()) return;
  for (const row of rows) {
    if (!canContinue()) return;
    const key = importTaskKey(row.entry);
    if (keys.has(key)) {
      onResult(row, 'duplicate');
      continue;
    }
    try { await save(row.entry); }
    catch (error) {
      onResult(row, 'failed', error);
      return;
    }
    keys.add(key);
    onResult(row, 'saved');
  }
}

export function taskImportTemplate() {
  const example = {
    title: 'Проверить фильтры задач', description: 'Проверить сочетания фильтров на доске.', project: '',
    category: taskCategories[7], priority: 'normal', status: 'planned', assignee: '', due: '',
    criteria: 'Проверены фильтры проекта и статуса.', prompt: 'Подготовь проверку фильтров доски задач.',
  };
  return [
    'Подготовь до 30 задач для импорта в FHub. Верни только JSON-массив, без пояснений.',
    'Каждая задача — объект. Все значения — строки. Обязательны title и project; project можно оставить пустым, если в FHub уже выбран нужный проект.',
    'В project укажи точное название проекта или ID. Не придумывай названия проектов и имена участников.',
    'В assignee укажи точное имя участника проекта или ID, иначе оставь пустую строку.',
    'Срок due укажи как ГГГГ-ММ-ДД или оставь пустым. Пустые необязательные поля можно опускать.',
    'Лимиты: title до 180 символов, description до 100 000 вместе с категорией, criteria и prompt до 30 000 каждый.',
    `category: ${taskCategories.join(', ')} (или пустая строка).`,
    `status: ${Object.entries(stages).map(([key, label]) => `${key} — ${label}`).join(', ')}. По умолчанию planned.`,
    `priority: ${Object.entries(priorities).map(([key, label]) => `${key} — ${label}`).join(', ')}. По умолчанию normal.`,
    'Формат:', JSON.stringify([example], null, 2),
  ].join('\n');
}
