import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, ensureActiveBooksProjection, isActiveBooksProjectionFresh } from '../src/db.js';
import { searchCatalog, markLibraryDedupProjectionStale } from '../src/inpx.js';

before(() => { initDb(); });

test('small visible catalog drives pages and edition totals from the visible IDs', async t => {
  db.pragma('foreign_keys = OFF');
  const sourceId = Number(db.prepare("INSERT INTO sources(name, type, path, enabled) VALUES('browse-plan', 'folder', 'browse-plan-path', 1)").run().lastInsertRowid);
  const insert = db.prepare(`INSERT OR REPLACE INTO books(id, title, authors, lib_id, archive_name, file_name, ext, deleted, source_id, title_sort, author_sort, date, imported_at)
    VALUES(?, ?, 'A,B', ?, 'a.zip', ?, 'fb2', 0, ?, ?, 'a b', ?, ?)`);
  const ids = [];
  for (let i = 0; i < 40; i += 1) {
    const id = `bp${String(i).padStart(2, '0')}`;
    ids.push(id);
    insert.run(id, `Title ${39 - i}`, `l${i}`, `f${i}.fb2`, sourceId, `title ${String(39 - i).padStart(2, '0')}`, `2026-01-${String(1 + (i % 28)).padStart(2, '0')}`, `2026-02-${String(1 + (i % 28)).padStart(2, '0')} 10:00:00`);
  }
  db.pragma('foreign_keys = ON');
  try {
    await ensureActiveBooksProjection();
    assert.equal(isActiveBooksProjectionFresh(), true, 'the projection is built');
    const prepared = t.mock.method(db, 'prepare');
    const grouped = searchCatalog({ groupEditions: true, pageSize: 24 });
    assert.equal(grouped.total, 40);
    const queries = prepared.mock.calls.map(call => call.arguments[0])
      .filter(sql => sql.includes('active_book_ids visible CROSS JOIN books b'));
    assert.ok(queries.some(sql => sql.includes('COUNT(DISTINCT')));
    assert.ok(queries.some(sql => sql.includes('ORDER BY')));
    prepared.mock.restore();
    const orderBy = {
      title: 'b.title_sort ASC, b.title COLLATE NOCASE ASC, b.id DESC',
      recent: "COALESCE(NULLIF(b.date, ''), b.imported_at) DESC, b.imported_at DESC, b.id DESC"
    };
    for (const sort of ['title', 'recent']) {
      for (const page of [1, 2]) {
        const expected = db.prepare(`SELECT b.id FROM catalog_active_books b LEFT JOIN sources s ON s.id = b.source_id ORDER BY ${orderBy[sort]} LIMIT 24 OFFSET ?`)
          .all((page - 1) * 24).map((r) => r.id);
        const got = searchCatalog({ query: '', page, pageSize: 24, sort }).items.map((b) => b.id);
        assert.deepEqual(got, expected, `${sort} page ${page}`);
      }
    }
  } finally {
    db.pragma('foreign_keys = OFF');
    db.prepare("DELETE FROM books WHERE id LIKE 'bp%'").run();
    db.prepare("DELETE FROM sources WHERE path = 'browse-plan-path'").run();
    db.pragma('foreign_keys = ON');
  }
});

test('source disable keeps the small visible projection usable for browse', async t => {
  db.pragma('foreign_keys = OFF');
  const bigSource = Number(db.prepare("INSERT INTO sources(name, type, path, enabled) VALUES('browse-dirty-big', 'folder', 'browse-dirty-big', 1)").run().lastInsertRowid);
  const smallSource = Number(db.prepare("INSERT INTO sources(name, type, path, enabled) VALUES('browse-dirty-small', 'folder', 'browse-dirty-small', 1)").run().lastInsertRowid);
  const insert = db.prepare(`INSERT OR REPLACE INTO books(id, title, authors, lib_id, archive_name, file_name, ext, deleted, source_id, title_sort, author_sort, date, imported_at)
    VALUES(?, ?, 'A', ?, '', ?, 'fb2', 0, ?, ?, 'a', '2026-01-01', '2026-01-01 10:00:00')`);
  try {
    for (let i = 0; i < 600; i += 1) insert.run(`dirty-big-${i}`, `Big ${i}`, `l${i}`, `f${i}.fb2`, bigSource, `big ${String(i).padStart(3, '0')}`);
    for (let i = 0; i < 5; i += 1) insert.run(`dirty-small-${i}`, `Small ${4 - i}`, `s${i}`, `s${i}.fb2`, smallSource, `small ${String(4 - i)}`);
    await ensureActiveBooksProjection();
    assert.equal(isActiveBooksProjectionFresh(), true);
    db.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').run(bigSource);
    markLibraryDedupProjectionStale();
    assert.equal(isActiveBooksProjectionFresh(), true, 'source toggle updates the projection incrementally');

    const prepared = t.mock.method(db, 'prepare');
    const page = searchCatalog({ query: '', pageSize: 10, sort: 'title', groupEditions: true });
    assert.equal(page.total, 5);
    assert.deepEqual(page.items.map((b) => b.id), ['dirty-small-4', 'dirty-small-3', 'dirty-small-2', 'dirty-small-1', 'dirty-small-0']);
    const queries = prepared.mock.calls.map((call) => call.arguments[0])
      .filter((sql) => sql.includes('active_book_ids visible CROSS JOIN books b'));
    assert.ok(queries.some((sql) => sql.includes('COUNT(DISTINCT')));
    assert.ok(queries.some((sql) => sql.includes('ORDER BY')));
    prepared.mock.restore();
  } finally {
    db.pragma('foreign_keys = OFF');
    db.prepare("DELETE FROM books WHERE id LIKE 'dirty-%'").run();
    db.prepare("DELETE FROM sources WHERE path IN ('browse-dirty-big', 'browse-dirty-small')").run();
    db.pragma('foreign_keys = ON');
  }
});
