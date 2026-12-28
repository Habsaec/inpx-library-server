import {
  db,
  refreshCatalogBookCounts
} from './db.js';
import {
  resolvePendingFavoritesForAuthors,
  resolvePendingFavoritesForSeries
} from './services/pending-favorites.js';
import { appendStemmedSearchTokens } from './search-stem.js';
import { createSortKey, normalizeText } from './text-normalize.js';
import {
  splitFacetValues,
  splitAuthorValues,
  authorDisplayName,
  authorSortKey,
  authorSearchName,
  seriesCatalogKey,
  seriesDisplayName,
  seriesSortName,
  seriesSearchName,
  genreDisplayName,
  genreSortName,
  genreSearchName
} from './catalog-normalize.js';
import { formatGenreLabel, formatGenreList, formatGenreListEn } from './genre-map.js';
import { getAvailableDownloadFormats, FORMAT_LABELS } from './download-formats.js';
import { attachCoverTones } from './services/cover-tones.js';
import { invalidateAllRecommendations } from './services/recommendations.js';

export const SORT_NATURAL_DIR = {
  recent: 'DESC',
  title: 'ASC',
  author: 'ASC',
  series: 'ASC',
  rating: 'DESC',
  date: 'DESC',
  count: 'DESC',
  name: 'ASC'
};

export function applyOrder(sql, order) {
  if (order !== 'asc' && order !== 'desc') return sql;
  const firstMatch = sql.match(/\b(ASC|DESC)\b/);
  const natural = firstMatch ? firstMatch[1] : 'ASC';
  if (natural === order.toUpperCase()) return sql;
  // Инвертируем первое вхождение ASC/DESC (основное поле сортировки)
  return sql.replace(/\bASC\b/, '#ASC#').replace(/\bDESC\b/, '#DESC#')
    .replace('#ASC#', 'DESC').replace('#DESC#', 'ASC');
}

export function resolveSort(sort, order = '') {
  const sortMap = {
    recent: 'COALESCE(NULLIF(date, \'\'), imported_at) DESC, imported_at DESC, id DESC',
    title: 'title_sort ASC, title COLLATE NOCASE ASC, id DESC',
    author: 'author_sort ASC, title_sort ASC, id DESC',
    /* без CAST: series_index — числовой INTEGER-столбец, а CAST ломает idx_books_series_full (полная сортировка) */
    series: 'series_sort ASC, series_index ASC, title_sort ASC, id DESC',
    rating: 'lib_rate DESC, title_sort ASC, id DESC'
  };
  return applyOrder(sortMap[sort] || sortMap.title, order);
}

export function resolveBookAliasSort(sort, alias = 'b', order = '') {
  const sortMap = {
    recent: `COALESCE(NULLIF(${alias}.date, ''), ${alias}.imported_at) DESC, ${alias}.imported_at DESC, ${alias}.id DESC`,
    title: `${alias}.title_sort ASC, ${alias}.title COLLATE NOCASE ASC, ${alias}.id DESC`,
    author: `${alias}.author_sort ASC, ${alias}.title_sort ASC, ${alias}.id DESC`,
    series: `${alias}.series_sort ASC, ${alias}.series_index ASC, ${alias}.title_sort ASC, ${alias}.id DESC`,
    rating: `${alias}.lib_rate DESC, ${alias}.title_sort ASC, ${alias}.id DESC`
  };
  return applyOrder(sortMap[sort] || sortMap.title, order);
}

// INPX «0» в номере серии означает «без номера» — не показываем «#0».
export function normalizeSeriesNo(value) {
  const s = String(value ?? '').trim();
  return s === '' || /^0+(\.0+)?$/.test(s) ? '' : s;
}

export function mapBookListRow(row) {
  const downloadFormats = getAvailableDownloadFormats(row).map((format) => ({
    format,
    label: FORMAT_LABELS[format] || format.toUpperCase()
  }));
  return {
    ...row,
    deleted: Number(row.deleted) ? 1 : 0,
    seriesNo: normalizeSeriesNo(row.seriesNo),
    genresList: splitFacetValues(row.genres),
    genresDisplayList: formatGenreList(row.genres),
    genresDisplayListEn: formatGenreListEn(row.genres),
    authorsList: splitAuthorValues(row.authors),
    downloadFormats
  };
}

