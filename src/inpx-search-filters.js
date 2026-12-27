import { db } from './db.js';
import { parseGenreList, buildGenreFilterSql } from './inpx-filters.js';
import { authorColumnPrefixClause } from './inpx-authors-match.js';

/** Selective sargable filters (year, letter, format, minRate) backed by B-tree indexes on `books`. */
export const SELECTIVE_BROWSE_FILTER_RE = /\b(?:SUBSTR\(b\.date,\s*1,\s*10\)\s*>=|b\.title_sort\s*>=|b\.ext\s*(?:=|IN\b)|b\.lib_rate\s*>=)/i;

/** Up to this many books in the selected genres a browse page is read from the genre's own book list. */
export const GENRE_DRIVEN_BROWSE_MAX = 8000;
/** Deep pages (the default plan walks the sort index past every earlier hit): worth sorting a bigger genre. */
export const GENRE_DRIVEN_DEEP_MAX = 100_000;
export const GENRE_DRIVEN_DEEP_OFFSET = 240;
/** Extra filters that leave few books of a genre (language and «скрыть прочитанное» usually keep most of them). */
export const GENRE_DRIVEN_NARROWING_RE = /lib_rate|active_books\.date|active_books\.ext|book_series/;

export function appendBookFilterSql(whereParts, whereParams, genreFilter, extraFilters, { alias = 'active_books' } = {}) {
  if (genreFilter) {
    const sql = alias === 'active_books'
      ? genreFilter.where
      : genreFilter.where.replace(/active_books\./g, `${alias}.`);
    whereParts.push(sql);
    whereParams.push(...genreFilter.params);
  }
  for (const ef of extraFilters) {
    const sql = alias === 'active_books'
      ? ef.where
      : ef.where.replace(/active_books\./g, `${alias}.`);
    whereParts.push(sql);
    whereParams.push(...ef.params);
  }
}

export function browseWhere(genreFilter, letterNorm, extraFilters) {
  const whereParts = [];
  const params = [];
  if (genreFilter) {
    whereParts.push(genreFilter.where.replace(/active_books\./g, 'b.'));
    params.push(...genreFilter.params);
  }
  if (letterNorm) {
    const clause = authorColumnPrefixClause('b.title_sort', letterNorm);
    whereParts.push(clause.sql);
    params.push(...clause.params);
  }
  for (const ef of extraFilters) {
    whereParts.push(ef.where.replace(/active_books\./g, 'b.'));
    params.push(...ef.params);
  }
  return { whereSql: whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '', params };
}

/**
 * Browse by genre, small genres: the default plan walks the whole sort index and tests every book for the genre —
 * fine for a big genre (24 hits come fast), 0.5–2 s for page 50 of a genre with a few thousand books and for any page
 * of a rare one, the COUNT always a full pass. Starting from the genre's rows in book_genres and sorting only those
 * books is 2–70 ms. Returns { from, whereSql, params } (same rows as the default plan) or null — use the default.
 */
export function genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, offset = 0) {
  const narrowed = extraFilters.some((ef) => GENRE_DRIVEN_NARROWING_RE.test(ef.where));
  const max = offset >= GENRE_DRIVEN_DEEP_OFFSET || narrowed ? GENRE_DRIVEN_DEEP_MAX : GENRE_DRIVEN_BROWSE_MAX;
  const genres = parseGenreList(genre);
  if (!genres.length) return null;
  let rows;
  try {
    rows = db.prepare(`SELECT name, book_count AS n FROM genres_catalog WHERE name IN (${genres.map(() => '?').join(',')})`).all(...genres);
  } catch {
    return null;
  }
  if (!rows.length) return null;
  const and = genreMode === 'and';
  let driver;
  if (and) {
    if (rows.length < genres.length) return null;
    const rarest = rows.reduce((a, b) => (Number(b.n) < Number(a.n) ? b : a));
    if (!(Number(rarest.n) > 0) || Number(rarest.n) > max) return null;
    driver = [rarest.name];
  } else {
    const sum = rows.reduce((acc, row) => acc + (Number(row.n) || 0), 0);
    if (!(sum > 0) || sum > max) return null;
    driver = rows.map((row) => row.name);
  }
  // DISTINCT also for one genre: it keeps the subquery from being flattened (flattened, the planner scanned the id list first — 10× slower)
  const ids = `(SELECT DISTINCT bg.book_id AS id FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id WHERE g.name IN (${driver.map(() => '?').join(',')}))`;
  const from = projectionFresh
    ? `${ids} gx CROSS JOIN books b ON b.id = gx.id JOIN active_book_ids visible ON visible.book_id = b.id`
    : `${ids} gx CROSS JOIN active_books b ON b.id = gx.id`;
  // AND: the other genres stay as EXISTS tests on the driver's books
  const rest = and ? buildGenreFilterSql(genres.filter((name) => name !== driver[0]).join(','), 'and') : null;
  const { whereSql, params } = browseWhere(rest, letterNorm, extraFilters);
  return { from, whereSql, params: [...driver, ...params] };
}

/** Flip every ASC/DESC in a total-order expression so SQLite walks the same B-tree index backwards. */
export function reverseOrderSql(orderSql) {
  return String(orderSql || '').replace(/\b(ASC|DESC)\b/gi, (m) => (m.toUpperCase() === 'ASC' ? 'DESC' : 'ASC'));
}

/**
 * When total is exact and offset is in the second half of the result set, walk from the tail
 * of the same index with reversed ORDER BY and reverse the 24 rows in JS.
 */
export function resolveTailFlip(offset, pageSize, total, canFlip) {
  if (!canFlip || total < 0) return { empty: false, reversed: false, limit: pageSize, offset };
  if (offset >= total) return { empty: true, reversed: false, limit: 0, offset: 0 };
  if (total > 0 && offset > Math.floor(total / 2)) {
    return {
      empty: false,
      reversed: true,
      limit: Math.min(pageSize, total - offset),
      offset: Math.max(0, total - offset - pageSize)
    };
  }
  return { empty: false, reversed: false, limit: pageSize, offset };
}
