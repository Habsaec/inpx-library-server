import {
  db,
  getMeta,
  setMeta,
  refreshCatalogBookCounts,
  invalidateBooksFtsHealthCache,
  scheduleBootFtsRecoveryIfNeeded
} from './db.js';
import { queryAsync } from './services/query-pool.js';
import { appendStemmedSearchTokens } from './search-stem.js';
import { createSortKey } from './text-normalize.js';
import {
  splitFacetValues,
  authorSortKey,
  authorDisplayName,
  authorSearchName,
  seriesDisplayName,
  seriesSortName,
  seriesSearchName,
  seriesCatalogKey,
  genreDisplayName,
  genreSortName,
  genreSearchName,
  resolvePrimaryAuthor,
  splitSeriesQualifier,
  seriesQualifierMatchesSurnames
} from './catalog-normalize.js';
import { formatGenreLabel } from './genre-map.js';

/** Порции фоновой подкачки полей поиска — не блокируют весь Node (иначе сайт «висит» на большой БД). */
// Keep chunks small to avoid long event-loop stalls on large databases.
const CATALOG_BACKFILL_CHUNK = 250;
const BOOK_SEARCH_BACKFILL_CHUNK = 40;

const SERIES_KEY_MERGE_META = 'series_key_merge_v1';
const GENERIC_SERIES_QUALIFIERS = new Set([
  'межавторская серия',
  'межавторский цикл',
  'межавторский сборник',
  'цикл',
  'серия'
]);
const QUALIFIER_MERGE_FP_KEY = 'series_qualifier_merge_fp';
const QUALIFIER_MERGE_PID_KEY = 'series_qualifier_merge_pid';