/* Also the batch point for per-book extras every list needs: cover tones (additive `coverColor` /
   `coverLqip`, src/services/cover-tones.js) ride the same call. */
export function attachSeriesListsToBooks(books) {
  if (!books || books.length === 0) return;
  attachCoverTones(books);
  const placeholders = books.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT bs.book_id AS bookId, sc.name, COALESCE(sc.display_name, sc.name) AS displayName, bs.series_no AS seriesNo
    FROM book_series bs
    JOIN series_catalog sc ON sc.id = bs.series_id
    WHERE bs.book_id IN (${placeholders})
    ORDER BY sc.sort_name ASC
  `).all(...books.map((b) => b.id));
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.bookId)) map.set(r.bookId, []);
    map.get(r.bookId).push({ name: r.name, displayName: r.displayName, seriesNo: normalizeSeriesNo(r.seriesNo) });
  }
  const sameSeries = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  for (const b of books) {
    b.seriesList = map.get(b.id) || [];
    // books.series и series_catalog могут расходиться регистром/пробелами — иначе серия дублируется в UI.
    if (b.series && !b.seriesList.some((s) => sameSeries(s.name, b.series) || sameSeries(s.displayName, b.series))) {
      b.seriesList.push({ name: b.series, displayName: b.series, seriesNo: normalizeSeriesNo(b.seriesNo) });
    }
    if (!b.series && b.seriesList.length > 0) {
      b.series = b.seriesList[0].name;
      b.seriesNo = b.seriesList[0].seriesNo;
    }
  }
}

/** Заменяет replacement character (вставленный HTML-парсером вместо null byte)
    обратно на оригинальный null byte, чтобы поиск по ID работал корректно. */
export function normalizeBookId(id) {
  return String(id || '').replace(/\uFFFD/g, '\0');
}

export function createInpxBookHydrationStore({
  effectiveSourceFlibustaForBook,
  normalizeSeriesIndex,
  buildAuthorsSearchField,
  clearRuntimeQueryCaches
}) {
  let _stmtGetBookById = null;

  function resetPreparedStatements() {
    _stmtGetBookById = null;
  }

  function getBookById(id) {
    const normalizedId = normalizeBookId(id);
    _stmtGetBookById ??= db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.file_name AS fileName,
             b.archive_name AS archiveName, b.size, b.lib_id AS libId, b.ext, b.date, b.lang, b.keywords,
             b.lib_rate AS libRate, b.source_id AS sourceId, b.imported_at AS importedAt, b.deleted,
             COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta
      FROM active_books b
      LEFT JOIN sources s ON s.id = b.source_id
      WHERE b.id = ?
    `);
    const row = _stmtGetBookById.get(normalizedId);
    if (!row) return null;
    const sourceFlibusta = effectiveSourceFlibustaForBook(row);
    const book = mapBookListRow({ ...row, sourceFlibusta });
    attachSeriesListsToBooks([book]);
    return book;
  }

  /**
   * Batch lookup: returns a Map<id, book> for the given list of IDs.
   * Uses a single WHERE id IN (...) query instead of N separate queries.
   */
  function getBooksByIds(ids) {
    if (!ids || ids.length === 0) return new Map();
    // Bound both this IN clause and the subsequent series and cover lookups.
    const limit = 900;
    if (ids.length > limit) {
      const result = new Map();
      for (let i = 0; i < ids.length; i += limit) {
        for (const [id, book] of getBooksByIds(ids.slice(i, i + limit))) result.set(id, book);
      }
      return result;
    }
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.file_name AS fileName,
             b.archive_name AS archiveName, b.size, b.lib_id AS libId, b.ext, b.date, b.lang, b.keywords,
             b.lib_rate AS libRate, b.source_id AS sourceId, b.imported_at AS importedAt, b.deleted,
             COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta
      FROM active_books b
      LEFT JOIN sources s ON s.id = b.source_id
      WHERE b.id IN (${placeholders})
    `).all(...ids);
    const books = [];
    const result = new Map();
    for (const row of rows) {
      const sourceFlibusta = effectiveSourceFlibustaForBook(row);
      const book = mapBookListRow({ ...row, sourceFlibusta });
      books.push(book);
      result.set(row.id, book);
    }
    attachSeriesListsToBooks(books);
    return result;
  }

  /**
   * Обновление метаданных книги: title, authors, series, series_no,
   * genres, lang, date, keywords, lib_rate.
   * Пересчитывает sort/search поля, обновляет junction-таблицы и кеши.
   */
  function updateBookMetadata(bookId, { title, workTitles, coverOverride, authors, series, seriesNo, genres = '', lang = '', date = '', keywords = '', libRate = '' }) {
    const existing = db.prepare('SELECT id FROM books WHERE id = ? AND deleted = 0').get(String(bookId));
    if (!existing) return false;

    const titleNorm = normalizeText(title || '');
    const authorsNorm = normalizeText(authors || '');
    const seriesRows = new Map();
    const numbers = [seriesNo].flat();
    for (const [index, raw] of [series].flat().entries()) {
      const name = normalizeText(raw || '');
      const key = seriesCatalogKey(name);
      if (key && !seriesRows.has(key)) seriesRows.set(key, { name, number: String(numbers[index] ?? '').trim() });
    }
    const { name: seriesNorm = '', number: seriesNoNorm = '' } = seriesRows.values().next().value || {};
    const genresNorm = normalizeText(genres || '');
    const langNorm = String(lang || '').trim().toLowerCase();
    const dateNorm = String(date || '').trim();
    const keywordsNorm = normalizeText(keywords || '');
    /*
     * Шкала рейтинга — 0..5 (см. CSS-классы .cover-rating-1..5, локаль
     * 'book.rating.invalid' и UX звёзд на обложке). Раньше клампилось до 10 —
     * это позволяло сохранить «6/7/8» через прямой POST, и обложка пыталась
     * нарисовать столько же звёздочек без CSS-класса.
     */
    const libRateNum = Math.max(0, Math.min(5, Math.round(Number(libRate) || 0)));

    const primaryAuthor = splitAuthorValues(authorsNorm)[0] || '';
    const titleSortVal = createSortKey(titleNorm);
    const authorSortVal = createSortKey(authorSortKey(primaryAuthor));
    const seriesSortVal = createSortKey(seriesNorm);
    const seriesIndexVal = normalizeSeriesIndex(seriesNoNorm);
    /* Mirror enrichBookRow's indexed search recipe: stems for titles/authors and raw+localized
       genre tokens. A plain sort key here made an edited book disappear from genre/stem search. */
    const titleSearchVal = appendStemmedSearchTokens(createSortKey(titleNorm));
    const authorsSearchVal = buildAuthorsSearchField(authorsNorm);
    const seriesSearchVal = [...seriesRows.values()].map(item => createSortKey(item.name)).join(' | ');
    const genresSearchVal = splitFacetValues(genresNorm)
      .flatMap((item) => [item, formatGenreLabel(item)])
      .map((item) => createSortKey(item))
      .filter(Boolean)
      .filter((item, index, items) => items.indexOf(item) === index)
      .join(' | ');
    const keywordsSearchVal = createSortKey(keywordsNorm);

    const doUpdate = db.transaction(() => {
      const touchedAuthorRows = [];
      const touchedSeriesRows = [];
      db.prepare('INSERT OR REPLACE INTO book_metadata_overrides(book_id, fields) VALUES (?, ?)').run(String(bookId), JSON.stringify({
        title: titleNorm, authors: authorsNorm, genres: genresNorm, series: seriesNorm, seriesNo: seriesNoNorm,
        manualSeries: [...seriesRows.values()], lang: langNorm, date: dateNorm, keywords: keywordsNorm, libRate: libRateNum
      }));
      // A missing field (older form) preserves the list. An empty list clears it.
      if (coverOverride === null) {
        db.prepare('DELETE FROM book_cover_overrides WHERE book_id = ?').run(String(bookId));
      } else if (coverOverride !== undefined) {
        db.prepare('INSERT OR REPLACE INTO book_cover_overrides(book_id, data) VALUES (?, ?)').run(String(bookId), coverOverride);
      }
      if (workTitles !== undefined) {
        const input = Array.isArray(workTitles) ? workTitles : [workTitles];
        const titles = [...new Set(input.map(value => normalizeText(String(value || ''))).filter(Boolean))];
        if (titles.length) {
          const suffix = titles.map(name => ' | ' + appendStemmedSearchTokens(createSortKey(name))).join('');
          db.prepare('INSERT OR REPLACE INTO book_works(book_id, titles, search_suffix) VALUES (?, ?, ?)')
            .run(String(bookId), JSON.stringify(titles), suffix);
        } else {
          db.prepare('DELETE FROM book_works WHERE book_id = ?').run(String(bookId));
        }
      }
      // 1. Update books table
      db.prepare(`
        UPDATE books SET
          title = ?, authors = ?, series = ?, series_no = ?,
          genres = ?, lang = ?, date = ?, keywords = ?, lib_rate = ?,
          title_sort = ?, author_sort = ?, series_sort = ?, series_index = ?,
          title_search = ? || COALESCE((SELECT search_suffix FROM book_works WHERE book_id = books.id), ''), authors_search = ?, series_search = ?, genres_search = ?, keywords_search = ?
        WHERE id = ?
      `).run(
        titleNorm, authorsNorm, seriesNorm, seriesNoNorm,
        genresNorm, langNorm, dateNorm, keywordsNorm, libRateNum,
        titleSortVal, authorSortVal, seriesSortVal, seriesIndexVal,
        titleSearchVal, authorsSearchVal, seriesSearchVal, genresSearchVal, keywordsSearchVal,
        String(bookId)
      );

      /*
       * Ключ записей в authors/series_catalog/genres_catalog — это name.toLowerCase()
       * (как делает INPX-импорт, см. resolveAuthorId/resolveSeriesId/resolveGenreId).
       * Если здесь записать с оригинальным регистром — создастся ПАРАЛЛЕЛЬНАЯ
       * запись каталога, и книга после edit «исчезнет» со страницы автора/серии
       * (junction уйдёт к новой записи, а UI ходит к старой по lowercase-имени из URL).
       * Это и есть причина бага «после изменения рейтинга книга пропадает у автора».
       */

      // 2. Rebuild book_authors junction
      db.prepare('DELETE FROM book_authors WHERE book_id = ?').run(String(bookId));
      const authorTokens = splitAuthorValues(authorsNorm);
      const upsertAuthor = db.prepare(`
        INSERT INTO authors(name, display_name, sort_name, search_name)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          display_name = excluded.display_name,
          sort_name = excluded.sort_name,
          search_name = excluded.search_name
      `);
      const selectAuthorRow = db.prepare('SELECT id, name, display_name FROM authors WHERE name = ?');
      const linkBookAuthor = db.prepare('INSERT OR IGNORE INTO book_authors(book_id, author_id) VALUES(?, ?)');
      for (const token of authorTokens) {
        const key = token.toLowerCase();
        const displayName = authorDisplayName(token);
        const sortName = createSortKey(authorSortKey(token));
        const searchName = authorSearchName(token);
        upsertAuthor.run(key, displayName, sortName, searchName);
        const authorRow = selectAuthorRow.get(key);
        if (authorRow) {
          touchedAuthorRows.push(authorRow);
          linkBookAuthor.run(String(bookId), authorRow.id);
        }
      }

      // 3. Rebuild book_series junction
      db.prepare('DELETE FROM book_series WHERE book_id = ?').run(String(bookId));
      for (const [seriesKey, { name, number }] of seriesRows) {
        const displayName = seriesDisplayName(name);
        const sortName = seriesSortName(name);
        const searchName = seriesSearchName(name);
        db.prepare(`
          INSERT INTO series_catalog(name, display_name, sort_name, search_name)
          VALUES(?, ?, ?, ?)
          ON CONFLICT(name) DO NOTHING
        `).run(seriesKey, displayName, sortName, searchName);
        const seriesRow = db.prepare('SELECT id, name, display_name FROM series_catalog WHERE name = ?').get(seriesKey);
        if (seriesRow) {
          touchedSeriesRows.push(seriesRow);
          db.prepare('INSERT OR IGNORE INTO book_series(book_id, series_id, series_no) VALUES(?, ?, ?)').run(String(bookId), seriesRow.id, number);
        }
      }

      // 4. Rebuild book_genres junction
      db.prepare('DELETE FROM book_genres WHERE book_id = ?').run(String(bookId));
      const genreTokens = splitFacetValues(genresNorm);
      const upsertGenre = db.prepare(`
        INSERT INTO genres_catalog(name, display_name, sort_name, search_name)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          display_name = excluded.display_name,
          sort_name = excluded.sort_name,
          search_name = excluded.search_name
      `);
      const selectGenreId = db.prepare('SELECT id FROM genres_catalog WHERE name = ?');
      const linkBookGenre = db.prepare('INSERT OR IGNORE INTO book_genres(book_id, genre_id) VALUES(?, ?)');
      for (const token of genreTokens) {
        const key = token.toLowerCase();
        const displayName = genreDisplayName(token);
        const sortName = genreSortName(token);
        const searchName = genreSearchName(token);
        upsertGenre.run(key, displayName, sortName, searchName);
        const genreRow = selectGenreId.get(key);
        if (genreRow) {
          linkBookGenre.run(String(bookId), genreRow.id);
        }
      }

      // 5. Invalidate book details cache
      db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(String(bookId));

      // 6. Update dedup projection
      const dedupKey = `${titleSortVal}|${authorSortVal}`;
      db.prepare(`
        INSERT INTO library_dedup_projection(dedup_key, book_id, title_sort, author_sort, series_sort, series_index, sort_date)
        VALUES(?, ?, ?, ?, ?, ?, (SELECT date FROM books WHERE id = ?))
        ON CONFLICT(dedup_key) DO UPDATE SET
          title_sort = excluded.title_sort,
          author_sort = excluded.author_sort,
          series_sort = excluded.series_sort,
          series_index = excluded.series_index,
          sort_date = excluded.sort_date
      `).run(dedupKey, String(bookId), titleSortVal, authorSortVal, seriesSortVal, seriesIndexVal, String(bookId));
      return { touchedAuthorRows, touchedSeriesRows };
    });

    const { touchedAuthorRows, touchedSeriesRows } = doUpdate();
    // A metadata edit may have just created the author / series row a pending favorite waits for.
    // Resolve only those touched catalog rows instead of scanning the whole catalog on every edit.
    resolvePendingFavoritesForAuthors(touchedAuthorRows);
    if (touchedSeriesRows.length) resolvePendingFavoritesForSeries(touchedSeriesRows);
    /* Инвалидируем in-memory runtime-кеши (facetBooksCache, authorGroupedCache, etc.) —
       иначе админ после edit видит на странице автора/серии прежнюю выборку
       из кеша TTL=60s и думает, что edit ничего не изменил. clearPageDataCache()
       в route-обработчике сбрасывает только pageDataCache из services/cache.js,
       а runtime-кеши в этом модуле он не трогает. */
    clearRuntimeQueryCaches();
    invalidateAllRecommendations();
    refreshCatalogBookCounts().catch((err) => console.error('[refreshCatalogBookCounts] after updateBookMetadata:', err));
    return true;
  }

  return {
    resetPreparedStatements,
    getBookById,
    getBooksByIds,
    updateBookMetadata
  };
}
