export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && !key.startsWith('aria')) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

export const button = (label, action, primary = false, options = {}) =>
  el('button', { type: 'button', class: primary ? 'fh-button primary' : 'fh-button', onclick: action, ...options }, label);
export const muted = (value) => el('p', { class: 'fh-muted' }, value);
export const label = (title, control) => el('label', { class: 'fh-label' }, el('span', null, title), control);
export const field = (value = '', options = {}) => el('input', { value, ...options });
export const area = (value = '', options = {}) => el('textarea', { value, rows: 4, ...options });

export function select(options, selected = '', attrs = {}) {
  const selectElement = el('select', attrs, options.map(([value, name]) => el('option', { value }, name)));
  selectElement.value = selected;
  return selectElement;
}

export const badge = (text, tone = '') => el('span', { class: `fh-badge ${tone}` }, text);
export const row = (...children) => el('div', { class: 'fh-row' }, children);
export const pane = (title, ...children) => el('section', { class: 'fh-pane' }, el('h3', null, title), children);
export const stack = (...children) => el('div', { class: 'fh-stack' }, children);

export function simpleList(items, render, empty = 'Пока записей нет') {
  return items.length ? el('ul', { class: 'fh-list' }, items.map((item) => el('li', null, render(item)))) : muted(empty);
}

export function githubRepositoryUrl(value) {
  // Repository links use the same owner/name format as the stored GitHub entry.
  return typeof value === 'string' && /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/?$/i.test(value)
    && !/\/\.{1,2}\/?$/.test(value) ? new URL(value).href : null;
}

export function githubActions(entry, copy, text = entry.title) {
  const url = githubRepositoryUrl(entry.attrs.url);
  return [link(text, url, true), url && button('Копировать ссылку', () => copy(url), false, {
    'aria-label': `Копировать ссылку на ${entry.title}`,
  })];
}

export function link(text, value, github = false) {
  try {
    const target = new URL(value);
    if (target.protocol === 'https:' && !target.username && !target.password && (!github || target.hostname === 'github.com')) {
      return el('a', { href: target.href, target: '_blank', rel: 'noopener noreferrer' }, text);
    }
  } catch { /* Invalid addresses are displayed as text only. */ }
  return el('span', null, text);
}

export function meter(percent) {
  return percent === null ? muted('Нет задач для расчёта') :
    row(el('progress', { max: 100, value: percent, 'aria-label': 'Прогресс' }), el('span', null, `${percent}%`));
}

// Render content as DOM nodes. HTML and external embeds in documents stay inert.
export function markdown(source) {
  const view = el('div', { class: 'fh-markdown' });
  let code = null;
  let list = null;
  let paragraph = [];
  function inline(text) {
    return text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https:\/\/[^\s)]+\))/g).map((part) => {
      if (part.startsWith('`') && part.endsWith('`')) return el('code', null, part.slice(1, -1));
      if (part.startsWith('**') && part.endsWith('**')) return el('strong', null, part.slice(2, -2));
      const match = part.match(/^\[([^\]]+)\]\((https:\/\/[^\s)]+)\)$/);
      return match ? link(match[1], match[2]) : part;
    });
  }
  function flush() {
    if (paragraph.length) view.append(el('p', null, inline(paragraph.join(' '))));
    paragraph = [];
  }
  for (const line of String(source || '').split(/\r?\n/)) {
    if (line.startsWith('```')) {
      flush();
      if (code) view.append(el('pre', null, code.join('\n')));
      code = code ? null : [];
      list = null;
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)/);
    const item = line.match(/^\s*([-*+]|\d+\.)\s+(.+)/);
    if (item) {
      flush();
      const type = /\d/.test(item[1]) ? 'ol' : 'ul';
      if (list?.localName !== type) {
        list = el(type);
        view.append(list);
      }
      list.append(el('li', null, inline(item[2])));
      continue;
    }
    list = null;
    if (heading) {
      flush();
      view.append(el(`h${Math.min(heading[1].length + 1, 6)}`, null, inline(heading[2])));
    } else if (line.startsWith('> ')) {
      flush();
      view.append(el('blockquote', null, inline(line.slice(2))));
    } else if (line.trim()) paragraph.push(line);
    else flush();
  }
  if (code) view.append(el('pre', null, code.join('\n')));
  flush();
  return view;
}
