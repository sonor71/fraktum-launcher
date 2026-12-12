import { date } from './domain.mjs';
import { badge, button, el, link, muted, pane, row, stack } from './ui.mjs';

export function tcgBuilds(hub, project) {
  const operation = (action, version) => hub.command('distribution', { project: project.id, action, version });
  function open() {
    const notice = el('p', { class: 'fh-muted', role: 'status' }, 'Загружаем закрытый каталог…');
    const result = stack();
    const refresh = button('Обновить список', () => void load());
    const launch = button('Запустить установленную сборку', async () => {
      launch.disabled = true;
      try { await operation('launch'); }
      catch (error) { notice.textContent = hub.errorText(error); }
      finally { launch.disabled = false; }
    });
    let busy = false;
    async function install(version) {
      if (busy) return;
      busy = true;
      const controls = [...result.querySelectorAll('button'), refresh, launch];
      for (const control of controls) control.disabled = true;
      notice.textContent = `Устанавливаем ${version}…`;
      try {
        await operation('install', version);
        notice.textContent = `Сборка ${version} установлена. Её можно запустить из этого окна.`;
      } catch (error) { notice.textContent = hub.errorText(error); }
      finally {
        busy = false;
        for (const control of controls) control.disabled = false;
      }
    }
    function runCard(data, heading) {
      return pane(heading, row(badge(data.result === 'success' ? 'Проверки прошли' : 'Проверки не прошли',
        data.result === 'success' ? 'online' : 'high'), data.branch, muted(date(data.builtAt))),
      el('code', null, data.sha), data.author && muted(data.author), data.title && el('p', null, data.title),
      row(link('GitHub Actions', data.url, true), data.version && button('Установить сборку', () => void install(data.version))));
    }
    async function load() {
      refresh.disabled = true;
      notice.textContent = 'Загружаем закрытый каталог…';
      try {
        const records = await operation('list');
        if (!result.isConnected) return;
        const passed = records.find(item => item.result === 'success');
        const failed = records.find(item => item.result === 'failure');
        result.replaceChildren(...[
          passed && runCard(passed, 'Последняя успешная сборка'),
          failed && runCard(failed, 'Последняя неудачная сборка'),
          ...records.filter(item => item !== passed && item.result === 'success')
            .map(item => runCard(item, item.version)),
        ].filter(Boolean));
        notice.textContent = records.length ? '' : 'Сборки для проекта пока не опубликованы.';
      } catch (error) {
        result.replaceChildren();
        notice.textContent = hub.errorText(error);
      } finally { refresh.disabled = false; }
    }
    hub.dialog('Сборки Fraktum TCG', stack(notice, row(refresh, launch), result), project.id);
    void load();
  }
  return pane('Сборки Fraktum TCG', muted('Результаты CI и установка проверенных сборок для команды проекта.'),
    button('Открыть сборки', open));
}
