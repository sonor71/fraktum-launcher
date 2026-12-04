export const stages = { planned: 'Запланировано', working: 'В работе', review: 'На проверке', done: 'Выполнено' };
export const priorities = { low: 'Низкий', normal: 'Обычный', high: 'Высокий', urgent: 'Срочный' };
export const projectStatuses = { planning: 'Планирование', active: 'В разработке', paused: 'На паузе', archived: 'В архиве' };
export const publicationTypes = {
  update: 'Обновление', fix: 'Исправление ошибки', feature: 'Новая функция', proposal: 'Предложение',
  decision: 'Важное решение', issue: 'Известная проблема', upcoming: 'Предстоящее обновление',
};
export const roles = { owner: 'Владелец', admin: 'Администратор', developer: 'Разработчик', observer: 'Наблюдатель' };
export const documentCategories = [
  'Архитектура', 'Игровые механики', 'Технические задания', 'Правила разработки', 'Решения команды',
  'Известные проблемы', 'Инструкции', 'Будущие обновления', 'Выдержки из переписок с ИИ',
];
export const aiCategories = [
  'Разработка функционала', 'Исправление ошибок', 'Проектирование архитектуры', 'Создание интерфейсов',
  'Работа с базами данных', 'Анализ кода', 'Оптимизация', 'Тестирование', 'Создание документации',
];
export const events = {
  created: 'Создано', changed: 'Изменено', removed: 'Удалено', task_done: 'Задача выполнена',
  file_uploaded: 'Загружена версия', file_restored: 'Восстановлена версия',
};

export const date = (value) => value ? new Date(value).toLocaleString('ru-RU', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
}) : '—';

export function progress(items, completed) {
  return items.length ? Math.round(items.filter(completed).length * 100 / items.length) : null;
}

export function visibleTasks(entries, filters) {
  return entries.filter((entry) => entry.kind === 'task' &&
    (!filters.project || entry.project_id === filters.project) &&
    (!filters.member || entry.attrs.assignee === filters.member) &&
    (!filters.priority || entry.attrs.priority === filters.priority) &&
    (!filters.status || entry.attrs.status === filters.status));
}

export function online(member, now = Date.now()) {
  return Boolean(member.active && member.last_seen && now - Date.parse(member.last_seen) < 90000);
}

export function projectContext(project, entries) {
  const relevant = entries.filter((entry) => entry.project_id === project.id);
  const links = relevant.filter((entry) => entry.kind === 'github').map((entry) => `- ${entry.title} — ${entry.attrs.url}`);
  const tasks = relevant.filter((entry) => entry.kind === 'task').map((entry) =>
    `- ${entry.title} (${stages[entry.attrs.status]}, ${priorities[entry.attrs.priority]})${entry.attrs.due ? ` · ${entry.attrs.due}` : ''}\n  ${entry.body}${entry.attrs.criteria ? `\n  Критерии: ${entry.attrs.criteria}` : ''}`);
  const docs = relevant.filter((entry) => entry.kind === 'document').map((entry) => `### ${entry.title}\n${entry.body}`);
  const journal = relevant.filter((entry) => entry.kind === 'journal').sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 10).map((entry) => `- ${entry.title} — ${entry.body}`);
  return [
    `# ${project.title}`, `Версия: ${project.attrs.version || 'не задана'} · ${projectStatuses[project.attrs.status]}`, project.body,
    '## Репозитории', ...links, '## Задачи', ...tasks, '## Документация', ...docs, '## Последние публикации', ...journal,
  ].join('\n\n');
}
