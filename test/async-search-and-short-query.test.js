import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb,
  db,
  isBooksFtsUsable,
  invalidateBooksFtsHealthCache,
  ensureActiveBooksProjection,
  refreshCatalogBookCounts
} from '../src/db.js';
import {
  searchBooks,
  searchBooksAsync,
  searchCatalog,
  searchCatalogAsync,
  getBooksByFacet,
  getFacetPageAsync,
  enrichBookRow,
  markLibraryDedupProjectionStale
} from '../src/inpx.js';
import {
  QUERY_LANES,
  queryAsync,
  resolveQueryLane,
  getQueryPoolStats,
  stopQueryWorker
} from '../src/services/query-pool.js';

let sourceId;
const TEST_USER = 'async_search_test_user';

function insertBook(row) {
  const enriched = enrichBookRow({
    genres: '',
    series: '',
    seriesNo: '',
    keywords: '',
    lang: 'ru',
    ext: 'fb2',
    date: '2025-01-01',
    libRate: 0,
    deleted: 0,
    ...row
  });
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, imported_at, created_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, 'async.zip', 100, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?
    )
  `).run(
    enriched.id,
    enriched.title,
    enriched.authors,
    enriched.genres,
    enriched.series,
    enriched.seriesNo,
    enriched.titleSort,
    enriched.authorSort,
    enriched.seriesSort,
    enriched.seriesIndex,
    enriched.titleSearch,
    enriched.authorsSearch,
    enriched.seriesSearch,
    enriched.genresSearch,
    enriched.keywordsSearch,
    `${enriched.id}.${enriched.ext}`,
    enriched.id,
    enriched.deleted ? 1 : 0,
    enriched.ext,
    enriched.date,
    enriched.lang,
    enriched.keywords,
    enriched.libRate,
    enriched.sourceId ?? sourceId,
    enriched.importedAt || '2025-01-01 00:00:00',
    enriched.createdAt || '2025-01-01 00:00:00'
  );
  return enriched;
}

function linkAuthor(bookId, name, displayName, sortName, searchName) {
  db.prepare(`
    INSERT OR IGNORE INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, 1)
  `).run(name, displayName, sortName, searchName);
  const authorId = db.prepare('SELECT id FROM authors WHERE name = ?').get(name).id;
  db.prepare('INSERT OR IGNORE INTO book_authors (book_id, author_id) VALUES (?, ?)').run(bookId, authorId);
}

function linkSeries(bookId, name, displayName, seriesNo = '') {
  const sortName = name.toLowerCase();
  db.prepare(`
    INSERT OR IGNORE INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, 1)
  `).run(name, displayName, sortName, sortName);
  const seriesId = db.prepare('SELECT id FROM series_catalog WHERE name = ?').get(name).id;
  db.prepare('INSERT OR IGNORE INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run(bookId, seriesId, seriesNo);
}

function linkGenre(bookId, name, displayName = name) {
  db.prepare(`
    INSERT OR IGNORE INTO genres_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, 1)
  `).run(name, displayName, name, name);
  const genreId = db.prepare('SELECT id FROM genres_catalog WHERE name = ?').get(name).id;
  db.prepare('INSERT OR IGNORE INTO book_genres (book_id, genre_id) VALUES (?, ?)').run(bookId, genreId);
}

function rebuildFts() {
  db.exec("INSERT INTO books_fts(books_fts) VALUES('rebuild')");
  db.prepare("INSERT INTO meta (key, value) VALUES ('books_fts_dirty', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
  invalidateBooksFtsHealthCache();
}

function clearCatalogTables() {
  db.pragma('foreign_keys = OFF');
  for (const table of ['read_books', 'book_series', 'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.pragma('foreign_keys = ON');
}

before(async () => {
  initDb();
  clearCatalogTables();
  db.prepare('DELETE FROM sources').run();
  sourceId = Number(
    db.prepare("INSERT INTO sources(name, type, path, enabled, flibusta_sidecar) VALUES('async-main', 'folder', '/async-main', 1, 0)").run().lastInsertRowid
  );
  db.prepare("INSERT OR IGNORE INTO users (username, password_hash, role, download_format) VALUES (?, 'x', 'user', 'fb2')").run(TEST_USER);

  const fixtureBooks = [
    { id: 'as-we-exact', title: 'Мы', authors: 'Замятин,Евгений', genres: 'sf_classic', series: '', lang: 'ru', ext: 'fb2', libRate: 5 },
    { id: 'as-we-exact-epub', title: 'Мы', authors: 'Замятин,Евгений', genres: 'sf_classic', series: '', lang: 'ru', ext: 'epub', libRate: 5 },
    { id: 'as-we-phrase', title: 'Мы и время', authors: 'Петров,Иван', genres: 'prose_classic', series: '', lang: 'ru', ext: 'fb2', libRate: 4 },
    { id: 'as-we-prefix', title: 'Мысли о вечном', authors: 'Иванов,Олег', genres: 'nonf_philosophy', series: '', lang: 'ru', ext: 'fb2', libRate: 3 },
    { id: 'as-i-exact', title: 'Я', authors: 'Сидоров,Алексей', genres: 'prose_classic', series: '', lang: 'ru', ext: 'fb2', libRate: 4 },
    { id: 'as-war-peace', title: 'Война и мир', authors: 'Толстой,Лев', genres: 'prose_classic', series: 'Русская классика', seriesNo: '1', lang: 'ru', ext: 'fb2', libRate: 5 },
    { id: 'as-war-peace-epub', title: 'Война и мир', authors: 'Толстой,Лев', genres: 'prose_classic', series: 'Русская классика', seriesNo: '1', lang: 'ru', ext: 'epub', libRate: 5 },
    { id: 'as-around', title: 'Вокруг света', authors: 'Верн,Жюль', genres: 'adv_geo', series: '', lang: 'ru', ext: 'fb2', libRate: 4 },
    { id: 'as-series-only', title: 'Тайна леса', authors: 'Грин,Александр', genres: 'sf_fantasy', series: 'Волшебный мир', seriesNo: '1', lang: 'ru', ext: 'fb2', libRate: 4 },
    { id: 'as-it-en', title: 'It', authors: 'King,Stephen', genres: 'sf_horror', series: '', lang: 'en', ext: 'epub', libRate: 5 },
    { id: 'as-italy-en', title: 'Italian Nights', authors: 'Smith,John', genres: 'prose_classic', series: '', lang: 'en', ext: 'epub', libRate: 3 },
    { id: 'as-clouds', title: 'Пешком над облаками', authors: 'Садовников,Георгий', genres: 'sf_action', series: 'Облачный цикл', seriesNo: '1', lang: 'ru', ext: 'fb2', libRate: 5 },
    { id: 'as-clouds-epub', title: 'Пешком над облаками', authors: 'Садовников,Георгий', genres: 'sf_action', series: 'Облачный цикл', seriesNo: '1', lang: 'ru', ext: 'epub', libRate: 5 }
  ];

  for (const b of fixtureBooks) {
    insertBook(b);
    const [last, first] = b.authors.split(',');
    const canon = `${last.toLowerCase()},${(first || '').toLowerCase()}`;
    const display = `${last} ${first || ''}`.trim();
    const sortKey = display.toLowerCase().replace(/ё/g, 'е');
    linkAuthor(b.id, canon, display, sortKey, sortKey);
    if (b.genres) linkGenre(b.id, b.genres);
    if (b.series) linkSeries(b.id, b.series.toLowerCase().replace(/ё/g, 'е'), b.series, b.seriesNo);
  }

  db.prepare('INSERT OR IGNORE INTO read_books (username, book_id) VALUES (?, ?)').run(TEST_USER, 'as-around');

  await refreshCatalogBookCounts();
  rebuildFts();
  await ensureActiveBooksProjection({ force: true });
  assert.equal(isBooksFtsUsable(), true);
});

after(() => {
  stopQueryWorker();
});

test('explicit lane routing in query-pool.js overrides HEAVY_SQL_RE and tracks dispatchedByLane', async () => {
  assert.equal(QUERY_LANES.INTERACTIVE, 'interactive');
  assert.equal(QUERY_LANES.HEAVY, 'heavy');
  assert.equal(resolveQueryLane('SELECT 1', 'heavy'), 'heavy');
  assert.equal(
    resolveQueryLane('WITH pairs AS MATERIALIZED (SELECT 1) SELECT * FROM pairs', 'interactive'),
    'interactive'
  );
  // Fallback to HEAVY_SQL_RE when lane is omitted
  assert.equal(
    resolveQueryLane('WITH pairs AS MATERIALIZED (SELECT 1) SELECT * FROM pairs'),
    'heavy'
  );
  assert.equal(resolveQueryLane('SELECT 1'), 'interactive');

  const beforeStats = getQueryPoolStats().dispatchedByLane;
  const r1 = await queryAsync('SELECT 11 AS v', [], { mode: 'get', lane: 'interactive' });
  const r2 = await queryAsync('SELECT 22 AS v', [], { mode: 'get', lane: 'heavy' });
  assert.equal(r1.v, 11);
  assert.equal(r2.v, 22);
  const afterStats = getQueryPoolStats().dispatchedByLane;
  assert.equal(afterStats.interactive, beforeStats.interactive + 1);
  assert.equal(afterStats.heavy, beforeStats.heavy + 1);
});

test('searchBooksAsync and searchCatalogAsync execute off the main thread without _browsePageMemo pre-warming', async () => {
  markLibraryDedupProjectionStale();

  // Plain browse without warmBrowseTotal / warmBrowsePage
  const beforeBrowse = getQueryPoolStats().dispatchedByLane;
  const asyncBrowse = await searchBooksAsync({
    query: '',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  const afterBrowse = getQueryPoolStats().dispatchedByLane;
  assert.ok(
    afterBrowse.heavy > beforeBrowse.heavy && afterBrowse.interactive > beforeBrowse.interactive,
    'plain grouped browse must dispatch total on heavy lane and page on interactive lane directly'
  );

  const syncBrowse = searchBooks({
    query: '',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(asyncBrowse.total, syncBrowse.total);
  assert.deepEqual(
    asyncBrowse.items.map((b) => b.id),
    syncBrowse.items.map((b) => b.id)
  );

  // Normal FTS search without warmBrowsePage / _ftsSearchMemo
  markLibraryDedupProjectionStale();
  const beforeFts = getQueryPoolStats().dispatchedByLane;
  const asyncFts = await searchCatalogAsync({
    query: 'облаками',
    field: 'books',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  const afterFts = getQueryPoolStats().dispatchedByLane;
  assert.ok(
    afterFts.interactive >= beforeFts.interactive + 2,
    'FTS searchBooksAsync must dispatch total + page to query worker directly'
  );
  const syncFts = searchCatalog({
    query: 'облаками',
    field: 'books',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(asyncFts.field, 'books');
  assert.equal(asyncFts.total, syncFts.total);
  assert.deepEqual(
    asyncFts.items.map((b) => b.id),
    syncFts.items.map((b) => b.id)
  );
  assert.equal(asyncFts.items[0].editionCount, 2);
});

test('getFacetPageAsync executes off the main thread and matches getBooksByFacet', async () => {
  markLibraryDedupProjectionStale();
  const beforeStats = getQueryPoolStats().dispatchedByLane;
  const asyncGenre = await getFacetPageAsync({
    facet: 'genres',
    value: 'prose_classic',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  const afterGenre = getQueryPoolStats().dispatchedByLane;
  assert.ok(
    afterGenre.interactive > beforeStats.interactive,
    'genre facet async path must execute via query worker'
  );
  markLibraryDedupProjectionStale();
  const syncGenre = getBooksByFacet({
    facet: 'genres',
    value: 'prose_classic',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(asyncGenre.total, syncGenre.total);
  assert.deepEqual(
    asyncGenre.items.map((b) => b.id),
    syncGenre.items.map((b) => b.id)
  );

  // Author facet (filtered/grouped)
  markLibraryDedupProjectionStale();
  const beforeAuthor = getQueryPoolStats().dispatchedByLane;
  const asyncAuthor = await getFacetPageAsync({
    facet: 'authors',
    value: 'садовников,георгий',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  const afterAuthor = getQueryPoolStats().dispatchedByLane;
  assert.ok(
    afterAuthor.heavy > beforeAuthor.heavy && afterAuthor.interactive > beforeAuthor.interactive,
    'grouped author facet async path must dispatch total on heavy lane and page on interactive lane'
  );
  assert.equal(asyncAuthor.total, 1);
  assert.equal(asyncAuthor.items.length, 1);
  assert.equal(asyncAuthor.items[0].editionCount, 2);
});

test('1-2 character search uses FTS5 token-prefix matching on heavy lane and preserves ordering, grouping, and filters', async () => {
  // Spy on main-thread db.prepare to confirm searchBooksAsync never touches books_fts on the event loop
  const origPrepare = db.prepare.bind(db);
  const preparedSql = [];
  db.prepare = (sql, ...rest) => {
    preparedSql.push(String(sql));
    return origPrepare(sql, ...rest);
  };
  let allVo;
  try {
    const beforeHeavy = getQueryPoolStats().dispatchedByLane.heavy;
    const weTitle = await searchBooksAsync({
      query: 'мы',
      field: 'title',
      page: 1,
      pageSize: 24,
      sort: 'title',
      groupEditions: true
    });
    const afterHeavy = getQueryPoolStats().dispatchedByLane.heavy;
    assert.ok(
      afterHeavy >= beforeHeavy + 2,
      '1-2 char searchBooksAsync must dispatch total + page on heavy lane'
    );
    assert.equal(weTitle.total, 3, 'grouped 2-char title search collapses Мы fb2+epub into 1 work');
    assert.deepEqual(
      weTitle.items.map((b) => b.title),
      ['Мы', 'Мы и время', 'Мысли о вечном'],
      'exact title ranks first, then phrase prefix, then word prefix'
    );

    // 1-char exact title
    const oneChar = await searchBooksAsync({
      query: 'я',
      field: 'all',
      page: 1,
      pageSize: 24,
      groupEditions: true
    });
    assert.equal(oneChar.total, 1);
    assert.equal(oneChar.items[0].id, 'as-i-exact');

    // 2-char across title + series (`field: 'all'`), with hideReadUser filter
    allVo = await searchBooksAsync({
      query: 'во',
      field: 'all',
      page: 1,
      pageSize: 24,
      sort: 'title',
      groupEditions: true
    });
    assert.equal(allVo.total, 3, 'finds Война и мир (grouped), Вокруг света, and Тайна леса (series Волшебный мир)');
    // Title prefixes rank before series-only prefix
    assert.equal(allVo.items[2].id, 'as-series-only');

    const allVoHideRead = await searchBooksAsync({
      query: 'во',
      field: 'all',
      page: 1,
      pageSize: 24,
      sort: 'title',
      groupEditions: true,
      hideReadUser: TEST_USER
    });
    assert.equal(allVoHideRead.total, 2, 'hideReadUser excludes read book Вокруг света');
    assert.ok(!allVoHideRead.items.some((b) => b.id === 'as-around'));

    // 2-char author field (leading surname)
    const authorTo = await searchBooksAsync({
      query: 'то',
      field: 'authors',
      page: 1,
      pageSize: 24,
      groupEditions: true
    });
    assert.equal(authorTo.total, 1);
    assert.equal(authorTo.items[0].title, 'Война и мир');

    // 2-char series field (leading word)
    const seriesVo = await searchBooksAsync({
      query: 'во',
      field: 'series',
      page: 1,
      pageSize: 24,
      groupEditions: true
    });
    assert.equal(seriesVo.total, 1);
    assert.equal(seriesVo.items[0].id, 'as-series-only');

    // Language filter on 2-char English query
    const enIt = await searchBooksAsync({
      query: 'it',
      field: 'all',
      page: 1,
      pageSize: 24,
      langs: ['en'],
      groupEditions: true
    });
    assert.equal(enIt.total, 2);
    assert.deepEqual(enIt.items.map((b) => b.title), ['It', 'Italian Nights']);

    const ruIt = await searchBooksAsync({
      query: 'it',
      field: 'all',
      page: 1,
      pageSize: 24,
      langs: ['ru'],
      groupEditions: true
    });
    assert.equal(ruIt.total, 0);

    assert.equal(
      preparedSql.some((s) => /\bbooks_fts\b/i.test(s)),
      false,
      '1-2 char searchBooksAsync must run books_fts on the heavy worker lane, never on the main thread'
    );
  } finally {
    db.prepare = origPrepare;
  }

  // Sync searchBooks parity for 1-2 char queries
  const syncVo = searchBooks({
    query: 'во',
    field: 'all',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(syncVo.total, allVo.total);
  assert.deepEqual(
    syncVo.items.map((b) => b.id),
    allVo.items.map((b) => b.id)
  );

  // Wildcard `*` and regex `~` with 2 chars keep their existing semantics
  const wildcard = await searchBooksAsync({ query: '*мы', field: 'title', groupEditions: true });
  assert.ok(wildcard.total >= 3);
  const regex = await searchBooksAsync({ query: '~^мы$', field: 'title', groupEditions: true });
  assert.equal(regex.total, 1);
  assert.equal(regex.items[0].title, 'Мы');
});

test('1-2 character search matches non-leading words in title, author first name, and series', async () => {
  const beforeHeavy = getQueryPoolStats().dispatchedByLane.heavy;

  // 1. "ми" (all) finds «Война и мир» (mid-title word «мир») and ranks it before series/genre-only matches
  const allMi = await searchBooksAsync({
    query: 'ми',
    field: 'all',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.ok(allMi.items.some((b) => b.title === 'Война и мир'), '"ми" (all) must find «Война и мир»');
  assert.equal(allMi.items[0].title, 'Война и мир', 'mid-title word match must rank ahead of series/genre-only matches');

  const syncAllMi = searchBooks({
    query: 'ми',
    field: 'all',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(syncAllMi.total, allMi.total);
  assert.deepEqual(syncAllMi.items.map((b) => b.id), allMi.items.map((b) => b.id));

  // 2. "ле" (authors) finds «Толстой,Лев» / «Лев Толстой» (author first name)
  const authorLe = await searchBooksAsync({
    query: 'ле',
    field: 'authors',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(authorLe.total, 1);
  assert.equal(authorLe.items[0].title, 'Война и мир');

  const syncAuthorLe = searchBooks({
    query: 'ле',
    field: 'authors',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(syncAuthorLe.total, 1);
  assert.equal(syncAuthorLe.items[0].title, 'Война и мир');

  // 3. "об" (all) finds «Пешком над облаками» (mid-title word «облаками»)
  const allOb = await searchBooksAsync({
    query: 'об',
    field: 'all',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.ok(allOb.items.some((b) => b.title === 'Пешком над облаками'), '"об" (all) must find «Пешком над облаками»');
  assert.equal(allOb.items[0].title, 'Пешком над облаками');

  // 4. Mid-word / second-word in series name matches on 2 chars ("ми" in «Волшебный мир», "кл" in «Русская классика»)
  const seriesMi = await searchBooksAsync({
    query: 'ми',
    field: 'series',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(seriesMi.total, 1);
  assert.equal(seriesMi.items[0].id, 'as-series-only');

  const seriesKl = await searchBooksAsync({
    query: 'кл',
    field: 'series',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.equal(seriesKl.total, 1);
  assert.equal(seriesKl.items[0].title, 'Война и мир');

  const afterHeavy = getQueryPoolStats().dispatchedByLane.heavy;
  assert.ok(afterHeavy >= beforeHeavy + 10, 'all 1-2 char async searches must route through the heavy worker lane');

  // 5. "мир" (3 chars) continues to find «Война и мир»
  const threeCharMir = await searchBooksAsync({
    query: 'мир',
    field: 'all',
    page: 1,
    pageSize: 24,
    sort: 'title',
    groupEditions: true
  });
  assert.ok(threeCharMir.items.some((b) => b.title === 'Война и мир'), '"мир" (3 chars) must continue to find «Война и мир»');
});

test('short word prefixes survive an FTS rebuild in sync and async search', async () => {
  const { claimFtsRebuild } = await import('../src/db.js');
  const lock = claimFtsRebuild();
  assert.ok(lock);
  invalidateBooksFtsHealthCache();
  try {
    assert.equal(isBooksFtsUsable(), false);
    for (const [field, query, title] of [
      ['all', 'ми', 'Война и мир'], ['title', 'мир', 'Война и мир'], ['title', 'об', 'Пешком над облаками'],
      ['authors', 'ле', 'Война и мир'], ['series', 'ми', 'Тайна леса']
    ]) {
      const opts = { field, query, groupEditions: true };
      const result = await searchBooksAsync(opts);
      assert.equal(result.items[0]?.title, title, field);
      const subset = searchBooks({ ...opts, onlyIds: result.items.map(b => b.id) });
      assert.equal(subset.items[0]?.title, title, field);
      assert.deepEqual(searchBooks(opts).items.map(b => b.id), result.items.map(b => b.id));
    }
    assert.equal(searchBooks({ field: 'title', query: 'ир' }).total, 0);
    const previous = process.env.SEARCH_LIKE_SCAN_BUDGET_MS;
    try {
      process.env.SEARCH_LIKE_SCAN_BUDGET_MS = '0';
      for (const search of [searchBooks, searchBooksAsync]) {
        const limited = await search({ field: 'title', query: 'во' });
        assert.equal(limited.partial, true);
        assert.ok(limited.items.some(book => book.title === 'Война и мир'));
      }
    } finally {
      if (previous == null) delete process.env.SEARCH_LIKE_SCAN_BUDGET_MS;
      else process.env.SEARCH_LIKE_SCAN_BUDGET_MS = previous;
    }
  } finally {
    await lock.finish();
    lock.release();
    invalidateBooksFtsHealthCache();
  }
});

test('deep title jumps match the ordinary browse order with hidden books and editions', async () => {
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<21000)
    INSERT INTO books(id,title,title_sort,author_sort,authors,source_id,lang,ext)
    SELECT printf('jump%05d',i),printf('Jump%05d',i),printf('jump%05d',i),'writer'||(i/10),'Writer',?,'en','fb2' FROM n`).run(sourceId);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_books_author_title_id ON books(author_sort, title_sort, id DESC);
    CREATE INDEX IF NOT EXISTS idx_books_title_nocase_id ON books(title_sort, title COLLATE NOCASE, id DESC);
    ANALYZE`);
  const check = async () => {
    await ensureActiveBooksProjection({ force: true });
    markLibraryDedupProjectionStale();
    for (const groupEditions of [true, false]) {
      for (const page of [421, 446]) {
        const opts = { query: '', pageSize: 24, page, sort: 'title', groupEditions };
        const actual = await searchBooksAsync(opts);
        const expected = searchBooks(opts);
        assert.equal(actual.items.length, 24);
        assert.deepEqual(actual.items.map(b => b.id), expected.items.map(b => b.id));
      }
    }
  };
  await check();
  db.exec("UPDATE books SET deleted=1 WHERE id='jump00002'");
  await check();
  db.exec("UPDATE books SET title_sort='jump00004', title='Jump00004' WHERE id='jump00003'");
  await check();
});
