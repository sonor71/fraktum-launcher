import { openCommsMessage } from './comms-view.mjs';
import { date } from './domain.mjs';
import { area, badge, button, el, field, label, muted, row, select, simpleList, stack } from './ui.mjs';

const kinds = {
  project: 'Проекты', task: 'Задачи', file: 'Файлы', document: 'Документы',
  journal: 'Публикации', memory: 'Память проектов', message: 'Сообщения', prompt: 'Промты', member: 'Участники',
};
const notifications = {
  task_assigned: 'Вам назначена задача',
  task_due: 'Изменился срок задачи',
  task_status: 'Изменился статус задачи',
  task_comment: 'Новый комментарий к задаче',
  mention: 'Вас упомянули',
  file_version: 'Новая версия файла',
  decision: 'Опубликовано важное решение',
  project_invite: 'Вас пригласили в проект',
  access_changed: 'Ваши права доступа изменились',
};

export function searchDialog(hub) {
  const input = field('', { type: 'search', maxLength: 120, placeholder: 'Найти по названию или тексту', autofocus: true });
  const result = el('div', { class: 'fh-stack', 'aria-live': 'polite' }, muted('Введите хотя бы два символа'));
  let timer;
  let revision = 0;
  input.addEventListener('input', () => {
    const current = ++revision;
    const query = input.value.trim();
    clearTimeout(timer);
    result.replaceChildren(muted(query.length < 2 ? 'Введите хотя бы два символа' : 'Ищем…'));
    if (query.length < 2) return;
    timer = setTimeout(async () => {
      try {
        const matches = await hub.command('search', query);
        if (!result.isConnected || revision !== current) return;
        result.replaceChildren(...Object.entries(kinds).flatMap(([kind, name]) => {
          const items = matches.filter((item) => item.kind === kind);
          return items.length ? [el('section', { class: 'fh-stack' }, el('h3', null, name),
            simpleList(items, (item) => row(button(item.title, () => hub.run(async()=>{
              if(item.kind==='message')return openCommsMessage(hub,item);
              if(item.kind!=='memory')return hub.open(item.id,item.kind);
              const memory=await hub.command('memoryRecord',item.id);
              if(!memory)throw new Error('Запись удалена или доступ изменился');
              hub.go('ai',memory.project_id);
              hub.dialog(memory.title,stack(muted(memory.category),el('pre',{class:'fh-int-preview'},memory.body)),memory.project_id);
            }), false,
              { class: 'fh-entry-link' }), item.project_id && muted(hub.project(item.project_id)?.title))))] : [];
        }));
        if (!matches.length) result.append(muted('Ничего не найдено'));
      } catch (error) {
        if (result.isConnected && revision === current) result.replaceChildren(muted(hub.errorText(error)));
      }
    }, 400);
  });
  hub.dialog('Поиск по FHub', stack(label('Поисковый запрос', input), result), '');
  input.focus();
}

export function notificationDialog(hub) {
  const root = el('div', { class: 'fh-stack', 'data-fhub-refresh': '' });
  const mark = async (target) => {
    await hub.command('readNotification', target);
    await hub.refresh();
  };
  const filters=select([['all','Все события'],['unread','Непрочитанные'],...Object.entries(notifications)],'all');
  filters.addEventListener('change',()=>render());
  function render() {
    root.replaceChildren(row(filters,
      badge(`Непрочитанные · ${hub.data.unread || 0}`),
      button('Прочитать все', () => hub.run(() => mark(null)), false, { disabled: !hub.data.unread }),
    ), simpleList((hub.data.notifications || []).filter((item)=>filters.value==='all'||
      (filters.value==='unread'?!item.read_at:item.kind===filters.value)), (item) => {
      const entry = hub.data.entries.find((record) => record.id === item.entry_id);
      return stack(row(el('strong', null, notifications[item.kind] || 'Событие FHub'),
        !item.read_at && badge('Новое', 'online'), muted(date(item.created_at))),
      entry && muted(entry.title), row(
        entry && button('Открыть', () => hub.run(async () => {
          if (!item.read_at) await mark(item.id);
          await hub.open(entry.id, entry.kind);
        })),
        !item.read_at && button('Отметить прочитанным', () => hub.run(() => mark(item.id))),
      ));
    }, 'Новых событий пока нет'));
  }
  render();
  root.addEventListener('fhub:refresh', render);
  hub.dialog('Уведомления', root, '');
}

