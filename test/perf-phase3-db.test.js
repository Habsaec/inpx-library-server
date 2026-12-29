import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {
  initDb,
  invalidateSettingsCache,
  db,
  ensureSchemaIndexes,
  ensureActiveBooksProjection,
  isActiveBooksProjectionFresh,
  refreshCatalogBookCounts,
  adjustCatalogCountsForBook,
  authorsAliasCountsReady,
  catalogLangCountsReady,
  getSetting,
  setSetting,
  setMeta,
  getMeta
} from '../src/db.js';
import {
  listAuthors,
  searchCatalog,
  warmBrowseTotal,
  markLibraryDedupProjectionStale
} from '../src/inpx.js';
import {
  listEnabledContentLangs,
  languageFilterClause,
  clearEnabledContentLangCache
} from '../src/user-content-langs.js';
import {
  queryAsync,
  stopQueryWorker,
  resolveQueryPoolConfig,
  resolveQueryLane,
  getQueryPoolStats
} from '../src/services/query-pool.js';
import { editionKey } from '../src/editions.js';
import { PAGE_CACHE_TTL_MS } from '../src/constants.js';

let sourceId;

function clearAllCatalogData() {
  db.pragma('foreign_keys = OFF');
  for (const tbl of [
    'book_authors',
    'book_series',
    'book_genres',
    'catalog_lang_counts',
    'books',
    'authors',
    'series_catalog',
    'genres_catalog'
  ]) {
    db.exec(`DELETE FROM ${tbl}`);
  }
  db.pragma('foreign_keys = ON');
}

