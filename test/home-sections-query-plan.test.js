import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, ensureSchemaIndexes, setSetting, rebuildActiveBooksView } from '../src/db.js';
import { getLibrarySections } from '../src/inpx.js';

test('home newest pool walks idx_books_created_at19 and dedupes editions without a full-window GROUP BY', (t) => {
  initDb();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'home-plan', 'folder', '/', 1)").run();
  const insert = db.prepare(`
    INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort, title_search,
      authors_search, ext, lang, deleted, source_id, created_at, file_name)
    VALUES (?, ?, 'Author', '', '', '', ?, 'author', ?, 'author', 'fb2', 'ru', 0, 1, ?, ?)
  `);
  const seed = db.transaction(() => {
    for (let i = 0; i < 260; i += 1) {
      const stamp = `2026-01-01 00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
      const title = i < 205 ? 'Повторяющаяся работа' : `Другая книга ${i}`;
      const titleSort = i < 205 ? 'повторяющаяся работа' : `другая книга ${i}`;
      insert.run(`hp-${String(i).padStart(3, '0')}`, title, titleSort, titleSort, stamp, `hp-${i}.fb2`);
    }
  });
  seed();
  ensureSchemaIndexes({ sync: true });
  // Normal boot maintenance runs ANALYZE; the planner needs sqlite_stat1 to prefer the sort index.
  db.exec('ANALYZE');

  const prepared = t.mock.method(db, 'prepare');
  const sections = getLibrarySections();
  const finalSql = prepared.mock.calls
    .map((call) => String(call.arguments[0]))
    .find((sql) => sql.includes('AS workKey') && sql.includes('FROM active_books'));
  prepared.mock.restore();

  assert.equal(sections.newest.length, 56, '205 editions of one work plus 55 other works -> one row per work');
  assert.equal(new Set(sections.newest.map((book) => book.workKey)).size, 56);
  assert.ok(sections.newest.some((book) => book.id === 'hp-204'), 'newest edition represents the repeated work');
  assert.ok(!sections.newest.some((book) => book.id === 'hp-000'), 'other editions of the same work are skipped');

  assert.ok(finalSql, 'the home sections query must be prepared');
  assert.doesNotMatch(finalSql, /\bGROUP BY\b/i, 'no full-window GROUP BY (3.5 s temp B-tree on a 664k-row window)');
  assert.match(finalSql, /ORDER BY SUBSTR\(created_at, 1, 19\) DESC, id DESC/, 'walks rows in the created_at/id index order');

  const plan = db.prepare(`EXPLAIN QUERY PLAN ${finalSql}`).all(sections.cutoffStamp).map((row) => row.detail).join(' | ');
  assert.match(plan, /idx_books_created_at19/, 'the ORDER BY uses the created_at index instead of a TEMP B-TREE sort');
  assert.doesNotMatch(plan, /TEMP B-TREE/, 'no temporary sort/group B-tree for the home newest pool');
});

test('home newest pool keeps an indexed order when show_deleted_books includes INPX-deleted rows', async (t) => {
  initDb();
  const previous = db.prepare("SELECT value FROM settings WHERE key = 'show_deleted_books'").get()?.value ?? '';
  setSetting('show_deleted_books', '1');
  try {
    await rebuildActiveBooksView();
    const prepared = t.mock.method(db, 'prepare');
    const sections = getLibrarySections();
    const finalSql = prepared.mock.calls
      .map((call) => String(call.arguments[0]))
      .find((sql) => sql.includes('AS workKey') && sql.includes('FROM active_books'));
    prepared.mock.restore();
    assert.ok(finalSql);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${finalSql}`).all(sections.cutoffStamp).map((row) => row.detail).join(' | ');
    assert.doesNotMatch(plan, /TEMP B-TREE/, 'show_deleted_books must not force a full-window sort on the home warm-up');
  } finally {
    setSetting('show_deleted_books', previous);
    await rebuildActiveBooksView();
  }
});