export function mentionPicker(hub, project, input, initial = []) {
  const members = select([], '', { 'aria-label': 'Упомянуть участника' });
  const chips = el('div', { class: 'fh-row' });
  const values = new Set(initial);
  function refresh() {
    members.replaceChildren(el('option', { value: '' }, 'Выбрать участника'), ...hub.data.members
      .filter((person) => person.active && !values.has(person.id) &&
        (['owner', 'admin'].includes(person.role) || hub.hasGrant(person.id, project())))
      .map((person) => el('option', { value: person.id }, person.name)));
    chips.replaceChildren(...Array.from(values, (id) => button(`@${hub.memberName(id)} ×`, () => {
      values.delete(id);
      refresh();
    }, false, { title: 'Убрать упоминание' })));
  }
  refresh();
  input.addEventListener('input', () => {
    if (/@$/.test(input.value.slice(0, input.selectionStart))) refresh();
  });
  return { values, refresh, node: stack(row(members, button('@ Добавить', () => {
    const id = members.value;
    if (!id || values.size >= 30) return;
    values.add(id);
    const start = input.selectionStart;
    const replaceAt = input.value[start - 1] === '@' ? start - 1 : start;
    const prefix = replaceAt > 0 && !/\s/.test(input.value[replaceAt - 1]) ? ' ' : '';
    input.setRangeText(`${prefix}@${hub.memberName(id)} `, replaceAt, input.selectionEnd, 'end');
    refresh();
    input.focus();
  })), chips) };
}

