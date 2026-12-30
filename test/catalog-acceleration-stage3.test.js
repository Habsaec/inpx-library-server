import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  db,
  initDb,
  setMeta,
  refreshCatalogBookCounts,
  seriesCoverBookIdsReady,
  opdsTitlePrefixCountsReady
} from '../src/db.js';
import {
  getRecentArrivals,
  listAuthors,
  listSeries,
  opdsQuery,
  markLibraryDedupProjectionStale
} from '../src/inpx.js';
import { listAuthorsAsync, listSeriesAsync } from '../src/inpx-lists.js';
import {
  opdsHasCollections,
  opdsSeriesCoverBookId,
  opdsAuthorPortraitsEnabled
} from '../src/opds-feeds.js';
import { cacheRegistry } from '../src/services/cache-registry.js';
import { registerBrowseApiRoutes } from '../src/routes/browse-api.js';

function seedCatalogForStage3(count = 27) {
  initDb();
  db.prepare(`
    INSERT INTO sources (id, name, type, path, enabled, flibusta_sidecar)
    VALUES (1, 'stage3-src', 'folder', '/tmp/stage3-src', 1, 0)
    ON CONFLICT(id) DO UPDATE SET enabled = 1, flibusta_sidecar = 0
  `).run();

  const insertBook = db.prepare(`
    INSERT OR REPLACE INTO books (
      id, source_id, title, authors, genres, series, series_no, ext, lang,
      lib_rate, title_sort, author_sort, series_sort, title_search, series_index,
      date, created_at, imported_at, deleted, file_name
    ) VALUES (?, 1, ?, ?, 'sf', ?, ?, 'fb2', ?, 4, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);
  const insertAuthor = db.prepare(`
    INSERT OR REPLACE INTO authors (id, name, display_name, sort_name, search_name, book_count, is_preferred, alias_book_count)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  const insertBookAuthor = db.prepare(`
    INSERT OR REPLACE INTO book_authors (book_id, author_id) VALUES (?, ?)
  `);
  const insertSeries = db.prepare(`
    INSERT OR REPLACE INTO series_catalog (id, name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertBookSeries = db.prepare(`
    INSERT OR REPLACE INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)
  `);

  db.transaction(() => {
    // 27 authors and 27 series (non-multiple of pageSize=5) for sequential & tail-flip pagination tests.
    for (let i = 1; i <= count; i += 1) {
      const pad = String(i).padStart(2, '0');
      const authorId = 1000 + i;
      const seriesId = 2000 + i;
      const authorName = `stage3 author ${pad}`;
      const seriesName = `stage3 series ${pad}`;
      const count = (i % 7) + 1;
      insertAuthor.run(authorId, authorName, `Stage3 Author ${pad}`, authorName, authorName, count, count);
      insertSeries.run(seriesId, seriesName, `Stage3 Series ${pad}`, seriesName, seriesName, count);

      const bookId = `s3-book-${pad}`;
      const title = `Stage3 Work ${pad}`;
      const ts = `2026-04-${String((i % 28) + 1).padStart(2, '0')} 12:${pad}:00`;
      const lang = i % 3 === 0 ? 'en' : 'ru';
      insertBook.run(
        bookId, title, authorName, seriesName, String((i % 3) + 1), lang,
        title.toLowerCase(), authorName, seriesName, title.toLowerCase(), (i % 3) + 1,
        '2026-04-01', ts, ts, `${bookId}.fb2`
      );
      insertBookAuthor.run(bookId, authorId);
      insertBookSeries.run(bookId, seriesId, String((i % 3) + 1));
    }

    // Add an older duplicate edition of work 27 (newest work) whose timestamp falls below page 1's anchor.
    // Grouped sequential pagination must NOT emit work 27 a second time on a later page.
    insertBook.run(
      's3-book-27-older-dup', 'Stage3 Work 27', 'stage3 author 27', 'stage3 series 27', '1', 'ru',
      'stage3 work 27', 'stage3 author 27', 'stage3 series 27', 'stage3 work 27', 1,
      '2026-04-01', '2026-04-05 00:00:00', '2026-04-05 00:00:00', 's3-book-27-older-dup.fb2'
    );

    // Series with numbered + unnumbered volumes for cover_book_id selection test:
    // lowest numeric series_no (2) must beat 10 and unnumbered ('').
    insertSeries.run(3001, 'cover-order-series', 'Cover Order Series', 'cover order series', 'cover order series', 3);
    insertBook.run(
      'cov-unnumbered', 'Alpha Unnumbered', 'stage3 author 01', 'cover-order-series', '', 'ru',
      'alpha unnumbered', 'stage3 author 01', 'cover order series', 'alpha unnumbered', 0,
      '2026-04-01', '2026-04-02 01:00:00', '2026-04-02 01:00:00', 'cov-unnumbered.fb2'
    );
    insertBook.run(
      'cov-vol-10', 'Beta Vol 10', 'stage3 author 01', 'cover-order-series', '10', 'ru',
      'beta vol 10', 'stage3 author 01', 'cover order series', 'beta vol 10', 10,
      '2026-04-01', '2026-04-02 02:00:00', '2026-04-02 02:00:00', 'cov-vol-10.fb2'
    );
    insertBook.run(
      'cov-vol-2', 'Gamma Vol 2', 'stage3 author 01', 'cover-order-series', '2', 'ru',
      'gamma vol 2', 'stage3 author 01', 'cover order series', 'gamma vol 2', 2,
      '2026-04-01', '2026-04-02 03:00:00', '2026-04-02 03:00:00', 'cov-vol-2.fb2'
    );
    insertBookSeries.run('cov-unnumbered', 3001, '');
    insertBookSeries.run('cov-vol-10', 3001, '10');
    insertBookSeries.run('cov-vol-2', 3001, '2');
  })();
  markLibraryDedupProjectionStale();
}

test('getRecentArrivals keyset pageAnchors preserve exact sequential order for grouped and ungrouped modes', async (t) => {
  seedCatalogForStage3();

  for (const groupEditions of [true, false]) {
    for (const order of groupEditions ? [''] : ['', 'asc']) {
      const full = getRecentArrivals({ groupEditions, page: 1, pageSize: 100, sort: 'recent', order });
      const pageSize = 5;
      const totalPages = Math.ceil(full.total / pageSize);
      assert.ok(totalPages >= 4, 'need multiple pages to exercise keyset anchors');

      // Sequential forward walk (page 1 -> 2 -> ... -> last)
      const collected = [];
      for (let page = 1; page <= totalPages; page += 1) {
        const res = getRecentArrivals({ groupEditions, page, pageSize, sort: 'recent', order });
        const expected = full.items.slice((page - 1) * pageSize, page * pageSize).map((b) => b.id);
        assert.deepEqual(
          res.items.map((b) => b.id),
          expected,
          `forward mismatch groupEditions=${groupEditions} order=${order} page=${page}`
        );
        assert.equal(res.total, full.total);
        // Ensure internal seek helper columns are stripped
        for (const item of res.items) {
          assert.equal('__seekTs' in item, false);
          assert.equal('__workKey' in item, false);
        }
        collected.push(...res.items.map((b) => b.id));
      }
      assert.equal(new Set(collected).size, collected.length, 'no duplicate ids across anchored pages');

      // Background async mode matches sync on anchored page 2
      const bgPage2 = await getRecentArrivals({ groupEditions, page: 2, pageSize, sort: 'recent', order }, { background: true });
      assert.deepEqual(
        bgPage2.items.map((b) => b.id),
        full.items.slice(pageSize, pageSize * 2).map((b) => b.id)
      );

      // Backward step from page 3 -> page 2 (ungrouped seeds backward anchor)
      if (!groupEditions) {
        const backPage2 = getRecentArrivals({ groupEditions, page: 2, pageSize, sort: 'recent', order });
        assert.deepEqual(
          backPage2.items.map((b) => b.id),
          full.items.slice(pageSize, pageSize * 2).map((b) => b.id)
        );
      }
    }
  }

  // Verify SQL uses keyset cursor predicate on anchored page 2 (not OFFSET 5)
  markLibraryDedupProjectionStale();
  getRecentArrivals({ groupEditions: false, page: 1, pageSize: 5, sort: 'recent' });
  const prepared = t.mock.method(db, 'prepare');
  getRecentArrivals({ groupEditions: false, page: 2, pageSize: 5, sort: 'recent' });
  const page2Sql = prepared.mock.calls.map((c) => String(c.arguments[0])).find((s) => s.includes('__seekTs'));
  prepared.mock.restore();
  assert.ok(page2Sql, 'page 2 should run keyset query');
  assert.match(page2Sql, /SUBSTR\(b\.created_at, 1, 19\) <= \?/, 'page 2 should seek from anchor timestamp');
  assert.match(page2Sql, /LIMIT \? OFFSET \?/, 'page 2 uses LIMIT with OFFSET 0');
});

test('listAuthors and listSeries tail-flip, pageAnchors, and async browse match full forward order', async () => {
  seedCatalogForStage3();
  await refreshCatalogBookCounts();

  for (const sort of ['name', 'count']) {
    for (const order of ['', 'asc', 'desc']) {
      // Authors
      const allAuthors = listAuthors({ page: 1, pageSize: 200, sort, order });
      const pageSize = 5;
      const authorPages = Math.ceil(allAuthors.total / pageSize);
      assert.ok(authorPages >= 4);

      // Sequential walk (exercises pageAnchors)
      for (let page = 1; page <= authorPages; page += 1) {
        const res = listAuthors({ page, pageSize, sort, order });
        const expected = allAuthors.items.slice((page - 1) * pageSize, page * pageSize).map((a) => a.name);
        assert.deepEqual(res.items.map((a) => a.name), expected, `authors seq sort=${sort} order=${order} p=${page}`);
        assert.equal(res.total, allAuthors.total);
      }

      // Cold deep jump after clearing anchors (exercises tail-flip)
      markLibraryDedupProjectionStale();
      for (let page = Math.floor(authorPages / 2) + 1; page <= authorPages; page += 1) {
        markLibraryDedupProjectionStale();
        const res = listAuthors({ page, pageSize, sort, order });
        const expected = allAuthors.items.slice((page - 1) * pageSize, page * pageSize).map((a) => a.name);
        assert.deepEqual(res.items.map((a) => a.name), expected, `authors tail-flip sort=${sort} order=${order} p=${page}`);
      }

      // Async browse matches sync
      const asyncAuthorPage = await listAuthorsAsync({ page: 2, pageSize, sort, order });
      assert.deepEqual(
        asyncAuthorPage.items.map((a) => a.name),
        allAuthors.items.slice(pageSize, pageSize * 2).map((a) => a.name)
      );
      assert.equal(asyncAuthorPage.total, allAuthors.total);

      // Series
      const allSeries = listSeries({ page: 1, pageSize: 200, sort, order });
      const seriesPages = Math.ceil(allSeries.total / pageSize);
      assert.ok(seriesPages >= 4);

      for (let page = 1; page <= seriesPages; page += 1) {
        const res = listSeries({ page, pageSize, sort, order });
        const expected = allSeries.items.slice((page - 1) * pageSize, page * pageSize).map((s) => s.name);
        assert.deepEqual(res.items.map((s) => s.name), expected, `series seq sort=${sort} order=${order} p=${page}`);
        assert.equal(res.total, allSeries.total);
      }

      // Cold deep jump (tail-flip)
      for (let page = Math.floor(seriesPages / 2) + 1; page <= seriesPages; page += 1) {
        markLibraryDedupProjectionStale();
        const res = listSeries({ page, pageSize, sort, order });
        const expected = allSeries.items.slice((page - 1) * pageSize, page * pageSize).map((s) => s.name);
        assert.deepEqual(res.items.map((s) => s.name), expected, `series tail-flip sort=${sort} order=${order} p=${page}`);
      }

      // Async series browse matches sync
      const asyncSeriesPage = await listSeriesAsync({ page: 2, pageSize, sort, order });
      assert.deepEqual(
        asyncSeriesPage.items.map((s) => s.name),
        allSeries.items.slice(pageSize, pageSize * 2).map((s) => s.name)
      );
      assert.equal(asyncSeriesPage.total, allSeries.total);
    }
  }

  // Language-filtered async browse matches sync
  const syncRuAuthors = listAuthors({ page: 2, pageSize: 5, sort: 'count', langs: ['ru'] });
  const asyncRuAuthors = await listAuthorsAsync({ page: 2, pageSize: 5, sort: 'count', langs: ['ru'] });
  assert.deepEqual(asyncRuAuthors, syncRuAuthors);

  const syncRuSeries = listSeries({ page: 2, pageSize: 5, sort: 'count', langs: ['ru'] });
  const asyncRuSeries = await listSeriesAsync({ page: 2, pageSize: 5, sort: 'count', langs: ['ru'] });
  assert.deepEqual(asyncRuSeries, syncRuSeries);
});

test('OPDS caches register with cacheRegistry, track hits/misses, trim, and invalidate on catalog reset', async (t) => {
  seedCatalogForStage3();
  await refreshCatalogBookCounts();

  assert.equal(cacheRegistry.has('opdsCollectionsMemo'), true);
  assert.equal(cacheRegistry.has('opdsSeriesCoverMemo'), true);
  assert.equal(cacheRegistry.has('opdsPortraitsMemo'), true);

  // Verify precomputed series_catalog.cover_book_id picks lowest numeric series_no (2), unnumbered last
  assert.equal(seriesCoverBookIdsReady(), true);
  const coverRow = db.prepare('SELECT cover_book_id FROM series_catalog WHERE name = ?').get('cover-order-series');
  assert.equal(coverRow?.cover_book_id, 'cov-vol-2');

  // Clear caches, then check miss -> hit accounting and O(1) precomputed lookup
  cacheRegistry.invalidateByTag('catalog');
  const beforeStats = cacheRegistry.getStats().caches;

  assert.equal(opdsSeriesCoverBookId('cover-order-series'), 'cov-vol-2');
  assert.equal(opdsSeriesCoverBookId('cover-order-series'), 'cov-vol-2');
  opdsHasCollections();
  opdsHasCollections();
  assert.equal(opdsAuthorPortraitsEnabled(), false);
  assert.equal(opdsAuthorPortraitsEnabled(), false);

  const afterStats = cacheRegistry.getStats().caches;
  assert.ok(afterStats.opdsSeriesCoverMemo.misses >= (beforeStats.opdsSeriesCoverMemo.misses || 0) + 1);
  assert.ok(afterStats.opdsSeriesCoverMemo.hits >= (beforeStats.opdsSeriesCoverMemo.hits || 0) + 1);
  assert.ok(afterStats.opdsCollectionsMemo.hits >= (beforeStats.opdsCollectionsMemo.hits || 0) + 1);
  assert.ok(afterStats.opdsPortraitsMemo.hits >= (beforeStats.opdsPortraitsMemo.hits || 0) + 1);
  assert.ok(afterStats.opdsSeriesCoverMemo.tags.includes('catalog'));
  assert.ok(afterStats.opdsCollectionsMemo.tags.includes('catalog'));
  assert.ok(afterStats.opdsPortraitsMemo.tags.includes('catalog'));

  // Populate multiple series cover entries and verify trim(factor) evicts entries
  for (let i = 1; i <= 10; i += 1) {
    opdsSeriesCoverBookId(`stage3 series ${String(i).padStart(2, '0')}`);
  }
  const beforeTrim = cacheRegistry.getStats().caches.opdsSeriesCoverMemo.entries;
  assert.ok(beforeTrim >= 10);
  cacheRegistry.trimAll(0.5);
  const afterTrim = cacheRegistry.getStats().caches.opdsSeriesCoverMemo.entries;
  assert.ok(afterTrim < beforeTrim, 'trimAll(0.5) should evict entries from opdsSeriesCoverMemo');

  // Verify clearRuntimeQueryCaches() (via markLibraryDedupProjectionStale) invalidates OPDS memos
  db.prepare('UPDATE sources SET flibusta_sidecar = 1 WHERE id = 1').run();
  markLibraryDedupProjectionStale();
  assert.equal(cacheRegistry.getStats().caches.opdsSeriesCoverMemo.entries, 0);
  assert.equal(opdsAuthorPortraitsEnabled(), true, 'portraits memo invalidated by clearRuntimeQueryCaches');

  // Verify fallback when series_cover_book_ids_ready = '0' or cover_book_id is NULL
  setMeta('series_cover_book_ids_ready', '0');
  cacheRegistry.invalidateByTag('catalog');
  assert.equal(opdsSeriesCoverBookId('cover-order-series'), 'cov-vol-2', 'fallback SQL still finds lowest volume');

  // Verify opds_title_prefix_counts is populated and used when ready
  setMeta('opds_title_prefix_counts_ready', '1');
  assert.equal(opdsTitlePrefixCountsReady(), true);
  markLibraryDedupProjectionStale();
  const prepared = t.mock.method(db, 'prepare');
  const titleRoot = opdsQuery('title', '');
  const usedPrecomputed = prepared.mock.calls.some((c) => String(c.arguments[0]).includes('opds_title_prefix_counts'));
  prepared.mock.restore();
  assert.equal(usedPrecomputed, true, 'root OPDS title query should read opds_title_prefix_counts');
  assert.ok(Array.isArray(titleRoot) && titleRoot.length > 0);
});

test('GET /api/browse/authors and /api/browse/series serve async paginated JSON', async () => {
  seedCatalogForStage3();
  await refreshCatalogBookCounts();

  const app = express();
  app.use((req, _res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    next();
  });
  registerBrowseApiRoutes(app);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const authorsRes = await fetch(`${base}/api/browse/authors?page=1&sort=name`);
    assert.equal(authorsRes.status, 200);
    const authorsJson = await authorsRes.json();
    assert.equal(authorsJson.page, 1);
    assert.equal(authorsJson.pageSize, 50);
    assert.ok(authorsJson.total >= 27);
    assert.ok(Array.isArray(authorsJson.items) && authorsJson.items.length > 0);

    const seriesRes = await fetch(`${base}/api/browse/series?page=1&sort=count`);
    assert.equal(seriesRes.status, 200);
    const seriesJson = await seriesRes.json();
    assert.equal(seriesJson.page, 1);
    assert.equal(seriesJson.pageSize, 50);
    assert.ok(seriesJson.total >= 27);
    assert.ok(Array.isArray(seriesJson.items) && seriesJson.items.length > 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('OPDS title and cover reflect metadata edits before recount', async () => {
  const { updateBookMetadata } = await import('../src/inpx.js');
  seedCatalogForStage3(61);
  await refreshCatalogBookCounts();
  assert.equal(opdsSeriesCoverBookId('cover-order-series'), 'cov-vol-2');
  assert.equal(updateBookMetadata('cov-vol-2', { title: 'Zebra', authors: 'Other', series: 'Other', seriesNo: '1', lang: 'ru' }), true);
  markLibraryDedupProjectionStale();
  assert.deepEqual(opdsQuery('title', '').map(x => x.prefix), ['a', 'b', 's', 'z']);
  assert.equal(opdsSeriesCoverBookId('cover-order-series'), 'cov-vol-10');
});

test('changing a genre link cancels OPDS publication', () => {
  seedCatalogForStage3();
  const add = db.prepare('INSERT INTO genres_catalog(name) VALUES (?)');
  const first = add.run('stage3-old').lastInsertRowid;
  const second = add.run('stage3-new').lastInsertRowid;
  db.prepare("INSERT INTO book_genres(book_id, genre_id) VALUES ('cov-vol-2', ?)").run(first);
  setMeta('series_cover_book_ids_ready', '1');
  setMeta('opds_title_prefix_counts_ready', '1');
  db.prepare("UPDATE book_genres SET genre_id = ? WHERE book_id = 'cov-vol-2' AND genre_id = ?").run(second, first);
  assert.equal(seriesCoverBookIdsReady(), false);
  assert.equal(opdsTitlePrefixCountsReady(), false);
});
