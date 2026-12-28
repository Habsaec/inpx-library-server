import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  initDb,
  db,
  createUser,
  setUserHideRead,
  ensureSchemaIndexes,
  setMeta,
  CATALOG_LANG_KIND
} from '../src/db.js';
import {
  getRecentArrivals,
  getLibraryView,
  searchCatalog,
  listAuthors,
  listSeries,
  listAuthorsByLanguage,
  listSeriesByLanguage,
  getBooksByFacet,
  getDistinctFormats,
  markLibraryDedupProjectionStale
} from '../src/inpx.js';
import {
  buildFormatFilterSql,
  buildYearFilterSql,
  buildMinRateFilterSql,
  registerDistinctFormatsProvider
} from '../src/inpx-filters.js';
import {
  getCachedPageData,
  clearPageDataCache,
  invalidateUserLibraryViewCaches
} from '../src/services/cache.js';
import {
  getRecommendedLibraryView,
  getRecommendedLibraryViewAsync
} from '../src/services/recommendations.js';
import { registerReaderRoutes } from '../src/routes/reader.js';

const GENRE_DRIVEN_NARROWING_RE = /lib_rate|active_books\.date|active_books\.ext|book_series/;

test('Phase 1A (a): surgical position save preserves other users recent memo and recommendations until markedRead/unmarkedRead', async (t) => {
  initDb();
  clearPageDataCache();
  db.exec('DELETE FROM read_books');
  db.exec('DELETE FROM reading_positions');
  db.exec('DELETE FROM reading_history');
  db.exec('DELETE FROM book_series');
  db.exec('DELETE FROM book_authors');
  db.exec('DELETE FROM books');
  db.exec('DELETE FROM sources');

  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'pos-cache-src', 'folder', '/', 1)").run();
  const insertBook = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (?, ?, 'Author', 'sf', '', '', ?, 'author', '', 0, ?, 'author', '', 'sf', '', ?, 'a.zip', 100, ?, 0, 'fb2', '2026-03-01', 'ru', '', 4, 1, ?)
  `);
  insertBook.run('pos-b1', 'Pos Book 1', 'pos book 1', 'pos book 1', 'pos-b1.fb2', 'pos-b1', '2026-03-20 10:00:00');
  insertBook.run('pos-b2', 'Pos Book 2', 'pos book 2', 'pos book 2', 'pos-b2.fb2', 'pos-b2', '2026-03-19 10:00:00');
  insertBook.run('pos-b3', 'Pos Book 3', 'pos book 3', 'pos book 3', 'pos-b3.fb2', 'pos-b3', '2026-03-18 10:00:00');
  markLibraryDedupProjectionStale();

  const alice = 'perf_pos_alice';
  const bob = 'perf_pos_bob';
  for (const u of [alice, bob]) {
    if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(u)) {
      createUser({ username: u, password: 'PerfPosPass1!' });
    }
    setUserHideRead(u, true);
  }

  // Warm recent arrivals memos for alice, bob, and shared (no hideReadUser)
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: alice }).total, 3);
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: bob }).total, 3);
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent' }).total, 3);

  // Warm recommendations cache for alice
  await getRecommendedLibraryViewAsync({ username: alice });
  assert.equal(getRecommendedLibraryView({ username: alice }).computing, false, 'recommendations should be warm before position save');

  // Seed pageDataCache entries
  const homeKey = `home:userSnap:${alice}`;
  const continueKey = `library:continue:${alice}:t::l:::sort:recent::p1:s24`;
  const favKey = `favorites:${alice}:books:title:p1`;
  const readKey = `library:read:${alice}:t::l:::sort:recent::p1:s24`;
  const aliceRecentPageKey = `library:recent:grouped:sort:recent::f:x:r:${alice}:page:1:size:24`;
  const bobRecentPageKey = `library:recent:grouped:sort:recent::f:x:r:${bob}:page:1:size:24`;
  for (const key of [homeKey, continueKey, favKey, readKey, aliceRecentPageKey, bobRecentPageKey]) {
    getCachedPageData(key, () => 'warm');
  }

  // Mount reader routes
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { username: alice, role: 'user' }; next(); });
  registerReaderRoutes(app);
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const prepared = t.mock.method(db, 'prepare');
  const countSqlMatching = (re) => prepared.mock.calls.filter((c) => re.test(String(c.arguments[0]))).length;
  const cutoffScans = () => countSqlMatching(/SELECT MAX\(SUBSTR\(created_at, 1, 19\)\)/);
  const recentTotalScans = () => countSqlMatching(/SELECT COUNT\(DISTINCT[\s\S]*FROM active_books b/);

  // 1) Routine position save (progress = 40%, markedRead=false, unmarkedRead=false)
  const r1 = await fetch(`${base}/api/books/pos-b1/position`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ position: 'epubcfi(/6/4)', progress: 40, fraction: 0.4, positionVersion: 4, baseRevision: 0 })
  });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.ok, true);
  assert.equal(j1.markedRead, false);
  assert.equal(j1.unmarkedRead, false);

  // Home snapshot and continue-reading ARE invalidated
  assert.equal(getCachedPageData(homeKey, () => 'rebuilt'), 'rebuilt', 'home snapshot must invalidate on progress update');
  assert.equal(getCachedPageData(continueKey, () => 'rebuilt'), 'rebuilt', 'continue-reading cache must invalidate on progress update');
  // Favorites, read list, recent page caches, and recommendations stay warm
  assert.equal(getCachedPageData(favKey, () => 'rebuilt'), 'warm', 'favorites cache must not invalidate on routine progress');
  assert.equal(getCachedPageData(readKey, () => 'rebuilt'), 'warm', 'read cache must not invalidate on routine progress');
  assert.equal(getCachedPageData(aliceRecentPageKey, () => 'rebuilt'), 'warm', 'recent page cache must not invalidate on routine progress');
  assert.equal(getCachedPageData(bobRecentPageKey, () => 'rebuilt'), 'warm', 'other user recent page cache must stay warm');
  assert.equal(getRecommendedLibraryView({ username: alice }).computing, false, 'recommendations must not invalidate on routine progress');

  // Recent cutoff memo + totals for all users remain warm (0 new SQL counts / cutoff scans)
  const cutoffsBeforeRoutine = cutoffScans();
  const totalsBeforeRoutine = recentTotalScans();
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: alice }).total, 3);
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: bob }).total, 3);
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent' }).total, 3);
  assert.equal(cutoffScans(), cutoffsBeforeRoutine, 'routine progress save must not wipe _recentCutoffMemo bounds');
  assert.equal(recentTotalScans(), totalsBeforeRoutine, 'routine progress save must not wipe _recentCutoffMemo.totals');

  // 2) Completion position save (progress = 100% -> markedRead = true)
  const r2 = await fetch(`${base}/api/books/pos-b1/position`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ position: 'epubcfi(/6/99)', progress: 100, fraction: 1, positionVersion: 4, baseRevision: j1.revision })
  });
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.markedRead, true);
  assert.equal(j2.unmarkedRead, false);

  // Alice's full user caches & recommendations ARE invalidated
  assert.equal(getCachedPageData(favKey, () => 'rebuilt'), 'rebuilt', 'markedRead must invalidate favorites');
  assert.equal(getCachedPageData(readKey, () => 'rebuilt'), 'rebuilt', 'markedRead must invalidate read list');
  assert.equal(getCachedPageData(aliceRecentPageKey, () => 'rebuilt'), 'rebuilt', 'markedRead must invalidate alice hide-read recent page');
  assert.equal(getCachedPageData(bobRecentPageKey, () => 'rebuilt'), 'warm', 'markedRead for alice must not invalidate bob recent page');
  assert.equal(getRecommendedLibraryView({ username: alice }).computing, true, 'markedRead must invalidate alice recommendations');

  // Alice's hide-read recent total recomputes to 2, while cutoff bounds, bob, and shared totals remain memoized!
  const cutoffsBeforeMark = cutoffScans();
  const totalsBeforeMark = recentTotalScans();
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: bob }).total, 3);
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent' }).total, 3);
  assert.equal(cutoffScans(), cutoffsBeforeMark, 'user-scoped invalidation must preserve _recentCutoffMemo bounds');
  assert.equal(recentTotalScans(), totalsBeforeMark, 'user-scoped invalidation must preserve bob and shared recent totals');

  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: alice }).total, 2);
  assert.equal(recentTotalScans(), totalsBeforeMark + 1, 'only alice hide-read recent total should be recomputed');

  // 3) Unmark read (progress = 20% -> unmarkedRead = true)
  const r3 = await fetch(`${base}/api/books/pos-b1/position`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ position: 'epubcfi(/6/2)', progress: 20, fraction: 0.2, positionVersion: 4, baseRevision: j2.revision })
  });
  assert.equal(r3.status, 200);
  const j3 = await r3.json();
  assert.equal(j3.markedRead, false);
  assert.equal(j3.unmarkedRead, true);

  const totalsBeforeUnmark = recentTotalScans();
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: bob }).total, 3);
  assert.equal(recentTotalScans(), totalsBeforeUnmark, 'unmarkedRead for alice must not evict bob recent total');
  assert.equal(getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: alice }).total, 3);
  assert.equal(recentTotalScans(), totalsBeforeUnmark + 1, 'unmarkedRead for alice recomputes alice total back to 3');

  // 4) Username matching a language code (e.g. 'ru') must not evict shared lang='ru' recent totals
  getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', lang: 'ru' });
  const totalsBeforeRu = recentTotalScans();
  invalidateUserLibraryViewCaches('ru');
  getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', lang: 'ru' });
  assert.equal(recentTotalScans(), totalsBeforeRu, 'non-hideRead recent totals must not be evicted when username matches a language param');
});

test('Phase 1A (b): getLibraryView(read, { type: series }) uses idx_book_series_series_id and handles multi-series + volume collapse', async (t) => {
  initDb();
  db.exec('DELETE FROM read_books');
  db.exec('DELETE FROM book_series');
  db.exec('DELETE FROM books');
  db.exec('DELETE FROM series_catalog');
  db.exec('DELETE FROM sources');

  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'read-series-src', 'folder', '/', 1)").run();
  const insSeries = db.prepare(`
    INSERT INTO series_catalog (id, name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insSeries.run(1, 'alpha series', 'Alpha Series', 'alpha series', 'alpha series', 3);
  insSeries.run(2, 'beta series', 'Beta Series', 'beta series', 'beta series', 2);
  insSeries.run(3, 'multi secondary', 'Multi Secondary', 'multi secondary', 'multi secondary', 1);
  insSeries.run(4, 'zeta series', 'Zeta Series', 'zeta series', 'zeta series', 1);

  const insBook = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'Author', 'sf', ?, ?, ?, 'author', ?, ?, '', '', '', '', '', ?, 'a.zip', 100, ?, ?, 'fb2', '2026-01-01', 'ru', '', 4, 1)
  `);
  // alpha series: vol 1 has 2 editions (fb2 + epub), vol 2 has 1 edition -> 3 active books, 2 volumes
  insBook.run('rs-a1-fb2', 'Alpha One', 'alpha series', '1', 'alpha one', 'alpha series', 1, 'rs-a1.fb2', 'rs-a1-fb2', 0);
  insBook.run('rs-a1-epub', 'Alpha One', 'alpha series', '1', 'alpha one', 'alpha series', 1, 'rs-a1.epub', 'rs-a1-epub', 0);
  insBook.run('rs-a2', 'Alpha Two', 'alpha series', '2', 'alpha two', 'alpha series', 2, 'rs-a2.fb2', 'rs-a2', 0);
  // beta series: 2 books, only 1 read -> NOT completed
  insBook.run('rs-b1', 'Beta One', 'beta series', '1', 'beta one', 'beta series', 1, 'rs-b1.fb2', 'rs-b1', 0);
  insBook.run('rs-b2', 'Beta Two', 'beta series', '2', 'beta two', 'beta series', 2, 'rs-b2.fb2', 'rs-b2', 0);
  // zeta series: 1 active book + 1 soft-deleted unread book -> completed with bookCount = 1
  insBook.run('rs-z1', 'Zeta One', 'zeta series', '1', 'zeta one', 'zeta series', 1, 'rs-z1.fb2', 'rs-z1', 0);
  insBook.run('rs-z2-del', 'Zeta Deleted', 'zeta series', '2', 'zeta deleted', 'zeta series', 2, 'rs-z2.fb2', 'rs-z2-del', 1);

  const link = db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)');
  link.run('rs-a1-fb2', 1, '1');
  link.run('rs-a1-epub', 1, '1');
  link.run('rs-a2', 1, '2');
  link.run('rs-b1', 2, '1');
  link.run('rs-b2', 2, '2');
  // Multi-series link: rs-a2's books.series is 'alpha series', NOT 'multi secondary'
  link.run('rs-a2', 3, '1');
  link.run('rs-z1', 4, '1');
  link.run('rs-z2-del', 4, '2');

  ensureSchemaIndexes({ sync: true });
  db.exec('ANALYZE');

  const user = 'perf_read_series_user';
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(user)) {
    createUser({ username: user, password: 'PerfReadSeries1!' });
  }
  const mark = db.prepare('INSERT INTO read_books (username, book_id) VALUES (?, ?)');
  mark.run(user, 'rs-a1-fb2'); // only one edition of vol 1
  mark.run(user, 'rs-a2');     // completes both alpha series and multi secondary
  mark.run(user, 'rs-b1');     // partial beta series
  mark.run(user, 'rs-z1');     // completes active books of zeta series

  // Reset cached prepared statements so we can capture the exact SQLs prepared by getLibraryView
  markLibraryDedupProjectionStale();
  const prepared = t.mock.method(db, 'prepare');

  const all = getLibraryView('read', { username: user, type: 'series', page: 1, pageSize: 24 });
  assert.equal(all.itemType, 'series');
  assert.equal(all.total, 3);
  assert.deepEqual(all.items, [
    { name: 'alpha series', bookCount: 3 },
    { name: 'multi secondary', bookCount: 1 },
    { name: 'zeta series', bookCount: 1 }
  ]);

  // Pagination check
  const page2 = getLibraryView('read', { username: user, type: 'series', page: 2, pageSize: 1 });
  assert.equal(page2.total, 3);
  assert.deepEqual(page2.items, [{ name: 'multi secondary', bookCount: 1 }]);

  assert.deepEqual(await getLibraryView('read', {
    username: user, type: 'series', page: 2, pageSize: 1
  }, { background: true }), page2);

  // Verify EXPLAIN QUERY PLAN for both _stmtReadSeriesCount and _stmtReadSeriesItems
  const readSeriesSqls = prepared.mock.calls
    .map((c) => String(c.arguments[0]))
    .filter((sql) => sql.includes('completed_series'));
  assert.equal(readSeriesSqls.length, 2, 'should prepare count and items statements for read series');

  const countSql = readSeriesSqls.find((sql) => sql.includes('SELECT COUNT(*) AS count'));
  const itemsSql = readSeriesSqls.find((sql) => sql.includes('LIMIT ? OFFSET ?'));
  assert.ok(countSql, 'count SQL captured');
  assert.ok(itemsSql, 'items SQL captured');

  const countPlan = db.prepare(`EXPLAIN QUERY PLAN ${countSql}`).all(user, user).map((r) => r.detail).join(' | ');
  const itemsPlan = db.prepare(`EXPLAIN QUERY PLAN ${itemsSql}`).all(user, user, 24, 0).map((r) => r.detail).join(' | ');
  for (const [label, plan] of [['count', countPlan], ['items', itemsPlan]]) {
    assert.match(plan, /idx_book_series_series_id/, `${label} query must use idx_book_series_series_id (got: ${plan})`);
    assert.doesNotMatch(plan, /SCAN books\b|SCAN ab\b|SCAN b\b/, `${label} query must not full-scan books (got: ${plan})`);
  }
});

test('Phase 1A (c): sargable filters match GENRE_DRIVEN_NARROWING_RE, use indexes, and return exact results', (t) => {
  initDb();
  db.exec('DELETE FROM book_series');
  db.exec('DELETE FROM book_authors');
  db.exec('DELETE FROM book_genres');
  db.exec('DELETE FROM catalog_lang_counts');
  db.exec('DELETE FROM books');
  db.exec('DELETE FROM authors');
  db.exec('DELETE FROM series_catalog');
  db.exec('DELETE FROM sources');

  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'sarg-src', 'folder', '/', 1)").run();
  const insBook = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'Author', '', '', '', ?, 'author', '', 0, '', '', '', '', '', ?, 'a.zip', 100, ?, 0, ?, ?, ?, '', ?, 1)
  `);
  // Seed enough filler rows so SQLite's cost model prefers B-tree indexes after ANALYZE
  const seed = db.transaction(() => {
    insBook.run('s-2023', 'Alpha 2023', 'alpha 2023', 's-2023.fb2', 's-2023', 'fb2', '2023-12-31', 'ru', 3);
    insBook.run('s-2024-fb2', 'Beta 2024', 'beta 2024', 's-2024.fb2', 's-2024-fb2', 'fb2', '2024-01-01', 'ru', 5);
    insBook.run('s-2024-FB2', 'Beta Upper', 'beta upper', 's-2024-u.FB2', 's-2024-FB2', 'FB2', '2024-12-31', 'ru', 4);
    insBook.run('s-2024-epub', 'Gamma 2024', 'gamma 2024', 's-2024.epub', 's-2024-epub', 'epub', '2024', 'en', null);
    insBook.run('s-2025', 'Delta 2025', 'delta 2025', 's-2025.pdf', 's-2025', 'pdf', '2025-01-01', '', 2);
    for (let i = 0; i < 300; i += 1) {
      const yr = 2000 + (i % 20);
      insBook.run(`filler-${i}`, `ZZFiller ${i}`, `zzfiller ${i}`, `f-${i}.txt`, `filler-${i}`, 'txt', `${yr}-05-10`, 'de', i % 3);
    }
  });
  seed();

  // Clear persisted catalog_distinct_exts so getDistinctFormats reads freshly seeded formats
  setMeta('catalog_distinct_exts', '');
  markLibraryDedupProjectionStale();
  ensureSchemaIndexes({ sync: true });
  db.exec('ANALYZE');

  const distinctFormats = getDistinctFormats();
  assert.ok(distinctFormats.includes('fb2') && distinctFormats.includes('FB2'));

  // 1) Year filter
  const yearFilter = buildYearFilterSql(2024);
  assert.ok(yearFilter);
  assert.match(yearFilter.where, GENRE_DRIVEN_NARROWING_RE, 'year filter must still match GENRE_DRIVEN_NARROWING_RE');
  assert.deepEqual(yearFilter.params, ['2024', '2025']);
  const yearPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM books active_books WHERE deleted = 0 AND ${yearFilter.where}`)
    .all(...yearFilter.params).map((r) => r.detail).join(' | ');
  assert.match(yearPlan, /idx_books_date10/, `year filter should use idx_books_date10 (got: ${yearPlan})`);
  const yearRes = searchCatalog({ query: '', year: 2024, page: 1, pageSize: 24, sort: 'title' });
  assert.deepEqual(yearRes.items.map((b) => b.id).sort(), ['s-2024-FB2', 's-2024-epub', 's-2024-fb2']);

  // 2) MinRate filter
  const rateFilter = buildMinRateFilterSql(4);
  assert.ok(rateFilter);
  assert.match(rateFilter.where, GENRE_DRIVEN_NARROWING_RE, 'minRate filter must still match GENRE_DRIVEN_NARROWING_RE');
  assert.equal(rateFilter.where, 'active_books.lib_rate >= ?');
  const ratePlan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM books active_books WHERE deleted = 0 AND ${rateFilter.where}`)
    .all(...rateFilter.params).map((r) => r.detail).join(' | ');
  assert.match(ratePlan, /idx_books_rating/, `minRate filter should use idx_books_rating (got: ${ratePlan})`);
  const rateRes = searchCatalog({ query: '', minRate: 4, page: 1, pageSize: 24, sort: 'rating' });
  assert.deepEqual(rateRes.items.map((b) => b.id), ['s-2024-fb2', 's-2024-FB2']);

  // 3) Format filter: multi-case expansion, single-case equality, and safe fallback
  const fb2Filter = buildFormatFilterSql('fb2');
  assert.ok(fb2Filter);
  assert.match(fb2Filter.where, GENRE_DRIVEN_NARROWING_RE, 'format filter must still match GENRE_DRIVEN_NARROWING_RE');
  assert.match(fb2Filter.where, /^active_books\.ext IN \(\?, \?\)$/);
  assert.deepEqual([...fb2Filter.params].sort(), ['FB2', 'fb2']);
  const fb2Plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM books active_books WHERE deleted = 0 AND ${fb2Filter.where}`)
    .all(...fb2Filter.params).map((r) => r.detail).join(' | ');
  assert.match(fb2Plan, /idx_books_(?:deleted_)?ext/, `multi-case format filter should use ext index (got: ${fb2Plan})`);
  const fb2Res = searchCatalog({ query: '', format: 'fb2', page: 1, pageSize: 24, sort: 'title' });
  assert.deepEqual(fb2Res.items.map((b) => b.id).sort(), ['s-2023', 's-2024-FB2', 's-2024-fb2']);

  const epubFilter = buildFormatFilterSql('EPUB');
  assert.equal(epubFilter.where, 'active_books.ext = ?');
  assert.deepEqual(epubFilter.params, ['epub']);
  const epubPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM books active_books WHERE deleted = 0 AND ${epubFilter.where}`)
    .all(...epubFilter.params).map((r) => r.detail).join(' | ');
  assert.match(epubPlan, /idx_books_(?:deleted_)?ext/, `single-case format filter should use ext index (got: ${epubPlan})`);

  // Fallback when format is not in cached distinct list
  const missingFilter = buildFormatFilterSql('djvu');
  assert.equal(missingFilter.where, 'LOWER(active_books.ext) = ?');
  assert.deepEqual(missingFilter.params, ['djvu']);
  assert.match(missingFilter.where, GENRE_DRIVEN_NARROWING_RE);

  // Fallback when provider throws or is unregistered
  registerDistinctFormatsProvider(() => { throw new Error('boom'); });
  try {
    const errFallback = buildFormatFilterSql('fb2');
    assert.equal(errFallback.where, 'LOWER(active_books.ext) = ?');
  } finally {
    registerDistinctFormatsProvider(getDistinctFormats);
  }

  // 4) Letter filters: catalog browse, authors, series
  const preparedBrowse = t.mock.method(db, 'prepare');
  const letterBooks = searchCatalog({ query: '', letter: 'be', page: 1, pageSize: 24, sort: 'title' });
  assert.deepEqual(letterBooks.items.map((b) => b.id).sort(), ['s-2024-FB2', 's-2024-fb2']);
  const browseLetterSql = preparedBrowse.mock.calls
    .map((c) => String(c.arguments[0]))
    .find((sql) => sql.includes('b.title_sort >= ? AND b.title_sort < ?') && sql.includes('LIMIT ? OFFSET ?'));
  assert.ok(browseLetterSql, 'browseWhere letter filter must use sargable >= AND < range on b.title_sort');
  const browseLetterPlan = db.prepare(`EXPLAIN QUERY PLAN ${browseLetterSql}`).all('be', 'bf', 24, 0).map((r) => r.detail).join(' | ');
  assert.match(browseLetterPlan, /idx_books_title_(?:nocase_id|sort)/, `browse letter filter should use title index (got: ${browseLetterPlan})`);
  preparedBrowse.mock.restore();

  const insAuthor = db.prepare('INSERT INTO authors (id, name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, ?, ?)');
  const insSeries = db.prepare('INSERT INTO series_catalog (id, name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, ?, ?)');
  const seedEntities = db.transaction(() => {
    insAuthor.run(1, 'пушкин, александр', 'Пушкин Александр', 'пушкин александр', 'пушкин александр', 5);
    insAuthor.run(2, 'пелевин, виктор', 'Пелевин Виктор', 'пелевин виктор', 'пелевин виктор', 3);
    insSeries.run(1, 'ведьмак', 'Ведьмак', 'ведьмак', 'ведьмак', 8);
    insSeries.run(2, 'волкодав', 'Волкодав', 'волкодав', 'волкодав', 4);
    for (let i = 10; i < 210; i += 1) {
      insAuthor.run(i, `author_${i}`, `Author ${i}`, `zauthor ${i}`, `zauthor ${i}`, 1);
      insSeries.run(i, `series_${i}`, `Series ${i}`, `zseries ${i}`, `zseries ${i}`, 1);
    }
  });
  seedEntities();
  db.exec('ANALYZE');
  markLibraryDedupProjectionStale();

  const preparedLetters = t.mock.method(db, 'prepare');
  const authorsByLetter = listAuthors({ page: 1, pageSize: 50, sort: 'name', letter: 'пу' });
  assert.equal(authorsByLetter.total, 1);
  assert.equal(authorsByLetter.items[0].name, 'пушкин, александр');
  const seriesByLetter = listSeries({ page: 1, pageSize: 50, sort: 'name', letter: 'ве' });
  assert.equal(seriesByLetter.total, 1);
  assert.equal(seriesByLetter.items[0].name, 'ведьмак');

  const letterSqls = preparedLetters.mock.calls.map((c) => String(c.arguments[0]));
  const authorRangeSql = letterSqls.find((sql) => sql.includes('FROM authors a') && sql.includes('a.sort_name >= ? AND a.sort_name < ?'));
  const seriesRangeSql = letterSqls.find((sql) => sql.includes('FROM series_catalog s') && sql.includes('s.sort_name >= ? AND s.sort_name < ?'));
  assert.ok(authorRangeSql, 'listAuthors letter filter must use sargable >= AND < range on a.sort_name');
  assert.ok(seriesRangeSql, 'listSeries letter filter must use sargable >= AND < range on s.sort_name');
  const authorPlan = db.prepare(`EXPLAIN QUERY PLAN ${authorRangeSql}`).all('пу', 'пф').map((r) => r.detail).join(' | ');
  const seriesPlan = db.prepare(`EXPLAIN QUERY PLAN ${seriesRangeSql}`).all('ве', 'вж').map((r) => r.detail).join(' | ');
  assert.match(authorPlan, /idx_authors_sort_name/, `author letter filter should use idx_authors_sort_name (got: ${authorPlan})`);
  assert.match(seriesPlan, /idx_series_catalog_sort_name/, `series letter filter should use idx_series_catalog_sort_name (got: ${seriesPlan})`);
  preparedLetters.mock.restore();

  // 5) languageEntityQueries: normal language drops GROUP BY & uses idx_catalog_lang_counts_lang; 'unknown' merges '' and 'unknown'
  const insLangCnt = db.prepare('INSERT INTO catalog_lang_counts (kind, id, lang, book_count) VALUES (?, ?, ?, ?)');
  db.transaction(() => {
    insLangCnt.run(0, 0, 'ru', 3);
    insLangCnt.run(0, 0, 'RU', 4);
    insLangCnt.run(0, 0, '', 2);
    insLangCnt.run(0, 0, 'unknown', 1);
    insLangCnt.run(CATALOG_LANG_KIND.authors, 1, 'ru', 5);
    insLangCnt.run(CATALOG_LANG_KIND.authors, 2, 'ru', 0); // zero count must be excluded
    insLangCnt.run(CATALOG_LANG_KIND.authors, 1, '', 2);
    insLangCnt.run(CATALOG_LANG_KIND.authors, 1, 'unknown', 3);
    insLangCnt.run(CATALOG_LANG_KIND.series, 1, 'ru', 8);
    insLangCnt.run(CATALOG_LANG_KIND.series, 1, '', 1);
    insLangCnt.run(CATALOG_LANG_KIND.series, 1, 'unknown', 2);
    for (let i = 10; i < 210; i += 1) {
      insLangCnt.run(CATALOG_LANG_KIND.authors, i, 'de', 1);
      insLangCnt.run(CATALOG_LANG_KIND.series, i, 'de', 1);
    }
  })();
  setMeta('catalog_lang_counts_ready', '1');
  db.exec('ANALYZE');

  const preparedLang = t.mock.method(db, 'prepare');
  const ruAuthors = listAuthorsByLanguage({ lang: 'ru', page: 1, pageSize: 50, sort: 'count' });
  assert.equal(ruAuthors.total, 1);
  assert.deepEqual(ruAuthors.items, [{ name: 'пушкин, александр', displayName: 'Пушкин Александр', bookCount: 5 }]);

  const unknownAuthors = listAuthorsByLanguage({ lang: 'unknown', page: 1, pageSize: 50, sort: 'count' });
  assert.equal(unknownAuthors.total, 1);
  assert.deepEqual(unknownAuthors.items, [{ name: 'пушкин, александр', displayName: 'Пушкин Александр', bookCount: 5 }]);

  const ruSeries = listSeriesByLanguage({ lang: 'ru', page: 1, pageSize: 50, sort: 'count' });
  assert.equal(ruSeries.total, 1);
  assert.deepEqual(ruSeries.items, [{ name: 'ведьмак', displayName: 'Ведьмак', bookCount: 8 }]);

  const unknownSeries = listSeriesByLanguage({ lang: 'unknown', page: 1, pageSize: 50, sort: 'count' });
  assert.equal(unknownSeries.total, 1);
  assert.deepEqual(unknownSeries.items, [{ name: 'ведьмак', displayName: 'Ведьмак', bookCount: 3 }]);

  const langSqls = preparedLang.mock.calls.map((c) => String(c.arguments[0]));
  const ruTotalSql = langSqls.find((sql) => sql.includes('FROM catalog_lang_counts c') && sql.includes('c.lang = ?') && sql.includes('SELECT COUNT(*)'));
  const ruItemsSql = langSqls.find((sql) => sql.includes('FROM catalog_lang_counts c') && sql.includes('c.lang = ?') && sql.includes('JOIN authors a'));
  const unkItemsSql = langSqls.find((sql) => sql.includes('FROM catalog_lang_counts c') && sql.includes("c.lang IN ('', 'unknown')") && sql.includes('JOIN authors a'));
  assert.ok(ruTotalSql, 'normal lang total SQL should filter directly on c.lang = ?');
  assert.ok(ruItemsSql, 'normal lang items SQL should filter directly on c.lang = ?');
  assert.ok(unkItemsSql, 'unknown lang items SQL should filter via c.lang IN (\'\', \'unknown\')');
  assert.doesNotMatch(ruTotalSql, /\bGROUP BY\b/i, 'single non-unknown lang total must not GROUP BY');
  assert.doesNotMatch(ruItemsSql, /\bGROUP BY\b/i, 'single non-unknown lang items must not GROUP BY');

  const ruTotalPlan = db.prepare(`EXPLAIN QUERY PLAN ${ruTotalSql}`).all('ru').map((r) => r.detail).join(' | ');
  const ruItemsPlan = db.prepare(`EXPLAIN QUERY PLAN ${ruItemsSql}`).all('ru', 50, 0).map((r) => r.detail).join(' | ');
  const unkItemsPlan = db.prepare(`EXPLAIN QUERY PLAN ${unkItemsSql}`).all(50, 0).map((r) => r.detail).join(' | ');
  assert.match(ruTotalPlan, /idx_catalog_lang_counts_lang/, `ru total plan should use idx_catalog_lang_counts_lang (got: ${ruTotalPlan})`);
  assert.match(ruItemsPlan, /idx_catalog_lang_counts_lang/, `ru items plan should use idx_catalog_lang_counts_lang (got: ${ruItemsPlan})`);
  assert.doesNotMatch(ruItemsPlan, /TEMP B-TREE FOR GROUP BY/, `ru items plan must not build a GROUP BY temp B-tree (got: ${ruItemsPlan})`);
  assert.match(unkItemsPlan, /idx_catalog_lang_counts_lang/, `unknown items plan should use idx_catalog_lang_counts_lang (got: ${unkItemsPlan})`);

  // 6) languageBookTotal via getBooksByFacet('languages', ...) uses sargable lang predicates
  const unkFacet = getBooksByFacet({ facet: 'languages', value: 'unknown', page: 1, pageSize: 10, groupEditions: false });
  assert.equal(unkFacet.total, 3, 'languageBookTotal(unknown) sums kind=0 rows for "" and "unknown"');
  const upperLangFacet = getBooksByFacet({ facet: 'languages', value: 'RU', page: 1, pageSize: 10, groupEditions: false });
  assert.equal(upperLangFacet.total, 4, 'languageBookTotal(RU) reads kind=0 directly via lang = ?');
  const langTotalSqls = preparedLang.mock.calls
    .map((c) => String(c.arguments[0]))
    .filter((sql) => sql.includes('FROM catalog_lang_counts') && sql.includes('kind = 0'));
  const normalTotalSql = langTotalSqls.find((sql) => sql.includes('lang = ?') && !sql.includes('CASE WHEN'));
  const unknownTotalSql = langTotalSqls.find((sql) => sql.includes("lang IN ('', 'unknown')") && !sql.includes('CASE WHEN'));
  assert.ok(normalTotalSql, 'languageBookTotal for normal language must use direct lang = ? without CASE WHEN');
  assert.ok(unknownTotalSql, 'languageBookTotal for unknown language must use lang IN (\'\', \'unknown\') without CASE WHEN');
  const normalTotalPlan = db.prepare(`EXPLAIN QUERY PLAN ${normalTotalSql}`).all('RU').map((r) => r.detail).join(' | ');
  const unknownTotalPlan = db.prepare(`EXPLAIN QUERY PLAN ${unknownTotalSql}`).all().map((r) => r.detail).join(' | ');
  assert.match(normalTotalPlan, /idx_catalog_lang_counts_lang/, `normal languageBookTotal should use idx_catalog_lang_counts_lang (got: ${normalTotalPlan})`);
  assert.match(unknownTotalPlan, /idx_catalog_lang_counts_lang/, `unknown languageBookTotal should use idx_catalog_lang_counts_lang (got: ${unknownTotalPlan})`);
  preparedLang.mock.restore();
});
