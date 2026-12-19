import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, isBooksFtsUsable } from '../src/db.js';
import { searchCatalog, searchBooks } from '../src/inpx.js';
import { createSortKey } from '../src/text-normalize.js';

test('fast FTS page does not drop active hits after 1600 deleted matches', () => {
  initDb();
  const sourceId = Number(db.prepare("INSERT INTO sources(name,type,path,enabled) VALUES('fts-partial-vis','folder','fts-partial-vis',1)").run().lastInsertRowid);
  const insert = db.prepare(`INSERT INTO books (
    id,title,authors,genres,series,series_no,title_sort,author_sort,series_sort,series_index,
    title_search,authors_search,series_search,genres_search,keywords_search,
    file_name,archive_name,size,lib_id,deleted,ext,date,lang,keywords,lib_rate,source_id,imported_at
  ) VALUES (?,?,'', '', '', '', ?, '', '', 0, ?, '', '', '', '', ?, 'fts.zip', 1, ?, ?, 'fb2', '2026-01-01', 'en', '', 0, ?, '2026-01-01 00:00:00')`);
  const add = (id, title, deleted) => {
    const search = createSortKey(title);
    insert.run(id, title, search, search, `${id}.fb2`, id, deleted ? 1 : 0, sourceId);
  };
  for (let i = 0; i < 1599; i += 1) add(`zdel-${String(i).padStart(4, '0')}`, 'uniqueterm', true);
  add('zact-first', `uniqueterm ${Array.from({ length: 20 }, (_, i) => `filler${i}`).join(' ')}`, false);
  add('zact-second', `uniqueterm ${Array.from({ length: 200 }, (_, i) => `other${i}`).join(' ')}`, false);
  db.exec("INSERT INTO books_fts(books_fts) VALUES('rebuild')");
  db.prepare("UPDATE meta SET value = '0' WHERE key = 'books_fts_dirty'").run();
  assert.equal(isBooksFtsUsable(), true);

  const direct = searchBooks({ query: 'uniqueterm', page: 1, pageSize: 24, field: 'all', sort: 'title', totalMode: 'exact' });
  assert.equal(direct.total, 2);
  assert.deepEqual(direct.items.map((book) => book.id).sort(), ['zact-first', 'zact-second']);

  const catalog = searchCatalog({ query: 'uniqueterm', page: 1, pageSize: 24, field: 'books', sort: 'title', totalMode: 'exact' });
  assert.equal(catalog.total, 2);
  assert.deepEqual(catalog.items.map((book) => book.id).sort(), ['zact-first', 'zact-second']);
});