export function createInpxCatalogMaintenanceStore({
  indexState,
  isClusterIndexActive,
  isProcessAlive,
  clearRuntimeQueryCaches,
  rebuildTitleTokenDictionary,
  buildAuthorsSearchField
}) {
  let _qualifierMergeRunning = false;

  /**
   * One-time: English genre names joined genres_catalog.search_name (genre list filter q=) after
   * the catalog was indexed. genres_catalog is a few hundred rows — one short transaction.
   */
  function refreshGenreSearchNames() {
    if (getMeta('genre_search_en_v1') === 'done' || indexState.active) return 0;
    const rows = db.prepare('SELECT id, name, search_name AS searchName FROM genres_catalog').all();
    const update = db.prepare('UPDATE genres_catalog SET search_name = ? WHERE id = ?');
    let changed = 0;
    db.transaction(() => {
      for (const row of rows) {
        const searchName = genreSearchName(row.name);
        if (searchName !== row.searchName) {
          update.run(searchName, row.id);
          changed += 1;
        }
      }
    })();
    setMeta('genre_search_en_v1', 'done');
    return changed;
  }

  /**
   * One-time: series written before `seriesCatalogKey` (plain lower-case) that fold to the same key
   * («Линия грёз» / «линия грез.») become one `series_catalog` row. Order matters: book_series and
   * favorite_series are repointed to the winner BEFORE the loser row is deleted (both are
   * ON DELETE CASCADE — deleting first would silently drop users' favorites). Chunked by groups with
   * setImmediate yields; `books.series` text and user data are untouched.
   */
  function mergeSeriesCatalogByKey() {
    if (getMeta(SERIES_KEY_MERGE_META) === 'done') return Promise.resolve(0);
    if (indexState.active) {
      setTimeout(() => { mergeSeriesCatalogByKey().catch(() => {}); }, 5000);
      return Promise.resolve(0);
    }
    const groups = new Map();
    for (const row of db.prepare('SELECT id, name, search_name AS searchName, book_count AS bookCount FROM series_catalog').iterate()) {
      const key = seriesCatalogKey(row.name);
      const list = groups.get(key);
      if (list) list.push(row); else groups.set(key, [row]);
    }
    const todo = [...groups].filter(([key, rows]) => rows.length > 1 || rows[0].name !== key);
    if (!todo.length) {
      setMeta(SERIES_KEY_MERGE_META, 'done');
      return Promise.resolve(0);
    }
    const repointLinks = db.prepare('UPDATE OR IGNORE book_series SET series_id = ? WHERE series_id = ?');
    const dropLinks = db.prepare('DELETE FROM book_series WHERE series_id = ?');
    const repointFavs = db.prepare('UPDATE OR IGNORE favorite_series SET series_id = ? WHERE series_id = ?');
    const dropFavs = db.prepare('DELETE FROM favorite_series WHERE series_id = ?');
    const dropSeries = db.prepare('DELETE FROM series_catalog WHERE id = ?');
    const renameSeries = db.prepare('UPDATE series_catalog SET name = ?, search_name = ? WHERE id = ?');
    const mergeGroup = db.transaction(([key, rows]) => {
      rows.sort((a, b) => (Number(b.bookCount) || 0) - (Number(a.bookCount) || 0) || a.id - b.id);
      const [winner, ...losers] = rows;
      const names = new Set(String(winner.searchName || '').split(' | ').filter(Boolean));
      for (const loser of losers) {
        repointLinks.run(winner.id, loser.id);
        dropLinks.run(loser.id);
        repointFavs.run(winner.id, loser.id);
        dropFavs.run(loser.id);
        dropSeries.run(loser.id);
        for (const part of String(loser.searchName || '').split(' | ')) if (part) names.add(part);
      }
      renameSeries.run(key, [...names].join(' | '), winner.id);
    });
    console.log(`[series] merging ${todo.length} series name groups by normalized key…`);
    let index = 0;
    let merged = 0;
    return new Promise((resolve) => {
      const step = async () => {
        try {
          if (indexState.active) { setTimeout(step, 5000); return; }
          /* Бюджет по времени, а не по числу групп: группа с тысячами связей — секунды блокировки. */
          const sliceEnd = Date.now() + 40;
          while (index < todo.length && Date.now() < sliceEnd) {
            mergeGroup(todo[index]);
            merged += todo[index][1].length - 1;
            index += 1;
          }
          if (index < todo.length) { setTimeout(step, 15); return; }
          setMeta(SERIES_KEY_MERGE_META, 'done');
          clearRuntimeQueryCaches();
          if (merged) await refreshCatalogBookCounts();
          console.log(`[series] merged ${merged} duplicate series rows`);
          resolve(merged);
        } catch (error) {
          console.error('[series] merge failed:', error.message);
          resolve(0);
        }
      };
      setImmediate(step);
    });
  }

  function claimQualifierMerge() {
    return db.transaction(() => {
      const owner = Number(getMeta(QUALIFIER_MERGE_PID_KEY));
      if (owner !== process.pid && isProcessAlive(owner)) return false;
      setMeta(QUALIFIER_MERGE_PID_KEY, String(process.pid));
      return true;
    }).immediate();
  }

  /** What the merge decisions depend on: the last index pass and the set of series rows. */
  function qualifierMergeFingerprint() {
    const row = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS maxId FROM series_catalog').get();
    return `v1|${getMeta('indexed_at') || ''}|${row.n}|${row.maxId}`;
  }

  /**
   * Whether an index pass holds the catalog right now. `indexState.active` is process-local, so the
   * boot merge in `scripts/merge-series-qualifiers.js` also has to read the cluster lock in `meta`:
   * without it a child process merged series while the server was indexing the same catalog.
   */
  function indexRunActive() {
    return indexState.active || isClusterIndexActive();
  }

  /**
   * Flibusta disambiguates same-named series with a suffix: «Вечная война» / «Вечная война [Винокуров]»,
   * «Дозоры» / «Дозоры. Лукьяненко» / «Дозоры [межавторская серия]». The suffixed row is folded into the bare
   * series when the qualifier is generic («межавторская серия») or names an author found in BOTH series
   * (so «Вечная война [Карелин]» stays apart from Винокуров's). Runs at boot and after every index pass
   * (the indexers recreate the suffixed row); links and favorites move before the row is deleted.
   */
  async function mergeSeriesQualifierDuplicates() {
    if (_qualifierMergeRunning || indexRunActive()) return 0;
    /* Nothing indexed and no series row added or removed since the last full pass: the ~17k author lookups below
       would give the same answers. They used to run at every boot (≈ 60 s of event-loop stalls on a cold disk). */
    if (getMeta(QUALIFIER_MERGE_FP_KEY) === qualifierMergeFingerprint()) return 0;
    if (!claimQualifierMerge()) return 0;
    _qualifierMergeRunning = true;
    try {
      const indexedAt = getMeta('indexed_at');
      const indexChanged = () => indexRunActive() || getMeta('indexed_at') !== indexedAt;
      const markComplete = db.transaction(() => {
        if (!indexChanged()) setMeta(QUALIFIER_MERGE_FP_KEY, qualifierMergeFingerprint());
      });
      const candidates = [];
      for (const row of db.prepare(`
        SELECT id, name, display_name AS displayName, search_name AS searchName FROM series_catalog
        WHERE display_name LIKE '%[%]' OR display_name LIKE '%(%)' OR display_name LIKE '%. %'
      `).iterate()) {
        const parts = splitSeriesQualifier(row.displayName);
        if (parts && parts.base !== row.name) candidates.push({ ...row, ...parts });
      }
      if (!candidates.length) {
        markComplete.immediate();
        return 0;
      }
      const selectBase = db.prepare('SELECT id, search_name AS searchName FROM series_catalog WHERE name = ?');
      const surnamesSql = `
        SELECT DISTINCT substr(a.name, 1, instr(a.name || ',', ',') - 1) AS surname
        FROM book_series bs JOIN book_authors ba ON ba.book_id = bs.book_id JOIN authors a ON a.id = ba.author_id
        WHERE bs.series_id = ? LIMIT 600
      `;
      /* Read on the query worker (a big base series is thousands of random page reads); a base such as «Рассказы»
         is shared by hundreds of suffixed rows, so its surnames are read once per pass. */
      const surnamesMemo = new Map();
      const surnamesOf = (seriesId) => {
        let job = surnamesMemo.get(seriesId);
        if (!job) {
          job = queryAsync(surnamesSql, [seriesId], { lane: 'heavy', priority: 'background' })
            .then((rows) => rows.map((r) => seriesCatalogKey(r.surname)));
          surnamesMemo.set(seriesId, job);
        }
        return job;
      };
      const forgetSurnames = (seriesId) => surnamesMemo.delete(seriesId);
      const repointLinks = db.prepare('UPDATE OR IGNORE book_series SET series_id = ? WHERE series_id = ?');
      const dropLinks = db.prepare('DELETE FROM book_series WHERE series_id = ?');
      const repointFavs = db.prepare('UPDATE OR IGNORE favorite_series SET series_id = ? WHERE series_id = ?');
      const dropFavs = db.prepare('DELETE FROM favorite_series WHERE series_id = ?');
      const dropSeries = db.prepare('DELETE FROM series_catalog WHERE id = ?');
      const setSearch = db.prepare('UPDATE series_catalog SET search_name = ? WHERE id = ?');
      const mergeInto = db.transaction((base, loser) => {
        // Check under the same SQLite write lock used to claim index_active.
        if (indexChanged()) return false;
        repointLinks.run(base.id, loser.id);
        dropLinks.run(loser.id);
        repointFavs.run(base.id, loser.id);
        dropFavs.run(loser.id);
        dropSeries.run(loser.id);
        const names = new Set(String(base.searchName || '').split(' | ').filter(Boolean));
        for (const part of String(loser.searchName || '').split(' | ')) if (part) names.add(part);
        setSearch.run([...names].join(' | '), base.id);
        return true;
      });
      let merged = 0;
      let interrupted = false;
      let sliceEnd = Date.now() + 40;
      for (let i = 0; i < candidates.length; i += 1) {
        if (Date.now() >= sliceEnd) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          sliceEnd = Date.now() + 40;
        }
        if (indexRunActive()) { interrupted = true; break; }
        const loser = candidates[i];
        let base = selectBase.get(loser.base);
        if (!base || base.id === loser.id) continue;
        let ok = GENERIC_SERIES_QUALIFIERS.has(loser.qualifier);
        if (!ok) {
          const mine = await surnamesOf(loser.id);
          const theirs = await surnamesOf(base.id);
          ok = seriesQualifierMatchesSurnames(loser.qualifier, mine)
            && seriesQualifierMatchesSurnames(loser.qualifier, theirs);
          if (indexRunActive()) { interrupted = true; break; }
          // the awaits above let other code run: take the base row as it is now
          base = selectBase.get(loser.base);
          if (!base || base.id === loser.id) continue;
        }
        if (!ok) continue;
        if (!mergeInto.immediate(base, loser)) { interrupted = true; break; }
        forgetSurnames(base.id); // it now has the loser's authors too
        merged += 1;
      }
      if (!interrupted) markComplete.immediate();
      if (merged) {
        clearRuntimeQueryCaches();
        await refreshCatalogBookCounts();
        console.log(`[series] folded ${merged} suffixed duplicate series`);
      }
      return merged;
    } finally {
      _qualifierMergeRunning = false;
      db.prepare('DELETE FROM meta WHERE key = ? AND value = ?').run(QUALIFIER_MERGE_PID_KEY, String(process.pid));
    }
  }

  /**
   * Одноразовая миграция: нормализация ё→е и пересчёт display/sort/search полей
   * для каталогов (авторы, серии, жанры) и книг.
   *
   * Запускается при старте только если миграция ещё не завершена (проверяет мета-флаги).
   * Также вызывается после завершения полной индексации.
   * Работает порциями через setImmediate — не блокирует HTTP.
   */
  function backfillCatalogSearchFields() {
    const catalogDone = getMeta('catalog_normalization_v1') === 'done';
    const booksDone = getMeta('yo_normalization_v1') === 'done';
    const stemsDone = getMeta('search_stems_v1') === 'done';

    if (catalogDone && booksDone && stemsDone) {
      return;
    }

    /** Параллельно с индексацией — те же UPDATE по books/authors → очередь к SQLite и «подвисание». */
    if (indexState.active) {
      setTimeout(() => backfillCatalogSearchFields(), 2000);
      return;
    }

    console.log('[backfill] Запуск фоновой нормализации полей поиска…');

    const updateAuthor = db.prepare(`
      UPDATE authors
      SET display_name = ?, sort_name = ?, search_name = ?
      WHERE id = ?
    `);
    const updateSeries = db.prepare(`
      UPDATE series_catalog
      SET display_name = ?, sort_name = ?, search_name = ?
      WHERE id = ?
    `);
    const updateGenre = db.prepare(`
      UPDATE genres_catalog
      SET display_name = ?, sort_name = ?, search_name = ?
      WHERE id = ?
    `);
    const selectAuthors = db.prepare(`
      SELECT id, name, display_name AS displayName, sort_name AS sortName, search_name AS searchName
      FROM authors WHERE id > ? ORDER BY id LIMIT ?
    `);
    const selectSeries = db.prepare(`
      SELECT id, name, display_name AS displayName, sort_name AS sortName, search_name AS searchName
      FROM series_catalog WHERE id > ? ORDER BY id LIMIT ?
    `);
    const selectGenres = db.prepare(`
      SELECT id, name, display_name AS displayName, sort_name AS sortName, search_name AS searchName
      FROM genres_catalog WHERE id > ? ORDER BY id LIMIT ?
    `);

    function runAuthorsChunk(lastId, done) {
      if (indexState.active) {
        setTimeout(() => runAuthorsChunk(lastId, done), 2000);
        return;
      }
      const authorRows = selectAuthors.all(lastId, CATALOG_BACKFILL_CHUNK);
      for (const row of authorRows) {
        const displayName = authorDisplayName(row.name);
        const sortName = createSortKey(authorSortKey(row.name));
        const searchName = authorSearchName(row.name);
        if (row.displayName !== displayName || row.sortName !== sortName || row.searchName !== searchName) {
          updateAuthor.run(displayName, sortName, searchName, row.id);
        }
      }
      if (!authorRows.length) {
        done();
        return;
      }
      const next = authorRows[authorRows.length - 1].id;
      setTimeout(() => runAuthorsChunk(next, done), 8);
    }

    function runSeriesChunk(lastId, done) {
      if (indexState.active) {
        setTimeout(() => runSeriesChunk(lastId, done), 2000);
        return;
      }
      const seriesRows = selectSeries.all(lastId, CATALOG_BACKFILL_CHUNK);
      for (const row of seriesRows) {
        const displayName = seriesDisplayName(row.name);
        const sortName = seriesSortName(row.name);
        const searchName = seriesSearchName(row.name);
        if (row.displayName !== displayName || row.sortName !== sortName || row.searchName !== searchName) {
          updateSeries.run(displayName, sortName, searchName, row.id);
        }
      }
      if (!seriesRows.length) {
        done();
        return;
      }
      const next = seriesRows[seriesRows.length - 1].id;
      setTimeout(() => runSeriesChunk(next, done), 8);
    }

    function runGenresChunk(lastId, done) {
      if (indexState.active) {
        setTimeout(() => runGenresChunk(lastId, done), 2000);
        return;
      }
      const genreRows = selectGenres.all(lastId, CATALOG_BACKFILL_CHUNK);
      for (const row of genreRows) {
        const displayName = genreDisplayName(row.name);
        const sortName = genreSortName(row.name);
        const searchName = genreSearchName(row.name);
        if (row.displayName !== displayName || row.sortName !== sortName || row.searchName !== searchName) {
          updateGenre.run(displayName, sortName, searchName, row.id);
        }
      }
      if (!genreRows.length) {
        done();
        return;
      }
      const next = genreRows[genreRows.length - 1].id;
      setTimeout(() => runGenresChunk(next, done), 8);
    }

    const selectBooksChunk = db.prepare(`
      SELECT rowid, id, title, authors, genres, series, keywords,
             (SELECT search_suffix FROM book_works WHERE book_id = books.id) AS workSearch,
             title_search AS titleSearch, authors_search AS authorsSearch,
             series_search AS seriesSearch, genres_search AS genresSearch,
             keywords_search AS keywordsSearch,
             title_sort AS titleSort, author_sort AS authorSort, series_sort AS seriesSort
      FROM books WHERE rowid > ? ORDER BY rowid LIMIT ?
    `);
    const updateBook = db.prepare(`
      UPDATE books
      SET title_search = ?, authors_search = ?, series_search = ?,
          genres_search = ?, keywords_search = ?,
          title_sort = ?, author_sort = ?, series_sort = ?
      WHERE id = ?
    `);

    const linkedSeries = db.prepare(`
      SELECT COALESCE(s.display_name, s.name) AS name FROM book_series bs
      JOIN series_catalog s ON s.id = bs.series_id WHERE bs.book_id = ? ORDER BY bs.series_id
    `);

    function applyBookRow(row) {
      const newTitleSearch = appendStemmedSearchTokens(createSortKey(row.title)) + (row.workSearch || '');
      const newAuthorsSearch = buildAuthorsSearchField(row.authors);
      // Only edited multi-series books have additional indexed series names.
      const seriesKeys = new Set([createSortKey(row.series)]);
      if (row.seriesSearch?.includes(' | ')) {
        for (const item of linkedSeries.all(row.id)) seriesKeys.add(createSortKey(item.name));
      }
      const newSeriesSearch = [...seriesKeys].filter(Boolean).join(' | ');
      const genreSearchTokens = splitFacetValues(row.genres)
        .flatMap((item) => [item, formatGenreLabel(item)])
        .map((item) => createSortKey(item))
        .filter(Boolean)
        .filter((item, index, items) => items.indexOf(item) === index);
      const newGenresSearch = genreSearchTokens.join(' | ');
      const newKeywordsSearch = createSortKey(row.keywords);
      const newTitleSort = createSortKey(row.title);
      const newAuthorSort = createSortKey(authorSortKey(resolvePrimaryAuthor(row.authors)));
      const newSeriesSort = createSortKey(row.series);
      if (row.titleSearch !== newTitleSearch || row.authorsSearch !== newAuthorsSearch ||
          row.seriesSearch !== newSeriesSearch || row.genresSearch !== newGenresSearch ||
          row.keywordsSearch !== newKeywordsSearch || row.titleSort !== newTitleSort ||
          row.authorSort !== newAuthorSort || row.seriesSort !== newSeriesSort) {
        updateBook.run(newTitleSearch, newAuthorsSearch, newSeriesSearch,
          newGenresSearch, newKeywordsSearch, newTitleSort, newAuthorSort, newSeriesSort, row.id);
      }
    }

    function runYoBooksChunk(lastRowid) {
      if (indexState.active) {
        setTimeout(() => runYoBooksChunk(lastRowid), 2000);
        return;
      }
      const bookRows = selectBooksChunk.all(lastRowid, BOOK_SEARCH_BACKFILL_CHUNK);
      if (!bookRows.length) {
        setMeta('yo_normalization_v1', 'done');
        console.log('[backfill] Нормализация книг завершена.');
        if (getMeta('search_stems_v1') !== 'done') {
          console.log('[backfill] Добавление stem-токенов в поля поиска…');
          setTimeout(() => runStemsBooksChunk(0), 8);
        }
        return;
      }
      const tx = db.transaction(() => {
        for (const row of bookRows) {
          applyBookRow(row);
        }
      });
      tx();
      const nextRowid = bookRows[bookRows.length - 1].rowid;
      setTimeout(() => runYoBooksChunk(nextRowid), 8);
    }

    function runStemsBooksChunk(lastRowid) {
      if (indexState.active) {
        setTimeout(() => runStemsBooksChunk(lastRowid), 2000);
        return;
      }
      const bookRows = selectBooksChunk.all(lastRowid, BOOK_SEARCH_BACKFILL_CHUNK);
      if (!bookRows.length) {
        setMeta('search_stems_v1', 'done');
        console.log('[backfill] Stem-токены в полях поиска готовы.');
        setMeta('books_fts_dirty', '1');
        invalidateBooksFtsHealthCache();
        scheduleBootFtsRecoveryIfNeeded();
        try { rebuildTitleTokenDictionary({ force: true }); } catch { /* ignore */ }
        return;
      }
      const tx = db.transaction(() => {
        for (const row of bookRows) {
          applyBookRow(row);
        }
      });
      tx();
      const nextRowid = bookRows[bookRows.length - 1].rowid;
      setTimeout(() => runStemsBooksChunk(nextRowid), 8);
    }

    setTimeout(() => {
      if (catalogDone) {
        if (!booksDone) {
          console.log('[backfill] Нормализация книг (ё→е)…');
          setTimeout(() => runYoBooksChunk(0), 8);
        } else if (!stemsDone) {
          console.log('[backfill] Добавление stem-токенов в поля поиска…');
          setTimeout(() => runStemsBooksChunk(0), 8);
        }
        return;
      }

      console.log('[backfill] Нормализация каталогов (авторы, серии, жанры)…');
      runAuthorsChunk(0, () => {
        setTimeout(() => {
          runSeriesChunk(0, () => {
            setTimeout(() => {
              runGenresChunk(0, () => {
                setMeta('catalog_normalization_v1', 'done');
                console.log('[backfill] Нормализация каталогов завершена.');
                if (booksDone) {
                  if (getMeta('search_stems_v1') !== 'done') {
                    console.log('[backfill] Добавление stem-токенов в поля поиска…');
                    setTimeout(() => runStemsBooksChunk(0), 8);
                  }
                  return;
                }
                console.log('[backfill] Нормализация книг (ё→е)…');
                setTimeout(() => runYoBooksChunk(0), 8);
              });
            }, 8);
          });
        }, 8);
      });
    }, 8);
  }

  return {
    refreshGenreSearchNames,
    mergeSeriesCatalogByKey,
    mergeSeriesQualifierDuplicates,
    backfillCatalogSearchFields
  };
}
