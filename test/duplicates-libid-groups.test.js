import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import {
  runDuplicateScan, previewAutoClean, autoCleanDuplicates, invalidateDuplicatesCache
} from '../src/inpx.js';

test('a lib_id+stem group of three differently titled books is one group and three books', async () => {
  initDb();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (9701, 'dlg-old', 'inpx', '/dlg-old', 1)").run();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (9702, 'dlg-new', 'inpx', '/dlg-new', 1)").run();
  for (const [id, title, author, sourceId] of [
    ['dlg-a', 'Lib Group Alpha', 'Alpha Author', 9701],
    ['dlg-b', 'Lib Group Beta', 'Beta Author', 9702],
    ['dlg-c', 'Lib Group Gamma', 'Gamma Author', 9702]
  ]) {
    db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
      VALUES (?, ?, ?, '', '', '', ?, ?, '', 0, ?, '', '', '', '', ?, 'fb2-100-200.zip', 1000, 'r1', 0, 'fb2', '2026-01-01', 'ru', '', 0, ?)`)
      .run(id, title, author, title.toLowerCase(), author.toLowerCase(), title.toLowerCase(), `${id}.fb2`, sourceId);
  }
  invalidateDuplicatesCache();
  runDuplicateScan();
  const preview = previewAutoClean();
  assert.deepEqual(preview, { totalBooks: 3, totalGroups: 1, willDelete: 2 });
  const result = await autoCleanDuplicates();
  assert.equal(result.totalDeleted, 2);
  assert.equal(result.groupsCleaned, 1);
});

test('single enabled source uses the cheap title+author summary and matches auto-clean', async () => {
  db.prepare('UPDATE sources SET enabled = 0 WHERE id IN (9701, 9702)').run();
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (9710, 'dlg-single', 'inpx', '/dlg-single', 1)").run();
  for (const id of ['dls-a', 'dls-b']) {
    db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
      VALUES (?, 'Single Source Dup', 'Same Author', '', '', '', 'single source dup', 'same author', '', 0,
        '', '', '', '', '', ?, 'single.zip', ?, ?, 0, 'fb2', '2026-01-01', 'ru', '', 0, 9710)`)
      .run(id, `${id}.fb2`, id === 'dls-a' ? 1000 : 900, id);
  }
  invalidateDuplicatesCache();
  runDuplicateScan();
  const preview = previewAutoClean();
  assert.deepEqual(preview, { totalBooks: 2, totalGroups: 1, willDelete: 1 });
  const result = await autoCleanDuplicates();
  assert.equal(result.totalDeleted, 1);
  assert.equal(result.groupsCleaned, 1);
});