const secretLine = /(?:^|[^\p{L}\p{N}])(?:password|passwd|passphrase|secret|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|service[_ -]?role|client[_ -]?secret|authorization|парол[ья]|секрет|токен|приватн\w*\s+ключ)["']?\s*[:=]/iu;
export function redactContext(source) {
  return String(source || '')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, '[закрытый ключ скрыт]')
    .split('\n').map((line) => secretLine.test(line) ? '[строка с учётными данными скрыта]' : line
      .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [скрыто]')
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[JWT скрыт]')
      .replace(/\b(?:sb_secret_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{12,}/g, '[ключ скрыт]')
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[скрыто]@')
      .replace(/([?&](?:token|key|password|signature|access_token|x-amz-signature)=)[^\s&#)]+/gi, '$1[скрыто]'))
    .join('\n');
}

const contextFields = {
  project: 'Описание проекта', task: 'Описание задачи', subtasks: 'Подзадачи', criteria: 'Критерии выполнения',
  issues: 'Известные ошибки', documents: 'Связанные документы', files: 'Выбранные версии файлов',
  github: 'GitHub и связанные изменения',
  changes: 'Последние связанные изменения', model: 'Модель и уровень рассуждений',
};
const budgets = { short: 450, normal: 1400, full: 4000 };

export function taskContext(input, include, volume) {
  const limit = budgets[volume] || budgets.normal;
  return redactContext([
    `# ${input.task.title}`,
    ...Object.entries(contextFields).filter(([key]) => include.has(key) && input[key] && key !== 'task')
      .map(([key, title]) => `## ${title}\n${redactContext(input[key]).slice(0, limit)}`),
    ...(include.has('task') ? [`## Описание задачи\n${redactContext(input.task.body).slice(0, limit)}`] : []),
  ].join('\n\n'));
}

export function codexDialog(hub, task) {
  const project = hub.project(task.project_id);
  const relatedDocuments = hub.entries('document', task.project_id).filter((entry) => (task.attrs.documents || []).includes(entry.id));
  const sources = hub.entries('file', task.project_id).filter((entry) => entry.attrs.current_version);
  const fileControls = sources.map((entry) => {
    const file = field('', { type: 'checkbox', checked: (task.attrs.attachments || []).includes(entry.attrs.current_version) });
    return { entry, file };
  });
  const chosen = Object.entries(contextFields).map(([key, title]) => ({
    key, title, check: field('', { type: 'checkbox', checked: !['files','github'].includes(key) }),
  }));
  const volume = select([['short','Краткий'],['normal','Стандартный'],['full','Подробный']], 'normal');
  const preview = area('', { readOnly: true, rows: 15 });
  const state = { history: [], fileText: new Map(), github: '', githubFiles: new Map() };
  const model = hub.entries('model').find((entry) => entry.title === task.attrs.model);
  function generate() {
    const include = new Set(chosen.filter((item) => item.check.checked).map((item) => item.key));
    preview.value = taskContext({
      task, project: project ? `${project.title}\n${project.body}` : '',
      subtasks: (task.attrs.subtasks || []).map((item) => `- [${item.done ? 'x' : ' '}] ${item.text}`).join('\n'),
      criteria: task.attrs.criteria,
      issues: hub.entries('journal', task.project_id).filter((entry) => entry.attrs.type === 'issue')
        .slice(0, 10).map((entry) => `- ${entry.title} · ${entry.body}`).join('\n'),
      documents: relatedDocuments.map((entry) => `### ${entry.title}\n${entry.body}`).join('\n'),
      files: fileControls.filter((item) => item.file.checked)
        .map(({ entry }) => {
          const version = entry.attrs.current_version;
          const source = state.fileText.get(version);
          return `- ${entry.title} · версия FHub ${version}${source ? `\n${source}` : ''}`;
        }).join('\n'),
      github: [state.github, ...state.githubFiles.values()].filter(Boolean).join('\n\n'),
      changes: state.history.slice(0, 10).map((event) => `- ${date(event.created_at)} · ${event.detail.title} · редакция ${event.detail.revision}`).join('\n'),
      model: [task.attrs.model, task.attrs.reasoning || model?.attrs.reasoning].filter(Boolean).join(' · '),
    }, include, volume.value);
  }
  const status = muted('Загружаем историю задачи…');
  const github = el('div', { class: 'fh-stack' });
  const enableGitHub = chosen.find((item) => item.key === 'github').check;
  let requestNo = 0;
  async function loadGitHub() {
    const current = ++requestNo;
    state.github = '';
    state.githubFiles.clear();
    generate();
    if (!enableGitHub.checked) { github.replaceChildren(); return; }
    github.replaceChildren(muted('Проверяем право на связанные записи GitHub…'));
    const req = (op, params = {}) => hub.command('github', { op, project: task.project_id, ...params });
    try {
      const records = await req('taskLinks', { task: task.id });
      if (!github.isConnected || current !== requestNo) return;
      const lines = records.map((entry) => `- ${entry.repository.name} · ${entry.kind} ${entry.target || entry.repository.url}`);
      const firstBranch = records.find((entry) => entry.kind === 'branch');
      if (firstBranch) {
        try {
          const commits = await req('history', { repository: firstBranch.repository_id, ref: firstBranch.target });
          lines.push(...commits.slice(0, 4).map((commit) =>
            `- ${commit.sha.slice(0,8)} · ${commit.message.split('\n')[0]}`));
        } catch { /* The branch can disappear between requests. */ }
      }
      if (!github.isConnected || current !== requestNo) return;
      state.github = redactContext(lines.join('\n'));
      const linkedFiles = records.filter((entry) => entry.kind === 'file').slice(0, 20);
      github.replaceChildren(simpleList(linkedFiles, (entry) => {
        const input = field('', { type: 'checkbox' });
        input.addEventListener('change', () => hub.run(async () => {
          if (!input.checked) { state.githubFiles.delete(entry.id); generate(); return; }
          if (/(?:^|\.)env(?:\.|$)|\.(?:pem|pfx|p12|key)$|(?:^|[-_./])(?:credentials|secrets)(?:[-_./]|$)/i.test(entry.target)) {
            input.checked = false;
            throw new Error('Файлы с учётными данными исключены из контекста');
          }
          const file = await req('file', { repository: entry.repository_id, path: entry.target, ref: entry.revision });
          if (!input.checked || !input.isConnected || current !== requestNo) return;
          const source = file.preview?.text;
          if (!source) { input.checked = false; throw new Error('Для этого файла доступна только ссылка'); }
          state.githubFiles.set(entry.id, redactContext(`### ${entry.target}\n${source}`).slice(0, 4000));
          generate();
        }));
        return el('label', { class: 'fh-check' }, input, `Добавить текст · ${entry.target}`);
      }, 'Связанных файлов для выбора нет'));
      generate();
    } catch (error) {
      if (github.isConnected && current === requestNo) github.replaceChildren(muted(hub.errorText(error)));
    }
  }
  enableGitHub.addEventListener('change', () => void loadGitHub());
  const scope = stack(
    label('Объём', volume),
    el('div', { class: 'fh-form-grid' }, chosen.map(({ check, title }) => el('label', { class: 'fh-check' }, check, title))),
    el('details', null, el('summary', null, 'Выбрать версии файлов'), simpleList(fileControls,
      ({ entry, file }) => el('label', { class: 'fh-check' }, file, entry.title), 'Доступных файлов нет')),
    github, status, label('Предпросмотр контекста', preview),
    row(button('Копировать контекст', () => hub.copy(preview.value), true)),
  );
  scope.addEventListener('change', generate);
  for (const { entry, file } of fileControls) {
    const load = async () => {
      const version = entry.attrs.current_version;
      if (!file.checked || state.fileText.has(version)) return;
      if (/(?:^|\.)env(?:\.|$)|\.(?:pem|pfx|p12|key)$|(?:^|[-_.])(?:credentials|secrets)(?:[-_.]|$)/i.test(entry.title)) {
        state.fileText.set(version, '[содержимое файла учётных данных скрыто]');
        generate();
        return;
      }
      const response = await hub.command('preview', version);
      if (!scope.isConnected) return;
      state.fileText.set(version, redactContext(response?.text || '').slice(0, 4000));
      generate();
    };
    file.addEventListener('change', () => hub.run(load));
    if (file.checked) queueMicrotask(() => hub.run(load));
  }
  hub.dialog('Контекст для Codex', scope, task.project_id);
  generate();
  void hub.command('history', task.id).then((history) => {
    state.history = history;
    status.remove();
    generate();
  }, (error) => { status.textContent = hub.errorText(error); });
}

export function saveCodexResult(hub, task) {
  const input = area('', { maxLength: 30000, required: true, rows: 8 });
  hub.form('Результат Codex', el('form', { class: 'fh-form' }, label('Текст результата', input),
    muted('Результат появится в задаче и журнале разработки.')), () => {
    const original = input.value.trim();
    if (!original) throw new Error('Вставьте результат Codex');
    if (original !== redactContext(original)) throw new Error('Удалите учётные данные из текста перед сохранением');
    return hub.command('codexResult', { task: task.id, result: original });
  }, 'Сохранить в задачу и журнал', task.project_id);
}
