import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { normalizeAdhocBookRequestIds, resolveAdhocBookIdsFromClientList } from '../src/routes/download.js';

test('batch download id list deduplicates canonical and legacy U+FFFD spellings of the same scoped book', () => {
  initDb();
  db.exec('DELETE FROM books');
  db.exec('DELETE FROM sources WHERE id = 7');
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (7, 'adhoc-dedupe', 'folder', '/tmp/adhoc-dedupe', 1)").run();
  const canonical = '7:legacy\u0000main.inp\u0000book\u0000fb2';
  const legacy = canonical.replace(/\u0000/g, '\uFFFD');
  db.prepare("INSERT INTO books (id, title, deleted, source_id, ext) VALUES (?, 'Adhoc', 0, 7, 'fb2')").run(canonical);
  assert.deepEqual(resolveAdhocBookIdsFromClientList([canonical, legacy]), [canonical]);
  assert.equal(normalizeAdhocBookRequestIds([canonical, legacy, canonical, ` ${legacy} `]).length, 1, 'all duplicate spellings collapse before any book lookup');
  assert.deepEqual(resolveAdhocBookIdsFromClientList(Array(1500).fill(canonical)), [canonical]);
});
