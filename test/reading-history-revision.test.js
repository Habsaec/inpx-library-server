import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, createUser, getUserReaderActivitySyncMeta } from '../src/db.js';
import { recordReadingHistory, getReadingHistory } from '../src/inpx.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('recordReadingHistory bumps reading_history_rev so Android sees web/lite opens', async () => {
  initDb();
  const username = 'history_rev_user';
  createUser({ username, password: 'HistoryRev1!' });
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (1, 'history-rev-src', 'folder', '/tmp/history-rev', 1)").run();
  db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
    series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
    file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES ('history-rev-book', 'History Rev Book', 'Author', '', '', '', 'history rev', '', '', 0,
      'history rev', '', '', '', '', 'history-rev.fb2', 'a.zip', 100, 'history-rev', 0, 'fb2', '', 'ru', '', 0, 1)`).run();

  const before = getUserReaderActivitySyncMeta(username).readingHistoryRev;
  recordReadingHistory(username, 'history-rev-book');
  const afterFirst = getUserReaderActivitySyncMeta(username).readingHistoryRev;
  assert.notEqual(afterFirst, before, 'first open must advance reading_history_rev');
  assert.equal(getReadingHistory(username).length, 1);

  await sleep(10);
  recordReadingHistory(username, 'history-rev-book');
  const afterSecond = getUserReaderActivitySyncMeta(username).readingHistoryRev;
  assert.notEqual(afterSecond, afterFirst, 'each reopen must advance reading_history_rev');
  assert.equal(getReadingHistory(username)[0].openCount, 2);
});
