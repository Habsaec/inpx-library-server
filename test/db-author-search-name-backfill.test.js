/**
 * Boot hygiene: an author row written by an old version (or restored from a DB created before the
 * `search_name` migration) may have NULL/empty `search_name`. The OPDS author navigation and the
 * alphabet index read that column, so backfill it once at boot.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, backfillCatalogSearchNames, deleteMeta } from '../src/db.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

test('boot backfill restores authors.search_name for NULL/empty legacy rows', (t) => {
  initDb();
  t.after(() => stopQueryWorker());

  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('legacy author', 'Legacy Author', 'legacy author', NULL, 1)`).run();
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('empty author', 'Empty Author', 'empty author', '', 1)`).run();
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('Пушкин, Александр', 'Пушкин Александр', 'пушкин александр', NULL, 1)`).run();
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('Шевченко, Тарас', 'Шевченко Тарас', 'шевченко тарас', '', 1)`).run();

  const before = db.prepare(`SELECT search_name FROM authors WHERE name = 'legacy author'`).get();
  assert.equal(before.search_name, null, 'the legacy row starts without search_name');

  const changed = backfillCatalogSearchNames();
  assert.ok(changed >= 2, `expected at least 2 backfilled rows, got ${changed}`);
  assert.equal(
    db.prepare(`SELECT search_name FROM authors WHERE name = 'legacy author'`).get().search_name,
    'legacy author',
    'NULL search_name is filled from the indexed sort key'
  );
  assert.equal(
    db.prepare(`SELECT search_name FROM authors WHERE name = 'empty author'`).get().search_name,
    'empty author',
    'empty search_name is filled from the indexed sort key'
  );
  /* SQLite's LOWER() folds ASCII only: the capital Cyrillic «П» stayed and the OPDS alphabet
     range (`п` … `п￿`) never matched the author. The JS sort key folds it. */
  assert.equal(
    db.prepare(`SELECT search_name FROM authors WHERE name = 'Пушкин, Александр'`).get().search_name,
    'пушкин александр',
    'Cyrillic search_name gets a lower-case key'
  );
  assert.equal(
    db.prepare(`SELECT search_name FROM authors WHERE name = 'Шевченко, Тарас'`).get().search_name,
    'шевченко тарас',
    'an empty Cyrillic search_name is rebuilt lower-case'
  );
  assert.equal(backfillCatalogSearchNames(), 0, 'the backfill is idempotent');

  /* The old SQL migration wrote LOWER('Пушкин') = 'Пушкин' (SQLite folds ASCII only). The one-time
     repair pass must rewrite such rows, not just the NULL ones. */
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('Миграция, Автор', 'Миграция Автор', 'Миграция Автор', 'Миграция Автор', 1)`).run();
  db.prepare(`INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES ('Ведьмак', 'Ведьмак', 'ведьмак', 'Ведьмак | «Грёзы»', 1)`).run();
  deleteMeta('catalog_search_name_sort_key_v2');
  assert.equal(backfillCatalogSearchNames(), 2, 'ASCII-only migration leftovers are rebuilt');
  assert.equal(
    db.prepare(`SELECT search_name FROM authors WHERE name = 'Миграция, Автор'`).get().search_name,
    'миграция автор',
    'a capital Cyrillic search_name is replaced with the lower-case sort key'
  );
  assert.equal(db.prepare(`SELECT search_name FROM series_catalog
    WHERE search_name >= 'в' AND search_name < 'в￿'`).get()?.search_name, 'ведьмак | грезы');
  assert.equal(backfillCatalogSearchNames(), 0);
});
