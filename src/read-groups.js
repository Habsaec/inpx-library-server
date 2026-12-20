import { formatAuthorLabel } from './genre-map.js';
import { getLocale, t } from './i18n.js';

export function groupReadBooks(books, mode = 'series') {
  const groups = new Map();
  const locale = getLocale();
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const calendar = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  for (const book of books) {
    const series = book.series?.trim() || '';
    const author = formatAuthorLabel(book.authors) || t('readGroup.unknown');
    const month = /^\d{4}-(0[1-9]|1[0-2])/.exec(book.readAt || '')?.[0] || '';
    const key = (mode === 'date' ? month : mode === 'author' ? author : series).toLowerCase();
    if (!groups.has(key)) {
      const title = mode === 'date' ? (month ? calendar.format(new Date(month + '-01')) : t('readGroup.undated'))
        : mode === 'author' ? author : series || t('readGroup.single');
      groups.set(key, { key, title, author: mode === 'series' && series ? author : '', books: [] });
    }
    const group = groups.get(key);
    if (group.author !== author) group.author = '';
    group.books.push(book);
  }
  const result = [...groups.values()];
  result.sort((a, b) => Number(!a.key) - Number(!b.key) ||
    (mode === 'date' ? b.key.localeCompare(a.key) : collator.compare(a.title, b.title)));
  for (const group of result) {
    group.books.sort((a, b) => mode === 'date' ? String(b.readAt || '').localeCompare(a.readAt || '') :
      collator.compare(a.series || '', b.series || '') ||
      collator.compare(String(a.seriesNo || ''), String(b.seriesNo || '')) ||
      collator.compare(a.title, b.title));
  }
  return result;
}
