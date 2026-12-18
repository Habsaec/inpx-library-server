import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, getSuppressedBooks } from '../src/db.js';
import { getDuplicateGroups, runDuplicateScan, invalidateDuplicatesCache } from '../src/inpx.js';

test('huge page values are clamped instead of throwing SQLITE_MISMATCH in admin duplicates/suppressed', () => {
  initDb();
  db.prepare("INSERT INTO suppressed_books(book_id, title, authors, reason) VALUES ('clamp-suppressed', 'Clamped Book', 'Clamp Author', 'user')").run();
  assert.doesNotThrow(() => getSuppressedBooks({ page: 1e21, pageSize: 50 }));
  const suppressed = getSuppressedBooks({ page: 1e21, pageSize: 50 });
  assert.deepEqual(suppressed.rows, []);

  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (9721, 'clamp-src', 'inpx', '/clamp-src', 1)").run();
  db.prepare(`INSERT INTO books (id, title, authors, title_sort, author_sort, deleted, source_id)
    VALUES ('clamp-1', 'Clamp Dup', 'Clamp Author', 'clamp dup', 'clamp author', 0, 9721)`).run();
  db.prepare(`INSERT INTO books (id, title, authors, title_sort, author_sort, deleted, source_id)
    VALUES ('clamp-2', 'Clamp Dup', 'Clamp Author', 'clamp dup', 'clamp author', 0, 9721)`).run();
  invalidateDuplicatesCache();
  runDuplicateScan();
  assert.doesNotThrow(() => getDuplicateGroups({ page: 1e21, pageSize: 50 }));
  const groups = getDuplicateGroups({ page: 1e21, pageSize: 50 });
  assert.deepEqual(groups.groups, []);
});
