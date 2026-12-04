/**
 * Boot hygiene: an author row written by an old version (or restored from a DB created before the
 * `search_name` migration) may have NULL/empty `search_name`. The OPDS author navigation and the
 * alphabet index read that column, so backfill it once at boot.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, backfillAuthorSearchNames } from '../src/db.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

test('boot backfill restores authors.search_name for NULL/empty legacy rows', (t) => {
  initDb();
  t.after(() => stopQueryWorker());

  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('legacy author', 'Legacy Author', 'legacy author', NULL, 1)`).run();
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('empty author', 'Empty Author', 'empty author', '', 1)`).run();

  const before = db.prepare(`SELECT search_name FROM authors WHERE name = 'legacy author'`).get();
  assert.equal(before.search_name, null, 'the legacy row starts without search_name');

  const changed = backfillAuthorSearchNames();
  assert.ok(changed >= 2, `expected at least 2 backfilled rows, got ${changed}`);
  assert.equal(
    db.prepare(`SELECT search_name FROM authors WHERE name = 'legacy author'`).get().search_name,
    'legacy author',
    'NULL search_name is filled from LOWER(name)'
  );
  assert.equal(
    db.prepare(`SELECT search_name FROM authors WHERE name = 'empty author'`).get().search_name,
    'empty author',
    'empty search_name is filled from LOWER(name)'
  );
  assert.equal(backfillAuthorSearchNames(), 0, 'the backfill is idempotent');
});
