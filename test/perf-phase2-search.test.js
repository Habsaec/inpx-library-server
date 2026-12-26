import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb,
  db,
  isBooksFtsUsable,
  invalidateBooksFtsHealthCache,
  ensureActiveBooksProjection,
  isActiveBooksProjectionFresh,
  refreshCatalogBookCounts
} from '../src/db.js';
import {
  searchBooks,
  searchCatalog,
  warmBrowsePage,
  getBooksByFacet,
  getBooksByFacetCoalesced,
  enrichBookRow,
  markLibraryDedupProjectionStale,
  invalidateBrowseTotalMemoForUser
} from '../src/inpx.js';
import { catalogBooks } from '../src/routes/catalog-editions.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

let sourceA;
let sourceB;
const TEST_USER = 'phase2_search_user';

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
      ?, ?, ?, 'p2.zip', 100, ?, ?,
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
    enriched.sourceId ?? sourceA,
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

before(() => {
  initDb();
  clearCatalogTables();
  db.prepare('DELETE FROM sources').run();
  sourceA = Number(db.prepare("INSERT INTO sources(name, type, path, enabled, flibusta_sidecar) VALUES('p2-main', 'folder', '/p2-main', 1, 0)").run().lastInsertRowid);
  sourceB = Number(db.prepare("INSERT INTO sources(name, type, path, enabled, flibusta_sidecar) VALUES('p2-sidecar', 'folder', '/p2-sidecar', 1, 0)").run().lastInsertRowid);
  db.prepare("INSERT OR IGNORE INTO users (username, password_hash, role, download_format) VALUES (?, 'x', 'user', 'epub')").run(TEST_USER);
});

after(() => {
  stopQueryWorker();
});

