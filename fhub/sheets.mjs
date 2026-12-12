import { button, el, field, label, muted, row, select, stack } from './ui.mjs';

const prefix = 'fraktum.fhub.sheets.';
const limit = 30;

export function googleSheetUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    if (url.origin !== 'https://docs.google.com' || url.username || url.password) return null;
    const match = url.pathname.match(/^\/spreadsheets\/d\/([\w-]{15,180})(?:\/(?:edit|view|preview|copy))?\/?$/);
    if (!match) return null;
    const gid = url.hash.match(/^#gid=(\d{1,20})$/)?.[1] || url.searchParams.get('gid');
    return `https://docs.google.com/spreadsheets/d/${match[1]}/edit${/^\d{1,20}$/.test(gid || '') ? '#gid=' + gid : ''}`;
  } catch { return null; }
}

function read(account) {
  try {
    const saved = JSON.parse(localStorage.getItem(prefix + account));
    return Array.isArray(saved) ? saved.slice(0, limit).filter(sheet =>
      sheet && typeof sheet.id === 'string' && typeof sheet.title === 'string' && typeof sheet.project === 'string' && googleSheetUrl(sheet.url)) : [];
  } catch { return []; }
}

export function sheets(hub) {
  const account = hub.member.id;
  const accessible = () => hub.projects();
  const records = read(account);
  const items = records.filter((sheet) => (!sheet.project || hub.project(sheet.project)) &&
    (!hub.projectId || !sheet.project || sheet.project === hub.projectId));

  function save(next) {
    if (hub.member?.id !== account) throw new Error('Войдите в FHub заново');
    localStorage.setItem(prefix + account, JSON.stringify(next));
    hub.closeDialog();
    hub.render();
    hub.toast('Список таблиц обновлён');
  }

  function edit(existing) {
    const name = field(existing?.title || '', { required: true, maxLength: 100, placeholder: 'Например, баланс карт' });
    const address = field(existing?.url || '', { type: 'url', required: true, maxLength: 650, placeholder: 'https://docs.google.com/spreadsheets/d/…' });
    const project = select([['', 'Без проекта'], ...accessible().map((entry) => [entry.id, entry.title])],
      existing?.project || hub.projectId, { 'aria-label': 'Проект таблицы' });
    const error = el('p', { class: 'fh-form-error', role: 'alert', hidden: true });
    const form = el('form', { class: 'fh-form' }, label('Название', name), label('Ссылка на Google Sheets', address),
      label('Проект', project), error, row(el('button', { type: 'submit', class: 'fh-button primary' }, 'Сохранить'),
        button('Отмена', () => hub.closeDialog())));
    address.addEventListener('input', () => { error.hidden = true; address.removeAttribute('aria-invalid'); });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const url = googleSheetUrl(address.value);
      if (!url || !name.value.trim()) {
        error.textContent = url ? 'Введите название таблицы.' : 'Вставьте прямую HTTPS-ссылку на таблицу Google.';
        error.hidden = false;
        if (!url) address.setAttribute('aria-invalid', 'true');
        (url ? name : address).focus();
        return;
      }
      void hub.run(() => {
        if (project.value && !hub.project(project.value)) throw new Error('Проект недоступен');
        const latest = read(account);
        if (!existing && latest.length >= limit) throw new Error(`Можно сохранить до ${limit} таблиц`);
        if (latest.some(sheet => sheet.id !== existing?.id && sheet.url === url && sheet.project === project.value)) {
          throw new Error('Эта ссылка уже добавлена в выбранный список');
        }
        const item = { id: existing?.id || crypto.randomUUID(), title: name.value.trim(), url, project: project.value };
        save(existing ? latest.map(sheet => sheet.id === item.id ? item : sheet) : [...latest, item]);
      });
    });
    hub.dialog(existing ? 'Редактировать ссылку' : 'Добавить Google Sheets', form, project.value);
  }

  function remove(sheet) {
    hub.dialog('Удалить ссылку', stack(muted(`Убрать «${sheet.title}» из локального списка?`),
      row(button('Удалить ссылку', () => hub.run(() => save(read(account).filter(item => item.id !== sheet.id))), true),
        button('Отмена', () => hub.closeDialog()))), sheet.project);
  }

  return stack(el('header', { class: 'fh-heading' }, el('h2', null, 'Таблицы'), button('Добавить таблицу', () => edit(), true)),
    muted('Ссылки сохраняются в этом профиле лаунчера. Таблицы открываются в браузере с правами вашего аккаунта Google.'),
    items.length ? el('div', { class: 'fh-columns fh-sheets-list' }, items.map((sheet) =>
      el('article', { class: 'fh-pane fh-sheet' }, el('div', { class: 'fh-sheet-icon', 'aria-hidden': 'true' }, '▦'),
        stack(el('h3', null, sheet.title), muted(hub.project(sheet.project)?.title || 'Без проекта')),
        row(el('a', { class: 'fh-button primary fh-external', href: googleSheetUrl(sheet.url), target: '_blank', rel: 'noopener noreferrer' },
          'Открыть в Google Sheets ↗'),
        button('Изменить', () => edit(sheet)), button('Удалить ссылку', () => remove(sheet))))))
      : el('div', { class: 'fh-empty' }, 'Сохранённых таблиц для этого вида нет. Добавьте ссылку на таблицу с картами или данными проекта.'));
}
