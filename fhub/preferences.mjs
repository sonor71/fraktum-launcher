const key = (account) => `fraktum.fhub.navigation.${account}`;

export function restoreNavigation(storage, account, sections, projects) {
  let saved;
  try { saved = JSON.parse(storage.getItem(key(account))); } catch { /* Local storage is optional. */ }
  return {
    section: sections.includes(saved?.section) ? saved.section : 'overview',
    projectId: projects.includes(saved?.projectId) ? saved.projectId : '',
  };
}

export function saveNavigation(storage, account, navigation) {
  try {
    storage.setItem(key(account), JSON.stringify({ section: navigation.section, projectId: navigation.projectId }));
  } catch { /* A restricted profile can still navigate. */ }
}

export function workspaceError(error) {
  const message = String(error?.message || error || '')
    .replace(/^Error invoking remote method '[^']+': (Error: )?/, '').trim();
  if (/timeout|timed? out|aborted|время ожидания/i.test(message)) {
    return 'FHub не ответил вовремя. Повторите запрос.';
  }
  if (/failed to fetch|fetch failed|networkerror|econn|enotfound|сервис входа FHub недоступен|unexpected token.*json/i.test(message)) {
    return 'Не удалось связаться с FHub. Проверьте подключение и повторите запрос.';
  }
  return message || 'Операцию выполнить не удалось. Повторите запрос.';
}
