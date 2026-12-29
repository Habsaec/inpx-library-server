import { db, isActiveBooksProjectionFresh } from './db.js';

// Use the indexer's normalized keys. A missing author/title is not an identity.
// author_sort is the first author only: keep different co-author lists apart.
export function editionKey(alias) {
  return `CASE WHEN COALESCE(${alias}.title_sort,'') = '' OR COALESCE(${alias}.author_sort,'') = ''
    THEN json_array(${alias}.id)
    ELSE json_array(${alias}.title_sort, ${alias}.author_sort,
      CASE WHEN instr(rtrim(${alias}.authors, ':'), ':') > 0 THEN ${alias}.authors END) END`;
}

// Keep the outer browse scan ordered by its original index; probe the author/title index.
export function editionLeader(projected, where) {
  const from = projected ? 'books d CROSS JOIN active_book_ids vis ON vis.book_id = d.id' : 'active_books d';
  const filters = where.replace(/^WHERE /, ' AND ').replace(/\bb\./g, 'd.');
  return `NOT EXISTS (SELECT 1 FROM ${from}
    WHERE d.author_sort IS b.author_sort AND d.title_sort = b.title_sort AND d.id < b.id AND ${editionKey('d')} = ${editionKey('b')} ${filters})`;
}

export function attachEditionCounts(items) {
  if (!items.length) return;
  const projected = isActiveBooksProjectionFresh();
  const counts = db.prepare(`
    SELECT b.id, COUNT(*) AS n FROM json_each(?) j
    CROSS JOIN books b ON b.id = j.value
    CROSS JOIN ${projected ? 'books' : 'active_books'} d ON d.author_sort IS b.author_sort AND d.title_sort = b.title_sort AND ${editionKey('d')} = ${editionKey('b')}
    ${projected ? 'CROSS JOIN active_book_ids vis ON vis.book_id = d.id' : ''}
    GROUP BY b.id HAVING COUNT(*) > 1`).all(JSON.stringify(items.map(item => item.id)));
  const byId = new Map(counts.map(row => [row.id, row.n]));
  for (const book of items) if (byId.has(book.id)) book.editionCount = byId.get(book.id);
}

export function bookEditions(id) {
  const rows = db.prepare(`
    SELECT d.id, d.ext, d.lang, d.date, d.size, d.series, d.series_no AS seriesNo
    FROM books b CROSS JOIN active_books d ON d.author_sort IS b.author_sort AND d.title_sort = b.title_sort AND ${editionKey('d')} = ${editionKey('b')}
    WHERE b.id = ?
    ORDER BY d.date DESC, d.id`).all(id);
  return rows.length > 1 ? rows : [];
}
