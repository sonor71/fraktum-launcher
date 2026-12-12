import { aiCategories } from './domain.mjs';

export const taskCategories = aiCategories;

const prefix = 'Категория: ';

export function taskDescription(value = '') {
  const end = value.indexOf('\n\n');
  const header = end >= 0 ? value.slice(0, end) : value;
  const category = header.startsWith(prefix) ? header.slice(prefix.length) : '';
  return taskCategories.includes(category)
    ? { category, description: end >= 0 ? value.slice(end + 2) : '' }
    : { category: '', description: value };
}

export function taskBody(category, description) {
  return category ? prefix + category + (description ? '\n\n' + description : '') : description;
}
