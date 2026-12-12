const assert = require('node:assert/strict');
const test = require('node:test');
const api = import('../fhub/task-import.mjs');

const context = {
  projects: [['p1', 'Лаунчер'], ['p2', 'Карты'], ['p3', 'Карты']],
  defaultProject: 'p1',
  assignees: (project) => project === 'p1' ? [['u1', 'Анна'], ['u2', 'Женя'], ['u3', 'Женя']] : [],
};

test('reads labelled text, multiline Markdown and every task field', async () => {
  const { parseTaskImport, validateImportedTask } = await api;
  const source = [
    '## Задача 1', '**Название:** Проверить сборку', 'Проект: Лаунчер',
    'Описание: Проверить версии.', 'Вторая строка.', 'Категория: Тестирование', 'Приоритет: Высокий',
    'Статус: На проверке', 'Исполнитель: Анна', 'Срок выполнения: 2028-02-29',
    'Критерии выполнения: Автотесты прошли.', '- Проверен отчёт.', 'Промпт для ИИ-разработчика: Проведи ревью.',
    '```text', '---', 'Название: Это фрагмент промпта', '```',
    '---', 'Название: Проверить релиз',
  ].join('\r\n');
  const results = parseTaskImport(source).map((row) => validateImportedTask(row, context));
  assert.equal(results.length, 2);
  assert.deepEqual(results[0].errors, {});
  assert.deepEqual(results[0].entry, {
    kind: 'task', project_id: 'p1', title: 'Проверить сборку',
    body: 'Категория: Тестирование\n\nПроверить версии.\nВторая строка.',
    attrs: { status: 'review', priority: 'high', assignee: 'u1', due: '2028-02-29',
      criteria: 'Автотесты прошли.\n- Проверен отчёт.',
      prompt: 'Проведи ревью.\n```text\n---\nНазвание: Это фрагмент промпта\n```' },
  });
  assert.equal(results[1].entry.project_id, 'p1');
  assert.equal(results[1].entry.attrs.status, 'planned');
  const noSeparator = parseTaskImport('Название: Первая\nОписание: A\nНазвание: Вторая');
  assert.equal(noSeparator.length, 2);
});

test('accepts a JSON object, array, wrapper and the example from the AI template', async () => {
  const { parseTaskImport, taskImportTemplate, validateImportedTask } = await api;
  const example = taskImportTemplate().split('Формат:\n')[1];
  assert.deepEqual(validateImportedTask(parseTaskImport(example)[0], context).errors, {});
  assert.equal(parseTaskImport('```json\n{"tasks":[{"Название":"Задача"}]}\n```')[0].values.title, 'Задача');
  assert.equal(parseTaskImport('{"title":"Test","body":"Description"}')[0].values.description, 'Description');
});

test('reports malformed input and rejects invalid types, date, priority, status, category and assignee', async () => {
  const { parseTaskImport, validateImportedTask } = await api;
  for (const bad of ['{', '[]', '   ', JSON.stringify(Array.from({ length: 31 }, () => ({})))]) {
    assert.throws(() => parseTaskImport(bad));
  }
  const task = parseTaskImport(JSON.stringify({
    title: 12, project: 'Лаунчер', priority: 'now', status: 'later', assignee: 'Женя',
    due: '2026-02-29', category: 'Другие', description: 'bad\0text', unknownField: 42,
  }))[0];
  const result = validateImportedTask(task, context);
  assert.deepEqual(Object.keys(result.errors).sort(), ['title','priority','status','assignee','due','category','description'].sort());
  assert.match(task.notes[0], /unknownField/);
  assert.ok(validateImportedTask(parseTaskImport('{"title":"A","project":"Карты"}')[0], context).errors.project);
  assert.ok(validateImportedTask(parseTaskImport('{"title":"A","project":"p2","assignee":"u1"}')[0], context).errors.assignee);
});

test('categories round-trip without sending an unsupported task attribute', async () => {
  const { taskBody, taskDescription } = await import('../fhub/task-category.mjs');
  assert.deepEqual(taskDescription(taskBody('Тестирование', 'Описание')), { category: 'Тестирование', description: 'Описание' });
  assert.deepEqual(taskDescription(taskBody('Тестирование', '')), { category: 'Тестирование', description: '' });
  assert.deepEqual(taskDescription('Категория: Внешняя\n\nДетали'), { category: '', description: 'Категория: Внешняя\n\nДетали' });
});

test('imports 1, 10 and 30 tasks with a single submission each', async () => {
  const { parseTaskImport, validateImportedTask, saveTaskImport } = await api;
  for (const count of [1, 10, 30]) {
    const source = JSON.stringify(Array.from({ length: count }, (_, i) => ({ title: `Задача ${i + 1}` })));
    const rows = parseTaskImport(source).map((row) => validateImportedTask(row, context));
    const saved = [];
    let snapshots = 0;
    await saveTaskImport(rows, {
      snapshot: async () => { snapshots += 1; return { entries: [] }; },
      save: async (entry) => saved.push(entry),
      canContinue: () => true,
      onResult: (_row, state) => assert.equal(state, 'saved'),
    });
    assert.equal(snapshots, 1);
    assert.deepEqual(saved, rows.map(({ entry }) => entry));
  }
});

test('skips duplicates within a project, stops on a lost response and checks actual tasks on retry', async () => {
  const { saveTaskImport } = await api;
  const rows = [['p1', ' Existing '], ['p2', 'existing'], ['p2', 'EXISTING'], ['p1', 'Next'], ['p1', 'Final']]
    .map(([project_id, title]) => ({ entry: { project_id, title, kind: 'task' } }));
  const entries = [{ kind: 'task', project_id: 'p1', title: 'existing', attrs: { archived: true } }];
  const reports = [];
  let active = true;
  let loseResponse = true;
  const client = {
    snapshot: async () => ({ entries }),
    save: async (entry) => {
      entries.push(entry);
      if (entry.title === 'Next' && loseResponse) throw new Error('Connection interrupted');
    },
    canContinue: () => active,
    onResult: (_row, state) => reports.push(state),
  };
  await saveTaskImport(rows, client);
  assert.deepEqual(reports, ['duplicate', 'saved', 'duplicate', 'failed']);
  loseResponse = false;
  active = false;
  await saveTaskImport(rows, client);
  assert.equal(reports.length, 4);
  active = true;
  await saveTaskImport(rows.slice(3), client);
  assert.deepEqual(reports.slice(4), ['duplicate', 'saved']);
  assert.equal(entries.length, 4);
});
