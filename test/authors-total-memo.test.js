import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { listAuthors, markLibraryDedupProjectionStale } from '../src/inpx.js';
import { PAGE_CACHE_TTL_MS } from '../src/constants.js';

before(() => { initDb(); });

let authorSeq = 0;
function insertAuthor(sortName, count = 1) {
  authorSeq += 1;
  db.prepare(`
    INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, ?)
  `).run(`memo-author-${authorSeq}`, `Memo Author ${authorSeq}`, sortName, `${sortName} memo ${authorSeq}`, count);
}

test('authors total memo is invalidated by a catalog change', () => {
  insertAuthor('catalyst');
  assert.equal(listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: 'ca' }).total, 1);

  insertAuthor('canon');
  markLibraryDedupProjectionStale();

  assert.equal(
    listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: 'ca' }).total,
    2,
    'clearRuntimeQueryCaches must drop stale author totals so the new author is counted'
  );
});

test('authors total memo does not slide its TTL on cache hits', (t) => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  insertAuthor('delta');
  assert.equal(listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: 'de' }).total, 1);

  insertAuthor('demeter');
  now += Math.floor(PAGE_CACHE_TTL_MS * 0.75);
  assert.equal(listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: 'de' }).total, 1,
    'a hit inside the TTL still serves the memoized total');

  now += Math.floor(PAGE_CACHE_TTL_MS * 0.5);
  assert.equal(listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: 'de' }).total, 2,
    'the TTL counts from the original calculation; hits must not extend it forever');
});

test('authors total memo is bounded and evicts the least recently used letter', (t) => {
  const prepared = t.mock.method(db, 'prepare');
  const countQueries = () => prepared.mock.calls.filter((call) => {
    const sql = String(call.arguments[0]);
    return sql.includes('SELECT COUNT(*) AS count FROM authors a') && !sql.includes('book_authors');
  }).length;

  listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: 'qa' });
  const afterFirst = countQueries();
  listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: 'qa' });
  assert.equal(countQueries(), afterFirst, 'a repeated letter is served from the memo');

  for (let i = 0; i < 300; i += 1) {
    listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: `z${i}` });
  }
  assert.ok(countQueries() > afterFirst + 250, 'the test populated many distinct memo keys');

  listAuthors({ page: 1, pageSize: 10, sort: 'name', letter: 'qa' });
  assert.ok(countQueries() > afterFirst + 300, 'the oldest letter was evicted, so qa is counted again instead of growing without bound');
  prepared.mock.restore();
});
