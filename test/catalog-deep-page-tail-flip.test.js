import test from 'node:test';
import assert from 'node:assert/strict';
import { db, initDb } from '../src/db.js';
import { searchCatalog } from '../src/inpx.js';

function seedBooks() {
  db.prepare(`
    INSERT INTO sources (id, name, type, path, enabled)
    VALUES (1, 'test-src', 'folder', '/tmp/test-src', 1)
    ON CONFLICT(id) DO UPDATE SET enabled = 1
  `).run();

  const insert = db.prepare(`
    INSERT OR REPLACE INTO books (
      id, source_id, title, authors, genres, series, series_no, ext, lang,
      lib_rate, title_sort, author_sort, series_sort, series_index, date, imported_at, deleted
    ) VALUES (?, 1, ?, ?, 'sf', '', '', 'fb2', 'ru', ?, ?, ?, '', 0, ?, ?, 0)
  `);

  // 25 distinct works + 3 duplicate editions so both groupEditions=false (28) and true (25) are non-multiple-of-4
  for (let i = 1; i <= 25; i += 1) {
    const pad = String(i).padStart(2, '0');
    const title = `Book ${pad}`;
    const author = `Author ${pad}`;
    const date = `2026-01-${pad}`;
    insert.run(`b-${pad}`, title, author, (i % 5) + 1, title.toLowerCase(), author.toLowerCase(), date, `${date}T10:00:00Z`);
  }
  for (const i of [3, 12, 22]) {
    const pad = String(i).padStart(2, '0');
    const title = `Book ${pad}`;
    const author = `Author ${pad}`;
    const date = `2026-01-${pad}`;
    insert.run(`b-${pad}-dup`, title, author, 1, title.toLowerCase(), author.toLowerCase(), date, `${date}T10:00:00Z`);
  }
}

test('second-half browse pages match full forward order for plain and grouped modes', () => {
  initDb();
  seedBooks();

  for (const groupEditions of [false, true]) {
    for (const sort of ['title', 'recent']) {
      const all = searchCatalog({ query: '', page: 1, pageSize: 100, sort, groupEditions });
      const total = all.total;
      const pageSize = 4;
      const totalPages = Math.ceil(total / pageSize);

      // Check every page in the second half (including penultimate and partial last page)
      for (let page = Math.floor(totalPages / 2) + 1; page <= totalPages; page += 1) {
        const res = searchCatalog({ query: '', page, pageSize, sort, groupEditions });
        const expected = all.items.slice((page - 1) * pageSize, page * pageSize).map((b) => b.id);
        assert.deepEqual(
          res.items.map((b) => b.id),
          expected,
          `mismatch at sort=${sort} groupEditions=${groupEditions} page=${page}`
        );
        assert.equal(res.total, total);
      }

      // Out-of-range page returns empty items
      const oob = searchCatalog({ query: '', page: totalPages + 2, pageSize, sort, groupEditions });
      assert.deepEqual(oob.items, []);
      assert.equal(oob.total, total);
    }
  }
});