test('(a) bounded onlyIds JS matcher matches FTS5 SQL 100% across operators, fields, unicode61, split, and ~ fallback', async () => {
  clearCatalogTables();
  markLibraryDedupProjectionStale();

  const fixtureBooks = [
    {
      id: 'p2-sadovnikov',
      title: 'Пешком над облаками',
      authors: 'Садовников,Георгий',
      genres: 'sf_action',
      series: 'Облачный цикл',
      seriesNo: '1',
      keywords: 'мечта полет',
      lang: 'ru',
      ext: 'fb2'
    },
    {
      id: 'p2-sadovnikov-2',
      title: 'Пешком над облаками',
      authors: 'Садовников,Георгий',
      genres: 'sf_action',
      series: 'Облачный цикл',
      seriesNo: '1',
      keywords: 'мечта полет',
      lang: 'ru',
      ext: 'epub'
    },
    {
      id: 'p2-other-clouds',
      title: 'Пешком над облаками',
      authors: 'Петров,Иван',
      genres: 'prose_classic',
      series: '',
      keywords: 'путешествие',
      lang: 'ru',
      ext: 'fb2'
    },
    {
      id: 'p2-yo',
      title: 'Линия грёз',
      authors: 'Лукьяненко,Сергей',
      genres: 'sf_space',
      series: 'Линия грёз',
      seriesNo: '1',
      keywords: 'космос ёлка объект',
      lang: 'ru',
      ext: 'fb2'
    },
    {
      id: 'p2-war-peace',
      title: 'Война и мир',
      authors: 'Толстой,Лев',
      genres: 'prose_classic',
      series: 'Русская классика',
      seriesNo: '1',
      keywords: 'история роман',
      lang: 'ru',
      ext: 'fb2'
    },
    {
      id: 'p2-war-extra',
      title: 'Война и мир: хроники',
      authors: 'Иванов,Олег',
      genres: 'nonf_history',
      series: '',
      keywords: 'архив',
      lang: 'ru',
      ext: 'epub'
    },
    {
      id: 'p2-stopwords',
      title: 'Девочка с которой ничего не случится',
      authors: 'Булычев,Кир',
      genres: 'child_sf',
      series: 'Алиса',
      seriesNo: '1',
      keywords: 'будущее',
      lang: 'ru',
      ext: 'fb2'
    },
    {
      id: 'p2-en-diacritics',
      title: 'Café Naïve Über Sci-Fi',
      authors: 'Smith,John',
      genres: 'sf_action',
      series: 'C++ Chronicles',
      seriesNo: '2',
      keywords: 'résumé cyberpunk',
      lang: 'en',
      ext: 'epub'
    },
    {
      id: 'p2-yi-distinct',
      title: 'Йога для начинающих',
      authors: 'Сидоров,Алексей',
      genres: 'home_health',
      series: '',
      keywords: 'здоровье',
      lang: 'ru',
      ext: 'fb2'
    },
    {
      id: 'p2-i-distinct',
      title: 'Иоганесбургские записки',
      authors: 'Сидоров,Алексей',
      genres: 'prose_classic',
      series: '',
      keywords: 'африка',
      lang: 'ru',
      ext: 'fb2'
    },
    {
      id: 'p2-deleted',
      title: 'Пешком над облаками (удалена)',
      authors: 'Садовников,Георгий',
      genres: 'sf_action',
      lang: 'ru',
      ext: 'fb2',
      deleted: 1
    }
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
  await refreshCatalogBookCounts();
  rebuildFts();
  assert.equal(isBooksFtsUsable(), true);

  const allIds = fixtureBooks.map((b) => b.id);

  // Parity matrix: compare bounded onlyIds (JS fast path) against full SQL FTS5 / LIKE path.
  const cases = [
    { label: 'Russian stem query', query: 'облаками', field: 'all' },
    { label: 'Russian yo/ye folding', query: 'Линия грёз', field: 'all' },
    { label: 'Russian ye matches yo', query: 'линия грез', field: 'title' },
    { label: 'Hard sign folding', query: 'объект', field: 'keywords' },
    { label: 'Stopword multi-word phrase', query: 'девочка с которой ничего не случится', field: 'all' },
    { label: 'Quoted phrase', query: '"Война и мир"', field: 'all' },
    { label: 'Exact operator =', query: '=Война и мир', field: 'title' },
    { label: 'Exact operator single word', query: '=sf_action', field: 'genres' },
    { label: 'Contains operator * mid-word', query: '*блак', field: 'all' },
    { label: 'Contains operator * English', query: '*cyber', field: 'keywords' },
    { label: 'English diacritics café->cafe', query: 'cafe naive uber', field: 'title' },
    { label: 'English diacritics query with accents', query: 'café résumé', field: 'all' },
    { label: 'Punctuation hyphen split sci-fi', query: 'sci fi', field: 'title' },
    { label: 'Punctuation underscore split sf_action', query: 'sf_action', field: 'genres' },
    { label: 'Punctuation c++', query: 'c++', field: 'series' },
    { label: 'Cyrillic й stays distinct from и', query: 'йога', field: 'title' },
    { label: 'Cyrillic и stays distinct from й', query: 'иога', field: 'title' },
    { label: 'Field restriction authors', query: 'Толстой', field: 'authors' },
    { label: 'Field restriction series', query: 'Алиса', field: 'series' },
    { label: 'Field restriction title misses author-only hit', query: 'Толстой', field: 'title' },
    { label: 'splitAuthorTitleQuery matches author+title only', query: 'Садовников Пешком над облаками', field: 'all' },
    { label: 'Extra lang filter with onlyIds', query: 'sf_action', field: 'all', lang: 'en' },
    { label: 'Extra format filter with onlyIds', query: 'облаками', field: 'all', format: 'epub' }
  ];

  for (const tc of cases) {
    const baseOpts = {
      query: tc.query,
      field: tc.field,
      lang: tc.lang || '',
      format: tc.format || '',
      page: 1,
      pageSize: 50,
      sort: 'title',
      totalMode: 'exact',
      allowTypoRetry: false,
      groupEditions: false
    };
    const sqlRef = searchBooks(baseOpts);

    const executed = [];
    const origPrepare = db.prepare;
    db.prepare = function spyPrepare(sql) {
      executed.push(String(sql));
      return origPrepare.call(db, sql);
    };
    let fastRes;
    try {
      fastRes = searchBooks({ ...baseOpts, onlyIds: allIds });
    } finally {
      db.prepare = origPrepare;
    }

    assert.deepEqual(
      fastRes.items.map((b) => b.id).sort(),
      sqlRef.items.map((b) => b.id).sort(),
      `${tc.label}: bounded onlyIds IDs must match SQL FTS5/LIKE`
    );
    assert.equal(fastRes.total, sqlRef.total, `${tc.label}: total must match SQL`);
    assert.deepEqual(
      executed.filter((sql) => /books_fts\s+MATCH/i.test(sql)),
      [],
      `${tc.label}: bounded onlyIds must not execute books_fts MATCH`
    );
  }

  // Verify splitAuthorTitleQuery specifically excluded Петров's book with the same title
  const splitRes = searchBooks({
    query: 'Садовников Пешком над облаками',
    field: 'all',
    page: 1,
    pageSize: 10,
    totalMode: 'exact',
    onlyIds: ['p2-sadovnikov', 'p2-other-clouds']
  });
  assert.deepEqual(splitRes.items.map((b) => b.id), ['p2-sadovnikov']);

  // Verify ~ regex fallback stays identical to SQL path
  const regexSql = searchBooks({ query: '~^война и мир$', field: 'title', page: 1, pageSize: 10, totalMode: 'exact' });
  const regexBounded = searchBooks({ query: '~^война и мир$', field: 'title', page: 1, pageSize: 10, totalMode: 'exact', onlyIds: allIds });
  assert.deepEqual(regexBounded.items.map((b) => b.id), regexSql.items.map((b) => b.id));
  assert.deepEqual(regexBounded.items.map((b) => b.id), ['p2-war-peace']);

  // Verify catalogBooks uses bounded path without books_fts MATCH and supports field='book-authors'
  const catExecuted = [];
  const origPrepare = db.prepare;
  db.prepare = function spyPrepare(sql) {
    catExecuted.push(String(sql));
    return origPrepare.call(db, sql);
  };
  let personalized;
  try {
    personalized = catalogBooks(
      { user: { username: TEST_USER } },
      [{ id: 'p2-sadovnikov', title: 'Пешком над облаками', ext: 'fb2', lang: 'ru' }],
      { query: 'Садовников', field: 'book-authors', langs: [] }
    );
  } finally {
    db.prepare = origPrepare;
  }
  assert.equal(personalized[0].id, 'p2-sadovnikov-2', 'preferred epub edition matching book-authors is chosen');
  assert.deepEqual(
    catExecuted.filter((sql) => /books_fts\s+MATCH/i.test(sql)),
    [],
    'catalogBooks must never trigger books_fts MATCH'
  );
});

test('(b) tryFastFtsBookPage stays active with content_langs / hide_read filters and tracks distinct workKeys for groupEditions', async () => {
  clearCatalogTables();
  markLibraryDedupProjectionStale();

  // Create 30 Russian works with 4 editions each (120 rows) + 30 English works (30 rows) matching "starlight".
  // With groupEditions=true and pageSize=10, raw row count would reach 10 after just 3 works (12 rows),
  // so tracking distinct workKeys is essential to collect all 10 distinct works before stopping.
  for (let w = 0; w < 30; w += 1) {
    const title = `Starlight Chronicle ${String(w).padStart(2, '0')}`;
    for (let e = 0; e < 4; e += 1) {
      const ext = ['fb2', 'epub', 'mobi', 'txt'][e];
      insertBook({
        id: `fast-ru-w${String(w).padStart(2, '0')}-e${e}`,
        title,
        authors: `Автор${w},Тест`,
        lang: 'ru',
        ext
      });
    }
    insertBook({
      id: `fast-en-w${String(w).padStart(2, '0')}`,
      title: `Starlight English ${String(w).padStart(2, '0')}`,
      authors: `EnglishAuthor${w},Test`,
      lang: 'en',
      ext: 'fb2'
    });
  }
  // Mark first 5 Russian works (all 4 editions each) as read by TEST_USER.
  const markRead = db.prepare('INSERT OR IGNORE INTO read_books (username, book_id) VALUES (?, ?)');
  for (let w = 0; w < 5; w += 1) {
    for (let e = 0; e < 4; e += 1) {
      markRead.run(TEST_USER, `fast-ru-w${String(w).padStart(2, '0')}-e${e}`);
    }
  }
  rebuildFts();
  assert.equal(isBooksFtsUsable(), true);

  const executed = [];
  const origPrepare = db.prepare;
  db.prepare = function spyPrepare(sql) {
    executed.push(String(sql));
    return origPrepare.call(db, sql);
  };
  let res;
  try {
    res = searchBooks({
      query: 'starlight',
      field: 'all',
      langs: ['ru'],
      hideReadUser: TEST_USER,
      groupEditions: true,
      page: 1,
      pageSize: 10,
      sort: 'title',
      totalMode: 'exact'
    });
  } finally {
    db.prepare = origPrepare;
  }

  assert.equal(res.total, 25, '30 Russian works minus 5 read works = 25 grouped works');
  assert.equal(res.items.length, 10, 'grouped fast FTS page must return a full page of 10 distinct works');
  assert.ok(res.items.every((b) => b.lang === 'ru'), 'every returned book matches content_langs=ru');
  assert.ok(res.items.every((b) => !b.id.startsWith('fast-ru-w00-') && !b.id.startsWith('fast-ru-w04-')), 'read books are hidden');
  assert.ok(
    executed.some((sql) => /FROM active_books b\s+WHERE b\.id IN \(\?/i.test(sql) && /read_books/i.test(sql)),
    'tryFastFtsBookPage loaded filtered candidates via loadActiveBooksByIds(ids, filterParts, filterParams)'
  );
  assert.deepEqual(
    executed.filter((sql) => /bm25\(books_fts\)/i.test(sql)),
    [],
    'fast FTS path must avoid full-match bm25() SQL sort when all matches fit in memory'
  );

  // Selective filter fallback: insert 1650 English rows matching "rarefilter" + 2 French rows after them.
  // The complete set exceeds 400 matches. SQL must still return both French books.
  const bulk = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, imported_at, created_at
    ) VALUES (?, ?, 'Bulk,Author', '', '', '', ?, 'bulk author', '', 0, ?, 'bulk author', '', '', '', ?, 'p2.zip', 1, ?, 0, 'fb2', '2025-01-01', ?, '', 0, ?, '2025-01-01 00:00:00', '2025-01-01 00:00:00')
  `);
  db.transaction(() => {
    for (let i = 0; i < 1650; i += 1) {
      const id = `rare-en-${String(i).padStart(4, '0')}`;
      bulk.run(id, `Rarefilter ${i}`, `rarefilter ${i}`, 'rarefilter', `${id}.fb2`, id, 'en', sourceA);
    }
    const longFiller = Array.from({ length: 120 }, (_, i) => `pad${i}`).join(' ');
    bulk.run('rare-fr-1', 'Rarefilter French One', 'rarefilter french one', `rarefilter ${longFiller}`, 'rare-fr-1.fb2', 'rare-fr-1', 'fr', sourceA);
    bulk.run('rare-fr-2', 'Rarefilter French Two', 'rarefilter french two', `rarefilter ${longFiller}`, 'rare-fr-2.fb2', 'rare-fr-2', 'fr', sourceA);
  })();
  rebuildFts();

  const fallbackRes = searchBooks({
    query: 'rarefilter',
    field: 'all',
    langs: ['fr'],
    groupEditions: true,
    page: 1,
    pageSize: 10,
    sort: 'title',
    totalMode: 'exact'
  });
  assert.equal(fallbackRes.total, 2);
  assert.deepEqual(fallbackRes.items.map((b) => b.id).sort(), ['rare-fr-1', 'rare-fr-2'], 'selective filter falls back to SQL without dropping hits beyond 1600');
});

test('(c) facet=genres delegates to searchCatalog + worker warming (with recent sidecar parity) and series/authors cache grouped totals', async () => {
  clearCatalogTables();
  db.prepare('UPDATE sources SET flibusta_sidecar = 0 WHERE id = ?').run(sourceA);
  db.prepare('UPDATE sources SET flibusta_sidecar = 0 WHERE id = ?').run(sourceB);

  // Create 8 works in genre 'sf_action' (each with 2 editions -> 16 rows) and series 'big saga' (6 works, 2 editions each).
  for (let i = 0; i < 8; i += 1) {
    const title = `Genre Book ${String(i).padStart(2, '0')}`;
    const date = `2025-01-${String(10 + i).padStart(2, '0')}`;
    const src = i % 2 === 0 ? sourceA : sourceB;
    for (const [idx, ext] of ['fb2', 'epub'].entries()) {
      const id = `gf-${String(i).padStart(2, '0')}-${ext}`;
      insertBook({
        id,
        title,
        authors: 'Жанров,Автор',
        genres: 'sf_action',
        series: i < 6 ? 'Big Saga' : '',
        seriesNo: i < 6 ? String(i + 1) : '',
        lang: i < 6 ? 'ru' : 'en',
        ext,
        date,
        libRate: (i % 5) + 1,
        sourceId: src,
        importedAt: `2025-02-${String(10 + i).padStart(2, '0')} 00:00:0${idx}`
      });
      linkAuthor(id, 'жанров,автор', 'Жанров Автор', 'жанров автор', 'жанров автор');
      linkGenre(id, 'sf_action', 'Боевая фантастика');
      if (i < 6) linkSeries(id, 'big saga', 'Big Saga', String(i + 1));
    }
  }
  await refreshCatalogBookCounts();
  await ensureActiveBooksProjection();
  markLibraryDedupProjectionStale();
  assert.equal(isActiveBooksProjectionFresh(), true);

  // 1. Genre facet with groupEditions=true via coalesced worker warming matches searchCatalog directly
  const refCatalog = searchCatalog({
    query: '',
    genre: 'sf_action',
    groupEditions: true,
    page: 1,
    pageSize: 4,
    sort: 'title'
  });
  markLibraryDedupProjectionStale();

  const genreRes = await getBooksByFacetCoalesced({
    facet: 'genres',
    value: 'sf_action',
    groupEditions: true,
    page: 1,
    pageSize: 4,
    sort: 'title'
  });
  assert.equal(genreRes.total, 8, '8 grouped works in sf_action');
  assert.deepEqual(genreRes.items.map((b) => b.id), refCatalog.items.map((b) => b.id));
  assert.ok(genreRes.items.every((b) => b.editionCount === 2), 'grouped genre items include editionCount');

  // Verify sync getBooksByFacet(facet='genres', groupEditions=true) uses searchCatalog/projection (NOT GROUP BY editionKey)
  markLibraryDedupProjectionStale();
  const genreSql = [];
  const origPrepare = db.prepare;
  db.prepare = function spyPrepare(sql) {
    genreSql.push(String(sql));
    return origPrepare.call(db, sql);
  };
  let genrePage2;
  try {
    genrePage2 = getBooksByFacet({
      facet: 'genres',
      value: 'sf_action',
      groupEditions: true,
      page: 2,
      pageSize: 4,
      sort: 'title'
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.equal(genrePage2.total, 8);
  assert.equal(genrePage2.items.length, 4);
  assert.deepEqual(
    genreSql.filter((sql) => /GROUP BY\s+CASE WHEN COALESCE/i.test(sql)),
    [],
    'facet=genres must delegate to searchCatalog instead of running GROUP BY editionKey TEMP B-TREE'
  );

  // 2. Verify sort='recent' parity when enabled sources have mixed flibusta_sidecar flags
  db.prepare('UPDATE sources SET flibusta_sidecar = 1 WHERE id = ?').run(sourceB);
  markLibraryDedupProjectionStale();
  const mixedRecent = getBooksByFacet({
    facet: 'genres',
    value: 'sf_action',
    groupEditions: true,
    page: 1,
    pageSize: 8,
    sort: 'recent'
  });
  assert.equal(mixedRecent.total, 8);
  // Books from sourceB (odd indices 7, 5, 3, 1) have flibusta_sidecar=1 and must come before sourceA (6, 4, 2, 0).
  assert.deepEqual(
    mixedRecent.items.map((b) => b.id),
    ['gf-07-epub', 'gf-05-epub', 'gf-03-epub', 'gf-01-epub', 'gf-06-epub', 'gf-04-epub', 'gf-02-epub', 'gf-00-epub']
  );
  db.prepare('UPDATE sources SET flibusta_sidecar = 0 WHERE id = ?').run(sourceB);
  markLibraryDedupProjectionStale();

  // 3. Verify series & authors grouped totals are cached in facetDedupTotalCache across pages
  const seriesP1Sql = [];
  db.prepare = function spyPrepare(sql) {
    seriesP1Sql.push(String(sql));
    return origPrepare.call(db, sql);
  };
  let seriesP1;
  try {
    seriesP1 = getBooksByFacet({
      facet: 'series',
      value: 'big saga',
      groupEditions: true,
      page: 1,
      pageSize: 2,
      sort: 'series'
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.equal(seriesP1.total, 6);
  assert.equal(seriesP1.items.length, 2);
  assert.ok(
    seriesP1Sql.some((sql) => /SELECT COUNT\(DISTINCT/i.test(sql)),
    'page 1 computes grouped series total once'
  );

  const seriesP2Sql = [];
  db.prepare = function spyPrepare(sql) {
    seriesP2Sql.push(String(sql));
    return origPrepare.call(db, sql);
  };
  let seriesP2;
  try {
    seriesP2 = getBooksByFacet({
      facet: 'series',
      value: 'big saga',
      groupEditions: true,
      page: 2,
      pageSize: 2,
      sort: 'series'
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.equal(seriesP2.total, 6);
  assert.equal(seriesP2.items.length, 2);
  assert.deepEqual(
    seriesP2Sql.filter((sql) => /SELECT COUNT\(DISTINCT/i.test(sql)),
    [],
    'page 2 of grouped series must reuse facetDedupTotalCache without recounting'
  );

  // Same check for authors facet + user invalidation when hideReadUser is active
  const authorP1 = getBooksByFacet({
    facet: 'authors',
    value: 'жанров,автор',
    groupEditions: true,
    hideReadUser: TEST_USER,
    page: 1,
    pageSize: 3,
    sort: 'title'
  });
  assert.equal(authorP1.total, 8);

  const authorP2Sql = [];
  db.prepare = function spyPrepare(sql) {
    authorP2Sql.push(String(sql));
    return origPrepare.call(db, sql);
  };
  let authorP2;
  try {
    authorP2 = getBooksByFacet({
      facet: 'authors',
      value: 'жанров,автор',
      groupEditions: true,
      hideReadUser: TEST_USER,
      page: 2,
      pageSize: 3,
      sort: 'title'
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.equal(authorP2.total, 8);
  assert.deepEqual(
    authorP2Sql.filter((sql) => /SELECT COUNT\(DISTINCT/i.test(sql)),
    [],
    'page 2 of grouped authors must reuse facetDedupTotalCache'
  );

  // Mark one work read and invalidate user caches -> total must drop from 8 to 7 immediately
  db.prepare('INSERT OR IGNORE INTO read_books (username, book_id) VALUES (?, ?)').run(TEST_USER, 'gf-00-fb2');
  db.prepare('INSERT OR IGNORE INTO read_books (username, book_id) VALUES (?, ?)').run(TEST_USER, 'gf-00-epub');
  invalidateBrowseTotalMemoForUser(TEST_USER);
  const authorAfterRead = getBooksByFacet({
    facet: 'authors',
    value: 'жанров,автор',
    groupEditions: true,
    hideReadUser: TEST_USER,
    page: 1,
    pageSize: 3,
    sort: 'title'
  });
  assert.equal(authorAfterRead.total, 7, 'user invalidation evicts hideReadUser entries from facetDedupTotalCache');
});

test('filtered searches never pin unrelated titles and bounded IDs preserve unicode61 accents', () => {
  clearCatalogTables();
  markLibraryDedupProjectionStale();
  insertBook({ id: 'a', title: 'Hội An', authors: 'Other', keywords: 'blue moon', series: 'blue moon' });
  insertBook({ id: 'b', title: 'blue moon', authors: 'Other', keywords: 'irrelevant' });
  insertBook({ id: 'c', title: 'Hoi An', authors: 'Other' });
  rebuildFts();
  for (const field of ['keywords', 'book-series']) {
    const result = searchCatalog({ field, query: 'blue moon', lang: 'ru', sort: 'title', groupEditions: true, pageSize: 24 });
    assert.equal(result.total, 1);
    assert.deepEqual(result.items.map(row => row.id), ['a'], field);
  }
  for (const [query, id] of [['hoi', 'c'], ['hội', 'a'], ['"hoi an"', 'c']]) {
    const opts = { query, field: 'title', allowTypoRetry: false, groupEditions: false, sort: 'title', pageSize: 24 };
    assert.deepEqual(searchBooks(opts).items.map(row => row.id), [id], query);
    assert.deepEqual(searchBooks({ ...opts, onlyIds: ['a', 'c'] }).items.map(row => row.id), [id], query);
  }
});
test('keyword search excludes a title-only match even with an incomplete FTS window', () => {
  clearCatalogTables();
  markLibraryDedupProjectionStale();
  db.transaction(() => {
    for (let i = 0; i < 405; i++) {
      insertBook({ id: 'hit-' + i, title: 'Volume ' + i, authors: 'Other', keywords: 'silver star' });
    }
    insertBook({ id: 'title-only', title: 'silver star', authors: 'Other' });
  })();
  rebuildFts();
  const result = searchCatalog({ field: 'keywords', query: 'silver star', lang: 'ru', sort: 'title', groupEditions: true, pageSize: 24 });
  assert.equal(result.total, 405);
  assert.equal(result.items.length, 24);
  assert.ok(result.items.every(row => row.id.startsWith('hit-')));
});

test('filtered FTS pages return all 500 works once across the 400-hit boundary', () => {
  clearCatalogTables();
  markLibraryDedupProjectionStale();
  db.transaction(() => {
    for (let i = 500; i > 0; i--) {
      insertBook({ id: String(i), title: 'Volume ' + String(i).padStart(3, '0'), authors: 'Writer', keywords: 'magic' });
    }
  })();
  rebuildFts();
  for (const groupEditions of [true, false]) {
    const ids = [];
    for (let page = 1; page <= 10; page++) {
      const result = searchBooks({
        field: 'keywords', query: 'magic', format: 'fb2', groupEditions,
        totalMode: 'exact', page, pageSize: 50, sort: 'title'
      });
      assert.equal(result.total, 500);
      ids.push(...result.items.map(book => book.id));
    }
    assert.equal(new Set(ids).size, 500, 'unique books across all pages');
    assert.deepEqual(ids, Array.from({ length: 500 }, (_, i) => String(i + 1)));
  }
});

test('catalog retains preferred EPUB for unicode61 stress marks and Greek final sigma', () => {
  clearCatalogTables();
  markLibraryDedupProjectionStale();
  const cases = [['Бу\u0301ква', 'буква'], ['κόσμος', 'κόσμοσ']];
  for (const [title, query] of cases) {
    for (const ext of ['fb2', 'epub']) insertBook({ id: query + ext, title, authors: 'Writer', ext });
  }
  rebuildFts();
  for (const [, query] of cases) {
    const opts = { query, field: 'title', page: 1, pageSize: 10, totalMode: 'exact', allowTypoRetry: false };
    const rows = searchBooks(opts).items;
    assert.equal(rows.length, 2);
    const original = rows.find(book => book.ext === 'fb2');
    const [book] = catalogBooks({ user: { username: TEST_USER } }, [original], opts);
    assert.equal(book.id, query + 'epub', query);
  }
});

test('warmBrowsePage warms broad FTS (>= 401 hits) on query-worker with exact cross-page ordering, dedup, and invalidation', async () => {
  clearCatalogTables();
  markLibraryDedupProjectionStale();
  db.transaction(() => {
    // 220 works × 2 editions = 440 raw FTS matches (> 400 FTS_RANK_WINDOW)
    for (let w = 0; w < 220; w++) {
      const title = w === 0 ? 'galaxy' : (w === 1 ? 'galaxy frontier' : `Volume ${String(w).padStart(3, '0')} galaxy quest`);
      for (const ext of ['fb2', 'epub']) {
        insertBook({
          id: `broad-w${String(w).padStart(3, '0')}-${ext}`,
          title,
          authors: `Author${String(w % 15).padStart(2, '0')},Name`,
          series: w % 3 === 0 ? `Series ${String(w % 10).padStart(2, '0')}` : '',
          seriesNo: w % 3 === 0 ? String((w % 7) + 1) : '',
          ext,
          lang: w % 4 === 0 ? 'en' : 'ru',
          libRate: w % 6,
          date: `2025-01-${String((w % 28) + 1).padStart(2, '0')}`
        });
      }
    }
  })();
  rebuildFts();

  // Compare warmed query-worker pages against cold sync SQL pages across sorts and pages.
  for (const sort of ['title', 'rating', 'series', 'recent']) {
    for (const page of [1, 2, 3]) {
      markLibraryDedupProjectionStale();
      const opts = {
        groupEditions: true,
        query: 'galaxy',
        field: 'books',
        sort,
        order: '',
        page,
        pageSize: 24,
        lang: 'ru'
      };
      const syncRef = searchCatalog(opts);
      assert.equal(syncRef.total, 165, `sync total (${sort} p${page})`);

      markLibraryDedupProjectionStale();
      await warmBrowsePage({ ...opts, field: 'all' });

      const mainThreadFtsSql = [];
      const origPrepare = db.prepare;
      db.prepare = function spyPrepare(sql) {
        if (/books_fts\s+MATCH/i.test(String(sql))) mainThreadFtsSql.push(String(sql));
        return origPrepare.call(db, sql);
      };
      let warmedRes;
      try {
        warmedRes = searchCatalog(opts);
      } finally {
        db.prepare = origPrepare;
      }

      assert.deepEqual(mainThreadFtsSql, [], `warmed broad FTS (${sort} p${page}) must not run books_fts MATCH on main thread`);
      assert.equal(warmedRes.total, syncRef.total, `warmed total parity (${sort} p${page})`);
      assert.deepEqual(
        warmedRes.items.map((b) => b.id),
        syncRef.items.map((b) => b.id),
        `warmed ordering & dedup parity (${sort} p${page})`
      );
    }
  }

  // User-scoped hideReadUser invalidation evicts warmed broad FTS entries for that user.
  markLibraryDedupProjectionStale();
  const hideOpts = {
    groupEditions: true,
    query: 'galaxy',
    field: 'books',
    sort: 'title',
    page: 1,
    pageSize: 24,
    hideReadUser: TEST_USER
  };
  await warmBrowsePage({ ...hideOpts, field: 'all' });
  const beforeRead = searchCatalog(hideOpts);
  assert.equal(beforeRead.total, 220);

  db.prepare('INSERT OR REPLACE INTO read_books (username, book_id) VALUES (?, ?)').run(TEST_USER, 'broad-w000-fb2');
  db.prepare('INSERT OR REPLACE INTO read_books (username, book_id) VALUES (?, ?)').run(TEST_USER, 'broad-w000-epub');
  invalidateBrowseTotalMemoForUser(TEST_USER);

  const afterRead = searchCatalog(hideOpts);
  assert.equal(afterRead.total, 219, 'invalidateBrowseTotalMemoForUser must evict warmed broad FTS memo');
});
