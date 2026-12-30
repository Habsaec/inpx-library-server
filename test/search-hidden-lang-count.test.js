import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb,
  db,
  setSetting,
  getSetting,
  rebuildActiveBooksView,
  isActiveBooksProjectionFresh,
  ensureActiveBooksProjection,
  refreshCatalogBookCounts
} from '../src/db.js';
import { getSuggestions, searchCatalog } from '../src/inpx.js';

const TITLE = 'скрытаякнигаязык';
const RU_ID = 'hidden-lang-ru';
const EN_ID = 'hidden-lang-en';

function insertBook(id, lang, title = TITLE) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (
      ?, ?, '', '', '', '',
      ?, '',
      '', 0, ?, '', '',
      '', '', ?, 'a.zip', 1, ?, 0,
      'fb2', '', ?, '', 0, NULL
    )
  `).run(id, title, title, title, `${id}.fb2`, id, lang);
}

let prevExcluded = '';

before(async () => {
  initDb();
  db.prepare('DELETE FROM books WHERE id IN (?, ?)').run(RU_ID, EN_ID);
  insertBook(RU_ID, 'ru');
  insertBook(EN_ID, 'en');
  prevExcluded = getSetting('excluded_languages') || '';
  setSetting('excluded_languages', prevExcluded ? `${prevExcluded},en` : 'en');
  await rebuildActiveBooksView();
});

after(async () => {
  db.prepare('DELETE FROM books WHERE id IN (?, ?)').run(RU_ID, EN_ID);
  setSetting('excluded_languages', prevExcluded);
  await rebuildActiveBooksView();
});

test('search total skips books in excluded languages', () => {
  const ftsHits = Number(db.prepare(`
    SELECT COUNT(*) AS c FROM books_fts WHERE books_fts MATCH ?
  `).get(`"${TITLE}"`).c) || 0;
  assert.equal(ftsHits, 2);

  const result = searchCatalog({ query: TITLE, field: 'books', page: 1, pageSize: 24 });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, RU_ID);
  assert.equal(result.total, result.items.length);
});

test('prefix and FTS suggestions never link to an excluded language', () => {
  for (const q of [TITLE.slice(0, 3), TITLE]) {
    assert.deepEqual(getSuggestions(q).books.map(b => b.id), [RU_ID]);
    assert.deepEqual(getSuggestions(q, 5, 'books', ['en']).books, []);
  }
});

test('plain catalog uses the fresh visibility projection', () => {
  assert.equal(isActiveBooksProjectionFresh(), true);
  const result = searchCatalog({ query: '', field: 'books', page: 1, pageSize: 24 });
  assert.ok(result.items.some((book) => book.id === RU_ID));
  assert.ok(!result.items.some((book) => book.id === EN_ID));
});

test('plain catalog falls back to the dynamic view while the projection is dirty', () => {
  const id = 'projection-dirty-ru';
  insertBook(id, 'ru', 'projection dirty fallback');
  db.prepare('UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1').run();
  assert.equal(isActiveBooksProjectionFresh(), false);
  const result = searchCatalog({ query: '', field: 'books', page: 1, pageSize: 24 });
  assert.ok(result.items.some((book) => book.id === id));
  db.prepare('DELETE FROM books WHERE id = ?').run(id);
});

const visibleInProjection = (id) => Boolean(db.prepare('SELECT 1 FROM active_book_ids WHERE book_id = ?').get(id));

test('metadata and unchanged visibility values keep the projection fresh', async () => {
  await ensureActiveBooksProjection();
  db.prepare(`UPDATE books SET date = '2026-12-01', ext = 'epub', file_name = 'renamed.epub',
    imported_at = '2026-12-01', title = 'Updated metadata' WHERE id = ?`).run(RU_ID);
  assert.equal(isActiveBooksProjectionFresh(), true, 'metadata does not change catalog membership');
  db.prepare('UPDATE books SET id = id, deleted = deleted, lang = lang, source_id = source_id WHERE id = ?').run(RU_ID);
  assert.equal(isActiveBooksProjectionFresh(), true, 'unchanged values, including NULL, do not invalidate');
  assert.equal(visibleInProjection(RU_ID), true);
});

test('visibility changes update only the affected book and preserve a fresh projection', async () => {
  const generation = db.prepare('SELECT generation FROM active_books_projection_state WHERE id = 1').get().generation;
  for (const [column, hidden, visible] of [['lang', 'en', 'ru'], ['deleted', 1, 0]]) {
    db.prepare(`UPDATE books SET ${column} = ? WHERE id = ?`).run(hidden, RU_ID);
    assert.equal(isActiveBooksProjectionFresh(), true, `${column} is incremental`);
    assert.equal(visibleInProjection(RU_ID), false, `${column} hides the book`);
    db.prepare(`UPDATE books SET ${column} = ? WHERE id = ?`).run(visible, RU_ID);
    assert.equal(visibleInProjection(RU_ID), true, `${column} restores the book`);
  }
  const sourceId = Number(db.prepare("INSERT INTO sources(name, type, path, enabled) VALUES ('projection disabled', 'folder', 'projection-disabled', 0)").run().lastInsertRowid);
  db.prepare('UPDATE books SET source_id = ? WHERE id = ?').run(sourceId, RU_ID);
  assert.equal(isActiveBooksProjectionFresh(), true);
  assert.equal(visibleInProjection(RU_ID), false);
  db.prepare('UPDATE books SET source_id = NULL WHERE id = ?').run(RU_ID);
  assert.equal(visibleInProjection(RU_ID), true, 'NULL source remains visible');
  db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
  assert.equal(db.prepare('SELECT generation FROM active_books_projection_state WHERE id = 1').get().generation, generation, 'no rebuild was needed');
});

test('metadata writes during a rebuild do not discard an otherwise valid pass', async () => {
  db.prepare('UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1').run();
  await ensureActiveBooksProjection({ onProgress: () => {
    assert.equal(db.prepare('SELECT dirty FROM active_books_projection_state WHERE id = 1').get().dirty, 2);
    db.prepare('UPDATE books SET date = date WHERE id = ?').run(RU_ID);
    assert.equal(db.prepare('SELECT dirty FROM active_books_projection_state WHERE id = 1').get().dirty, 2);
  } });
  assert.equal(isActiveBooksProjectionFresh(), true);
});

test('changing a book id replaces only the projected id', async () => {
  const renamed = 'projection-renamed-id';
  try {
    db.prepare('UPDATE books SET id = ? WHERE id = ?').run(renamed, RU_ID);
    assert.equal(isActiveBooksProjectionFresh(), true);
    assert.equal(visibleInProjection(RU_ID), false);
    assert.equal(visibleInProjection(renamed), true);
  } finally {
    db.prepare('UPDATE books SET id = ? WHERE id = ?').run(RU_ID, renamed);
    await ensureActiveBooksProjection();
  }
});

test('refreshCatalogBookCounts never rebuilds the projection synchronously; ensure() republishes it', async () => {
  const id = 'projection-refresh-ru';
  insertBook(id, 'ru', 'projection refresh');
  db.prepare('UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1').run();
  assert.equal(isActiveBooksProjectionFresh(), false);
  const refreshing = refreshCatalogBookCounts();
  assert.equal(isActiveBooksProjectionFresh(), false, 'refresh does not rebuild the projection synchronously');
  await refreshing;
  // The debounced background job may finish while the counts worker is awaited.

  assert.equal(await ensureActiveBooksProjection(), true);
  assert.equal(isActiveBooksProjectionFresh(), true);
  assert.equal(visibleInProjection(id), true);
  assert.equal(visibleInProjection(EN_ID), false, 'excluded language stays hidden');
  db.prepare('DELETE FROM books WHERE id = ?').run(id);
  assert.equal(isActiveBooksProjectionFresh(), true);
  await ensureActiveBooksProjection();
  assert.equal(visibleInProjection(id), false);
});

test('a write that races with a rebuild is never published as fresh', async () => {
  const id = 'projection-race-ru';
  db.prepare('UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1').run();
  let raced = false;
  const rebuilding = ensureActiveBooksProjection({ onProgress: () => {
    if (raced) return;
    raced = true;
    insertBook(id, 'ru', 'projection race');
    assert.equal(isActiveBooksProjectionFresh(), false);
  } });
  assert.equal(await rebuilding, true, 'a follow-up pass picks the new book up');
  assert.equal(visibleInProjection(id), true);
  db.prepare('DELETE FROM books WHERE id = ?').run(id);
  await ensureActiveBooksProjection();
});