function insertBookRow({
  id,
  title = id,
  authors = 'Author',
  titleSort = title.toLowerCase(),
  authorSort = 'author',
  lang = 'ru',
  ext = 'fb2',
  date = '2025-01-01',
  libRate = 0,
  deleted = 0
}) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, imported_at, created_at
    ) VALUES (
      ?, ?, ?, '', '', '', ?, ?,
      '', 0, ?, ?, '',
      '', '', ?, 'p3.zip', 100, ?, ?,
      ?, ?, ?, '', ?, ?, '2025-01-01 00:00:00', '2025-01-01 00:00:00'
    )
  `).run(
    id, title, authors, titleSort, authorSort,
    titleSort, authorSort,
    `${id}.${ext}`, id, deleted ? 1 : 0,
    ext, date, lang, libRate, sourceId
  );
}

before(() => {
  initDb();
  ensureSchemaIndexes({ sync: true });
  clearAllCatalogData();
  db.prepare('DELETE FROM sources').run();
  sourceId = Number(
    db.prepare("INSERT INTO sources (name, type, path, enabled) VALUES ('p3-src', 'folder', '/p3-src', 1)").run().lastInsertRowid
  );
});

after(() => {
  stopQueryWorker();
});

test('(a) authors is_preferred & alias_book_count: population, parity, partial-index EXPLAIN, incremental update, inline fallback', async (t) => {
  clearAllCatalogData();
  markLibraryDedupProjectionStale();

  // Verify additive columns & partial indexes exist
  const cols = db.pragma('table_info(authors)').map((c) => c.name);
  assert.ok(cols.includes('is_preferred'), 'authors.is_preferred column must exist');
  assert.ok(cols.includes('alias_book_count'), 'authors.alias_book_count column must exist');
  const idxNames = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'authors'").all().map((r) => r.name);
  assert.ok(idxNames.includes('idx_authors_pref_alias_cnt'), 'idx_authors_pref_alias_cnt partial index must exist');
  assert.ok(idxNames.includes('idx_authors_pref_sort_name'), 'idx_authors_pref_sort_name partial index must exist');

  const insAuthor = db.prepare(`
    INSERT INTO authors (id, name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, ?, 0)
  `);
  const linkAuthor = db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)');

  db.transaction(() => {
    // Alias group 1 ("иванов иван"): author 1 has 3 books, author 2 (longer name) has 2 books, author 3 has 0 books.
    // Preferred = author 1, alias_book_count = 5.
    insAuthor.run(1, 'иванов,иван', 'Иванов Иван', 'иванов иван', 'иванов иван');
    insAuthor.run(2, 'иванов,иван иванович', 'Иванов Иван Иванович', 'иванов иван иванович', 'иванов иван');
    insAuthor.run(3, 'иванов,и', 'Иванов И.', 'иванов и', 'иванов иван');

    // Alias group 2 ("петров петр"): tie on book_count = 2 -> longer name (author 5) must win.
    insAuthor.run(4, 'петров,петр', 'Петров Петр', 'петров петр', 'петров петр');
    insAuthor.run(5, 'петров,петр петрович', 'Петров Петр Петрович', 'петров петр петрович', 'петров петр');

    // Two distinct authors with blank search_name must NOT collapse together.
    insAuthor.run(6, 'аноним,1', 'Аноним 1', 'аноним 1', '');
    insAuthor.run(7, 'аноним,2', 'Аноним 2', 'аноним 2', '');

    // Author with 0 books must be excluded.
    insAuthor.run(8, 'пустой,автор', 'Пустой Автор', 'пустой автор', 'пустой автор');

    // Link books for alias groups & blank search_name authors
    for (let i = 1; i <= 3; i += 1) {
      insertBookRow({ id: `a1-b${i}`, title: `Ivanov A ${i}`, lang: i === 1 ? 'en' : 'ru' });
      linkAuthor.run(`a1-b${i}`, 1);
    }
    for (let i = 1; i <= 2; i += 1) {
      insertBookRow({ id: `a2-b${i}`, title: `Ivanov B ${i}`, lang: 'ru' });
      linkAuthor.run(`a2-b${i}`, 2);
    }
    for (let i = 1; i <= 2; i += 1) {
      insertBookRow({ id: `a4-b${i}`, title: `Petrov A ${i}`, lang: 'ru' });
      linkAuthor.run(`a4-b${i}`, 4);
      insertBookRow({ id: `a5-b${i}`, title: `Petrov B ${i}`, lang: 'ru' });
      linkAuthor.run(`a5-b${i}`, 5);
    }
    insertBookRow({ id: 'a6-b1', title: 'Anon 1', lang: 'ru' });
    linkAuthor.run('a6-b1', 6);
    insertBookRow({ id: 'a7-b1', title: 'Anon 2', lang: 'en' });
    linkAuthor.run('a7-b1', 7);

    // Seed filler authors so SQLite's planner chooses the partial indexes after ANALYZE
    for (let i = 100; i < 360; i += 1) {
      const sortName = `яфиллер ${String(i).padStart(3, '0')}`;
      insAuthor.run(i, `яфиллер,${i}`, `Яфиллер ${i}`, sortName, sortName);
      const bid = `filler-a-${i}`;
      insertBookRow({ id: bid, title: `Filler ${i}`, lang: 'ru' });
      linkAuthor.run(bid, i);
    }
  })();

  await refreshCatalogBookCounts();
  db.exec('ANALYZE');
  markLibraryDedupProjectionStale();

  assert.equal(authorsAliasCountsReady(), true, 'refreshCatalogBookCounts worker sets authors_alias_counts_ready = 1');

  const rowsById = new Map(
    db.prepare('SELECT id, book_count, is_preferred, alias_book_count FROM authors WHERE id <= 8').all().map((r) => [r.id, r])
  );
  assert.deepEqual(rowsById.get(1), { id: 1, book_count: 3, is_preferred: 1, alias_book_count: 5 });
  assert.deepEqual(rowsById.get(2), { id: 2, book_count: 2, is_preferred: 0, alias_book_count: 5 });
  assert.deepEqual(rowsById.get(3), { id: 3, book_count: 0, is_preferred: 0, alias_book_count: 0 });
  assert.deepEqual(rowsById.get(4), { id: 4, book_count: 2, is_preferred: 0, alias_book_count: 4 });
  assert.deepEqual(rowsById.get(5), { id: 5, book_count: 2, is_preferred: 1, alias_book_count: 4 });
  assert.deepEqual(rowsById.get(6), { id: 6, book_count: 1, is_preferred: 1, alias_book_count: 1 });
  assert.deepEqual(rowsById.get(7), { id: 7, book_count: 1, is_preferred: 1, alias_book_count: 1 });
  assert.deepEqual(rowsById.get(8), { id: 8, book_count: 0, is_preferred: 0, alias_book_count: 0 });

  // Parity across sort/order/letter/langs against fallback SQL (authors_alias_counts_ready = '0')
  const variants = [
    { page: 1, pageSize: 20, sort: 'count', order: '' },
    { page: 1, pageSize: 20, sort: 'count', order: 'asc' },
    { page: 1, pageSize: 20, sort: 'name', order: '' },
    { page: 1, pageSize: 20, sort: 'name', order: 'desc' },
    { page: 1, pageSize: 20, sort: 'name', letter: 'ив' },
    { page: 1, pageSize: 20, sort: 'count', langs: ['ru'] }
  ];
  for (const opts of variants) {
    setMeta('authors_alias_counts_ready', '1');
    markLibraryDedupProjectionStale();
    const fast = listAuthors(opts);

    setMeta('authors_alias_counts_ready', '0');
    markLibraryDedupProjectionStale();
    const fallback = listAuthors(opts);

    assert.deepEqual(fast, fallback, `parity mismatch for ${JSON.stringify(opts)}`);
  }
  setMeta('authors_alias_counts_ready', '1');
  markLibraryDedupProjectionStale();

  // Verify EXPLAIN QUERY PLAN for sort='count' and sort='name' uses partial index, NO TEMP B-TREE, NO correlated subquery
  const prepared = t.mock.method(db, 'prepare');
  const byCount = listAuthors({ page: 1, pageSize: 10, sort: 'count' });
  assert.equal(byCount.items[0].name, 'иванов,иван');
  assert.equal(byCount.items[0].bookCount, 5);
  assert.equal(byCount.items[1].name, 'петров,петр петрович');
  assert.equal(byCount.items[1].bookCount, 4);

  const byName = listAuthors({ page: 1, pageSize: 10, sort: 'name' });
  assert.equal(byName.items[0].name, 'аноним,1');

  const sqls = prepared.mock.calls.map((c) => String(c.arguments[0]));
  const countOrderSql = sqls.find((s) => s.includes('a.alias_book_count DESC, a.sort_name ASC') && s.includes('LIMIT ? OFFSET ?'));
  const nameOrderSql = sqls.find((s) => s.includes('ORDER BY a.sort_name ASC') && s.includes('LIMIT ? OFFSET ?'));
  assert.ok(countOrderSql, 'sort=count must query denormalized alias_book_count');
  assert.ok(nameOrderSql, 'sort=name must query denormalized sort_name');
  for (const [label, sql] of [['count', countOrderSql], ['name', nameOrderSql]]) {
    assert.doesNotMatch(sql, /\bNOT EXISTS\b|a_pref|a_sum/i, `${label} query must have no correlated alias subquery`);
  }
  prepared.mock.restore();

  const countPlan = db.prepare(`EXPLAIN QUERY PLAN ${countOrderSql}`).all(10, 0).map((r) => r.detail).join(' | ');
  const namePlan = db.prepare(`EXPLAIN QUERY PLAN ${nameOrderSql}`).all(10, 0).map((r) => r.detail).join(' | ');
  assert.match(countPlan, /idx_authors_pref_alias_cnt/, `sort=count must walk idx_authors_pref_alias_cnt (got: ${countPlan})`);
  assert.doesNotMatch(countPlan, /TEMP B-TREE/i, `sort=count must not build a TEMP B-TREE (got: ${countPlan})`);
  assert.doesNotMatch(countPlan, /CORRELATED SCALAR SUBQUERY/i, `sort=count must have no correlated subquery (got: ${countPlan})`);

  assert.match(namePlan, /idx_authors_pref_sort_name/, `sort=name must walk idx_authors_pref_sort_name (got: ${namePlan})`);
  assert.doesNotMatch(namePlan, /TEMP B-TREE/i, `sort=name must not build a TEMP B-TREE (got: ${namePlan})`);
  assert.doesNotMatch(namePlan, /CORRELATED SCALAR SUBQUERY/i, `sort=name must have no correlated subquery (got: ${namePlan})`);

  // Incremental update: soft-delete 1 book of author 1 (3 -> 2). Now author 1 (2 books, len 11) ties author 2 (2 books, len 20),
  // so author 2 (longer name) MUST immediately become preferred with alias_book_count = 4!
  adjustCatalogCountsForBook('a1-b1', -1);
  markLibraryDedupProjectionStale();
  const afterDec1 = db.prepare('SELECT id, book_count, is_preferred, alias_book_count FROM authors WHERE id IN (1, 2) ORDER BY id').all();
  assert.deepEqual(afterDec1, [
    { id: 1, book_count: 2, is_preferred: 0, alias_book_count: 4 },
    { id: 2, book_count: 2, is_preferred: 1, alias_book_count: 4 }
  ]);
  // Verify parity with fallback after incremental update
  const incFast = listAuthors({ page: 1, pageSize: 10, sort: 'count' });
  setMeta('authors_alias_counts_ready', '0');
  markLibraryDedupProjectionStale();
  const incFallback = listAuthors({ page: 1, pageSize: 10, sort: 'count' });
  assert.deepEqual(incFast, incFallback, 'incremental adjustCatalogCountsForBook must match fallback SQL');
  setMeta('authors_alias_counts_ready', '1');

  // Restore book (+1): author 1 returns to 3 books -> preferred again with alias_book_count = 5
  adjustCatalogCountsForBook('a1-b1', 1);
  const afterInc1 = db.prepare('SELECT id, book_count, is_preferred, alias_book_count FROM authors WHERE id IN (1, 2) ORDER BY id').all();
  assert.deepEqual(afterInc1, [
    { id: 1, book_count: 3, is_preferred: 1, alias_book_count: 5 },
    { id: 2, book_count: 2, is_preferred: 0, alias_book_count: 5 }
  ]);

  // Test inline fallback path (CATALOG_COUNTS_INLINE=1)
  const prevInline = process.env.CATALOG_COUNTS_INLINE;
  process.env.CATALOG_COUNTS_INLINE = '1';
  try {
    setMeta('authors_alias_counts_ready', '0');
    db.exec('UPDATE authors SET is_preferred = 1, alias_book_count = 0');
    await refreshCatalogBookCounts();
    assert.equal(authorsAliasCountsReady(), true, 'inline fallback must populate and set authors_alias_counts_ready = 1');
    const inlineRow1 = db.prepare('SELECT is_preferred, alias_book_count FROM authors WHERE id = 1').get();
    const inlineRow2 = db.prepare('SELECT is_preferred, alias_book_count FROM authors WHERE id = 2').get();
    assert.deepEqual(inlineRow1, { is_preferred: 1, alias_book_count: 5 });
    assert.deepEqual(inlineRow2, { is_preferred: 0, alias_book_count: 5 });
  } finally {
    if (prevInline === undefined) delete process.env.CATALOG_COUNTS_INLINE;
    else process.env.CATALOG_COUNTS_INLINE = prevInline;
  }
});

test('(b) presentRawLangs() reads catalog_lang_counts without scanning books and stays cached past 60s until invalidated', async (t) => {
  clearAllCatalogData();
  const prevExcluded = getSetting('excluded_languages') || '';
  setSetting('excluded_languages', '');

  db.transaction(() => {
    insertBookRow({ id: 'lang-ru-low', title: 'Ru Low', lang: 'ru' });
    insertBookRow({ id: 'lang-ru-up', title: 'Ru Up', lang: 'RU' });
    insertBookRow({ id: 'lang-en', title: 'En', lang: 'en' });
    insertBookRow({ id: 'lang-empty', title: 'No Lang', lang: '' });
  })();

  await ensureActiveBooksProjection();
  await refreshCatalogBookCounts();
  assert.equal(catalogLangCountsReady(), true);
  clearEnabledContentLangCache();

  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const prepared = t.mock.method(db, 'prepare');

  try {
    const enabled = listEnabledContentLangs();
    assert.deepEqual(enabled, ['en', 'ru']);
    const clause = languageFilterClause('b.lang', 'ru', []);
    assert.deepEqual(clause, { where: 'b.lang IN (?,?)', params: ['ru', 'RU'] });

    const sqlsAfterFirst = prepared.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(
      sqlsAfterFirst.some((sql) => /FROM\s+catalog_lang_counts\b/i.test(sql) && /kind\s*=\s*0/i.test(sql)),
      'presentRawLangs must read from catalog_lang_counts kind = 0'
    );
    assert.deepEqual(
      sqlsAfterFirst.filter((sql) => /\bFROM\s+books\b/i.test(sql)),
      [],
      'presentRawLangs must NOT scan books when catalog_lang_counts is ready'
    );

    // Advance clock well past the old 60s TTL: cache must NOT expire or re-query books!
    const callsBeforeJump = prepared.mock.calls.length;
    now += 10 * 60_000;
    assert.deepEqual(listEnabledContentLangs(), ['en', 'ru']);
    assert.equal(prepared.mock.calls.length, callsBeforeJump, 'catalog_lang_counts-backed cache must not expire on 60s timer');


    db.prepare("INSERT INTO catalog_lang_counts(kind,id,lang,book_count) VALUES(0,0,'fr',1)").run();
    invalidateSettingsCache();
    assert.deepEqual(listEnabledContentLangs(), ['en', 'fr', 'ru'], 'peer settings notification refreshes language counts');
    db.prepare("DELETE FROM catalog_lang_counts WHERE kind=0 AND lang='fr'").run();

    // Invalidate via adjustCatalogCountsForBook (removing the only 'en' book) -> 'en' disappears without scanning books
    adjustCatalogCountsForBook('lang-en', -1);
    const afterAdjust = listEnabledContentLangs();
    assert.deepEqual(afterAdjust, ['ru'], 'adjustCatalogCountsForBook invalidates raw langs cache immediately');

    // Invalidate via excluded_languages change
    setSetting('excluded_languages', 'RU');
    const afterExclude = languageFilterClause('b.lang', 'ru', []);
    assert.deepEqual(afterExclude, { where: 'b.lang = ?', params: ['ru'] });
  } finally {
    prepared.mock.restore();
    setSetting('excluded_languages', prevExcluded);
    clearEnabledContentLangCache();
  }
});

test('(c) browseCountQuery uses direct COUNT(DISTINCT) for selective sargable filters and caches unfiltered excess-edition delta', async (t) => {
  clearAllCatalogData();
  const prevExcluded = getSetting('excluded_languages') || '';
  setSetting('excluded_languages', '');

  // Seed > 520 active books so projection uses BROWSE_FROM_PROJECTION (not SMALL_PROJECTION <= 512)
  db.transaction(() => {
    // 10 works in year 2024, title_sort 'alpha ...', format 'epub', lib_rate 5 — each with 2 editions (20 rows, 10 works)
    for (let i = 0; i < 10; i += 1) {
      const title = `Alpha Work ${String(i).padStart(2, '0')}`;
      const titleSort = title.toLowerCase();
      insertBookRow({
        id: `bc-alpha-${i}-a`,
        title,
        titleSort,
        authorSort: `alpha author ${i}`,
        ext: 'epub',
        date: '2024-06-15',
        libRate: 5,
        lang: 'ru'
      });
      insertBookRow({
        id: `bc-alpha-${i}-b`,
        title,
        titleSort,
        authorSort: `alpha author ${i}`,
        ext: 'epub',
        date: '2024-06-16',
        libRate: 5,
        lang: 'ru'
      });
    }
    // 550 filler works in other years, 'zeta ...', format 'fb2', lib_rate 2 (50 of them have a 2nd edition -> 600 rows, 550 works)
    for (let i = 0; i < 550; i += 1) {
      const title = `Zeta Filler ${String(i).padStart(3, '0')}`;
      const titleSort = title.toLowerCase();
      insertBookRow({
        id: `bc-zeta-${i}-a`,
        title,
        titleSort,
        authorSort: `zeta author ${i}`,
        ext: 'fb2',
        date: `2020-01-${String(1 + (i % 28)).padStart(2, '0')}`,
        libRate: 2,
        lang: 'ru'
      });
      if (i < 50) {
        insertBookRow({
          id: `bc-zeta-${i}-b`,
          title,
          titleSort,
          authorSort: `zeta author ${i}`,
          ext: 'fb2',
          date: `2020-02-${String(1 + (i % 28)).padStart(2, '0')}`,
          libRate: 2,
          lang: 'ru'
        });
      }
    }
  })();

  // Total rows = 20 + 600 = 620. Total distinct works = 10 + 550 = 560. Excess editions = 60.
  setMeta('catalog_distinct_exts', '');
  await ensureActiveBooksProjection();
  assert.equal(isActiveBooksProjectionFresh(), true);
  db.exec('ANALYZE');
  markLibraryDedupProjectionStale();

  // 1) Selective sargable filters: year, letter, format, minRate
  const selectiveCases = [
    { label: 'year=2024', opts: { year: 2024 }, expected: 10 },
    { label: 'letter=alpha', opts: { letter: 'alpha' }, expected: 10 },
    { label: 'format=epub', opts: { format: 'epub' }, expected: 10 },
    { label: 'minRate=5', opts: { minRate: 5 }, expected: 10 }
  ];

  for (const tc of selectiveCases) {
    markLibraryDedupProjectionStale();
    const prepared = t.mock.method(db, 'prepare');
    let res;
    try {
      res = searchCatalog({ query: '', groupEditions: true, page: 1, pageSize: 24, ...tc.opts });
    } finally {
      prepared.mock.restore();
    }
    assert.equal(res.total, tc.expected, `${tc.label}: grouped total must match exact distinct works`);
    const sqls = prepared.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(
      sqls.some((sql) => /SELECT COUNT\(DISTINCT\s+CASE WHEN COALESCE/i.test(sql)),
      `${tc.label}: selective filter must use direct COUNT(DISTINCT editionKey)`
    );
    assert.deepEqual(
      sqls.filter((sql) => /WITH pairs AS MATERIALIZED/i.test(sql)),
      [],
      `${tc.label}: selective filter must NOT scan books with WITH pairs AS MATERIALIZED`
    );
  }

  // 2) Unfiltered grouped browse: caches excess-edition delta across _browseTotalMemo expiry/eviction
  //    and invalidates on clearRuntimeQueryCaches() (markLibraryDedupProjectionStale).
  markLibraryDedupProjectionStale();
  let now = 1_900_000_000_000;
  t.mock.method(Date, 'now', () => now);

  // First call: cold -> computes exact 560 via pairs and records excess delta (60)
  const firstSqls = [];
  const p1 = t.mock.method(db, 'prepare');
  let firstRes;
  try {
    firstRes = searchCatalog({ query: '', groupEditions: true, page: 1, pageSize: 24 });
    firstSqls.push(...p1.mock.calls.map((c) => String(c.arguments[0])));
  } finally {
    p1.mock.restore();
  }
  assert.equal(firstRes.total, 560, 'unfiltered grouped total = 620 rows - 60 excess editions = 560');
  assert.ok(firstSqls.some((sql) => /WITH pairs AS MATERIALIZED/i.test(sql)), 'cold unfiltered count computes excess delta once');

  // Evict unfiltered entry from the 64-entry _browseTotalMemo WITHOUT resetting catalog generation
  for (let i = 0; i < 66; i += 1) {
    searchCatalog({ query: '', groupEditions: false, letter: `zz${i}`, page: 1, pageSize: 1 });
  }

  // Re-run unfiltered grouped browse in the SAME catalog generation: must reuse cached excess delta (NO pairs scan!)
  const cachedSqls = [];
  const p2 = t.mock.method(db, 'prepare');
  let secondRes;
  try {
    secondRes = searchCatalog({ query: '', groupEditions: true, page: 1, pageSize: 24 });
    cachedSqls.push(...p2.mock.calls.map((c) => String(c.arguments[0])));
  } finally {
    p2.mock.restore();
  }
  assert.equal(secondRes.total, 560, 'cached excess delta produces exact unfiltered grouped total');
  assert.deepEqual(
    cachedSqls.filter((sql) => /WITH pairs AS MATERIALIZED/i.test(sql)),
    [],
    'second unfiltered count in same generation must reuse cached excess delta without WITH pairs AS MATERIALIZED'
  );
  assert.ok(
    cachedSqls.some((sql) => /SELECT MAX\(0,\s*\(SELECT COUNT\(\*\) AS count FROM active_book_ids\)\s*-\s*\?\)\s*AS count/i.test(sql)),
    'cached excess delta subtracts cached excess from active_book_ids count'
  );

  // Also test stale recount / warmBrowseTotal path after TTL expiry
  now += PAGE_CACHE_TTL_MS + 1000;
  await warmBrowseTotal({ groupEditions: true });

  // Mutate catalog: add a 3rd edition of an existing work -> excess increases from 60 to 61, total works stays 560!
  insertBookRow({
    id: 'bc-alpha-0-c',
    title: 'Alpha Work 00',
    titleSort: 'alpha work 00',
    authorSort: 'alpha author 0',
    ext: 'mobi',
    date: '2024-06-17',
    libRate: 5,
    lang: 'ru'
  });
  // Invalidate runtime caches (bumps catalog generation & clears _unfilteredExcessDelta)
  markLibraryDedupProjectionStale();

  const expectedAfterMut = Number(
    db.prepare(`SELECT COUNT(DISTINCT ${editionKey('b')}) AS c FROM active_books b`).get().c
  );
  assert.equal(expectedAfterMut, 560);

  const afterMutSqls = [];
  const p3 = t.mock.method(db, 'prepare');
  let afterMutRes;
  try {
    afterMutRes = searchCatalog({ query: '', groupEditions: true, page: 1, pageSize: 24 });
    afterMutSqls.push(...p3.mock.calls.map((c) => String(c.arguments[0])));
  } finally {
    p3.mock.restore();
  }
  assert.equal(afterMutRes.total, 560, 'after clearRuntimeQueryCaches(), new excess delta (61) keeps total exact at 560');
  assert.ok(
    afterMutSqls.some((sql) => /WITH pairs AS MATERIALIZED/i.test(sql)),
    'after invalidation, unfiltered grouped count recomputes excess delta cleanly'
  );

  // Split a pair, merge both copies under a new name, then split by co-author.
  const { updateBookMetadata, searchCatalogAsync } = await import('../src/inpx.js');
  const prepared = t.mock.method(db, 'prepare');
  try {
    for (const [suffix, authors, total] of [['a', 'Writer', 561], ['b', 'Writer', 560], ['b', 'Writer:Other', 561]]) {
      assert.ok(updateBookMetadata('bc-zeta-0-' + suffix, { title: '000 New', authors, lang: 'ru' }));
      const page = await searchCatalogAsync({ query: '', groupEditions: true, pageSize: 24 });
      assert.equal(page.total, total);
      assert.equal(page.items[0].title, '000 New');
      assert.equal(page.items[0].editionCount ?? 1, total === 560 ? 2 : 1);
      assert.equal(searchCatalog({ query: '', groupEditions: true }).total, total);
    }
    assert.ok(!prepared.mock.calls.some(c => /WITH pairs AS MATERIALIZED/i.test(c.arguments[0])));
  } finally {
    prepared.mock.restore();
  }

  setSetting('excluded_languages', prevExcluded);
});

test('(d) query-worker PRAGMA temp_store = MEMORY, 4 GiB RAM gating, lane classification, and clean shutdown', async () => {
  stopQueryWorker();

  // 1) Verify PRAGMA temp_store = MEMORY (2) inside the query worker
  const pragmaRow = await queryAsync('PRAGMA temp_store', [], { mode: 'get', lane: 'interactive' });
  assert.equal(Number(pragmaRow?.temp_store), 2, 'query-worker must set PRAGMA temp_store = MEMORY (2)');

  // 2) Verify 1.5 GiB 2-lane gating and 4 GiB mmap gating on resolveQueryPoolConfig
  const prevEnvMmap = process.env.QUERY_WORKER_MMAP_MB;
  delete process.env.QUERY_WORKER_MMAP_MB;
  try {
    const lowRam1g = resolveQueryPoolConfig(1 * 1024 ** 3);
    assert.equal(lowRam1g.has4GiB, false);
    assert.equal(lowRam1g.lanes, 1, '1 GiB host must stay on 1 query worker');
    assert.equal(lowRam1g.mmapMb, 0, '1 GiB host must keep worker mmapMb = 0');

    const lowRam2g = resolveQueryPoolConfig(2 * 1024 ** 3);
    assert.equal(lowRam2g.has4GiB, false);
    assert.equal(lowRam2g.lanes, 2, '2 GiB host enables 2-lane query pool (>= 1.5 GiB)');
    assert.equal(lowRam2g.mmapMb, 0, '2 GiB host must keep worker mmapMb = 0');

    const lowRam3g = resolveQueryPoolConfig(4 * 1024 ** 3 - 1);
    assert.equal(lowRam3g.has4GiB, false);
    assert.equal(lowRam3g.lanes, 2, '3 GiB host enables 2-lane query pool (>= 1.5 GiB)');
    assert.equal(lowRam3g.mmapMb, 0, '< 4 GiB host must keep worker mmapMb = 0');

    const ram4g = resolveQueryPoolConfig(4 * 1024 ** 3);
    assert.equal(ram4g.has4GiB, true);
    assert.equal(ram4g.lanes, 2, '>= 4 GiB host enables 2-lane query pool');
    assert.ok(ram4g.mmapMb >= 0 && ram4g.mmapMb <= 512, 'worker mmapMb must be bounded <= 512 MB');
  } finally {
    if (prevEnvMmap !== undefined) process.env.QUERY_WORKER_MMAP_MB = prevEnvMmap;
  }

  // 3) Verify lane classification
  assert.equal(
    resolveQueryLane('SELECT c.name, COUNT(DISTINCT id) AS n FROM authors c WHERE c.name IN (SELECT value FROM json_each(?)) GROUP BY c.name'),
    'interactive',
    'countSuggestedWorks (json_each) routes to interactive lane'
  );
  assert.equal(
    resolveQueryLane('SELECT SUBSTR(c.search_name, 1, ?) AS prefix, COUNT(*) AS count FROM authors c WHERE c.book_count > 0 GROUP BY prefix'),
    'interactive',
    'getAlphaIndex routes to interactive lane'
  );
  assert.equal(
    resolveQueryLane('SELECT g, COUNT(DISTINCT book_id) AS c FROM (SELECT bg.book_id, gc.name AS g FROM book_genres bg JOIN genres_catalog gc ON gc.id = bg.genre_id JOIN active_books b ON b.id = bg.book_id) GROUP BY g'),
    'heavy',
    'getGenreGroupBookCountsAsync routes to heavy lane'
  );
  assert.equal(
    resolveQueryLane('WITH pairs AS MATERIALIZED (SELECT author_sort, title_sort FROM books GROUP BY author_sort, title_sort HAVING COUNT(*) > 1) SELECT COUNT(*) AS count FROM pairs'),
    'heavy',
    'browseCountQuery pairs scan routes to heavy lane'
  );
  assert.equal(resolveQueryLane('SELECT 1', 'heavy'), 'heavy', 'explicit lane override is respected');
  assert.equal(resolveQueryLane('SELECT COUNT(*) AS c FROM books', 'interactive'), 'interactive', 'explicit interactive override is respected');

  // 4) On >= 4 GiB hosts, verify interactive lane is NOT HoL-blocked by heavy lane and both workers shut down cleanly
  if (os.totalmem() >= 4 * 1024 ** 3) {
    const heavyPragma = await queryAsync('PRAGMA temp_store', [], { mode: 'get', lane: 'heavy' });
    assert.equal(Number(heavyPragma?.temp_store), 2, 'heavy worker also sets PRAGMA temp_store = MEMORY (2)');
    assert.deepEqual(getQueryPoolStats().activeLanes.sort(), ['heavy', 'interactive']);

    const slowHeavy = `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1500000) SELECT COUNT(*) AS n FROM c`;
    const heavyPromise = queryAsync(slowHeavy, [], { mode: 'get', lane: 'heavy' });
    const t0 = Date.now();
    const fastRes = await queryAsync('SELECT 42 AS answer', [], { mode: 'get', lane: 'interactive' });
    const interactiveMs = Date.now() - t0;
    assert.equal(fastRes.answer, 42);
    assert.ok(interactiveMs < 2000, `interactive lane should respond quickly without HoL blocking (took ${interactiveMs}ms)`);
    const heavyRes = await heavyPromise;
    assert.equal(heavyRes.n, 1500000);
  }

  // 5) Clean shutdown terminates all workers
  stopQueryWorker();
  assert.deepEqual(getQueryPoolStats().activeLanes, [], 'stopQueryWorker must terminate all lane workers');
  assert.equal(getQueryPoolStats().pendingCount, 0);
});

test('failed structured clone leaves no pending worker timeout', async () => {
  const before = getQueryPoolStats().pendingCount;
  await assert.rejects(queryAsync('SELECT ?', [() => {}]), { name: 'DataCloneError' });
  assert.equal(getQueryPoolStats().pendingCount, before);
});

test('direct book mutations invalidate warmed language counts', async () => {
  clearAllCatalogData();
  insertBookRow({ id: 'raw-lang', title: 'Lang', lang: 'ru' });
  await ensureActiveBooksProjection();
  for (const [expected, sql, next] of [
    [['ru'], "UPDATE books SET lang='en' WHERE id='raw-lang'", ['en']],
    [['en'], "DELETE FROM books WHERE id='raw-lang'", []]
  ]) {
    await refreshCatalogBookCounts();
    assert.deepEqual(listEnabledContentLangs(), expected);
    db.exec(sql);
    assert.deepEqual(listEnabledContentLangs(), next);
  }
});

test('fallback languages follow active books after soft deletion and repeated direct changes', async () => {
  clearAllCatalogData();
  insertBookRow({ id: 'keep-lang', lang: 'ru' });
  insertBookRow({ id: 'drop-lang', lang: 'ru' });
  insertBookRow({ id: 'offline-lang', lang: 'fr' });
  const { softDeleteBook } = await import('../src/inpx.js');
  const off = db.prepare("INSERT INTO sources(name,type,path,enabled) VALUES('offline','folder','/offline',0)").run();
  db.prepare("UPDATE books SET source_id=? WHERE id='offline-lang'").run(off.lastInsertRowid);
  await ensureActiveBooksProjection();
  await refreshCatalogBookCounts();
  assert.deepEqual(listEnabledContentLangs(), ['ru']);
  assert.equal(softDeleteBook('drop-lang'), 1);
  assert.deepEqual(listEnabledContentLangs(), ['ru']);
  for (const lang of ['en', 'de']) {
    db.prepare("UPDATE books SET lang=? WHERE id='keep-lang'").run(lang);
    assert.deepEqual(listEnabledContentLangs(), [lang]);
  }
  db.prepare('UPDATE sources SET enabled=1 WHERE id=?').run(off.lastInsertRowid);
  assert.deepEqual(listEnabledContentLangs(), ['de', 'fr']);

  // During a bulk rebuild the index may disappear after the fast statement was cached.
  db.exec('DROP INDEX idx_books_lang');
  try {
    db.prepare("UPDATE books SET lang='en' WHERE id='keep-lang'").run();
    clearEnabledContentLangCache();
    assert.deepEqual(listEnabledContentLangs(), ['en', 'fr']);
  } finally {
    ensureSchemaIndexes({ sync: true });
  }
});

test('single-book edits match a full recount across language, genre and source filters', async () => {
  const { updateBookMetadata } = await import('../src/inpx.js');
  const { rebuildActiveBooksView, getLibraryStatsSnapshot } = await import('../src/db.js');
  clearAllCatalogData();
  insertBookRow({ id: 'target' });
  insertBookRow({ id: 'hidden' });
  const offline = db.prepare("INSERT INTO sources(name,type,path,enabled) VALUES('disabled','folder','/disabled',0)").run();
  db.prepare("UPDATE books SET source_id=? WHERE id='hidden'").run(offline.lastInsertRowid);
  setSetting('excluded_genres', 'blocked');
  setSetting('excluded_languages', 'fr');
  await rebuildActiveBooksView();
  try {
    await refreshCatalogBookCounts();
    const counts = () => ({
      authors: db.prepare('SELECT id, book_count, alias_book_count, is_preferred FROM authors ORDER BY id').all(),
      series: db.prepare('SELECT id, book_count FROM series_catalog ORDER BY id').all(),
      genres: db.prepare('SELECT id, book_count FROM genres_catalog ORDER BY id').all(),
      langs: db.prepare('SELECT * FROM catalog_lang_counts WHERE book_count > 0 ORDER BY kind,id,lang').all(),
      distinct: getMeta('catalog_distinct_langs'),
      stats: getLibraryStatsSnapshot()
    });
    const edit = (lang, genres, authors = 'First', id = 'target') => {
      assert.ok(updateBookMetadata(id, { title: id, authors, series: ['One', 'Two'], lang, genres }));
      assert.equal(getMeta('catalog_lang_counts_live'), '1');
    };
    edit('en', 'sf');
    edit('en', 'sf');
    edit('de', 'sf', 'Second', 'hidden');
    assert.deepEqual(listEnabledContentLangs(), ['en']);
    edit('en', 'blocked');
    assert.deepEqual(listEnabledContentLangs(), []);
    edit('en', 'sf');
    assert.deepEqual(listEnabledContentLangs(), ['en']);
    edit('fr', 'sf');
    assert.deepEqual(listEnabledContentLangs(), []);
    edit('de', 'detective', 'Second');
    assert.deepEqual(listEnabledContentLangs(), ['de']);
    const incremental = counts();
    await refreshCatalogBookCounts();
    assert.deepEqual(incremental, counts());
  } finally {
    setSetting('excluded_genres', '');
    setSetting('excluded_languages', '');
    await rebuildActiveBooksView();
  }
});
