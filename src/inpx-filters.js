import { normalizeText } from './text-normalize.js';
import { languageFilterClause } from './user-content-langs.js';

/** Normalize genre query: CSV string, repeated values, or array → unique non-empty codes. */
export function parseGenreList(genre = '') {
  const raw = Array.isArray(genre) ? genre : [genre];
  const parts = [];
  for (const item of raw) {
    const s = String(item || '');
    for (const piece of s.split(',')) {
      const code = normalizeText(piece);
      if (code) parts.push(code);
    }
  }
  return [...new Set(parts)];
}

/** Parse genreMode query: 'and' = book must have all selected genres, anything else = any (OR). */
export function parseGenreMode(value) {
  return String(value ?? '').trim().toLowerCase() === 'and' ? 'and' : 'or';
}

export function buildGenreFilterSql(genre = '', mode = 'or') {
  const genres = parseGenreList(genre);
  if (!genres.length) return null;

  if (mode === 'and') {
    const clauses = genres.map(() => `EXISTS (
      SELECT 1
      FROM book_genres bg
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE bg.book_id = active_books.id AND g.name = ?
    )`);
    return { where: clauses.join(' AND '), params: genres };
  }

  const placeholders = genres.map(() => '?').join(',');
  return {
    where: `EXISTS (
      SELECT 1
      FROM book_genres bg
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE bg.book_id = active_books.id AND g.name IN (${placeholders})
    )`,
    params: genres
  };
}

export function buildLanguageFilterSql(lang = '', langs = null) {
  return languageFilterClause('active_books.lang', lang, langs);
}

export function buildFormatFilterSql(format = '') {
  if (!format) return null;
  return { where: 'LOWER(active_books.ext) = ?', params: [format.toLowerCase()] };
}

export function buildYearFilterSql(year = 0) {
  const y = Number(year);
  if (!y || y < 1800 || y > 2100) return null;
  return { where: 'CAST(SUBSTR(active_books.date, 1, 4) AS INTEGER) = ?', params: [y] };
}

export function buildMinRateFilterSql(minRate = 0) {
  const rate = Math.floor(Number(minRate) || 0);
  if (rate < 1 || rate > 5) return null;
  return { where: 'COALESCE(active_books.lib_rate, 0) >= ?', params: [rate] };
}

/** Parse hasSeries query: 1/true = in a series, 0/false = standalone, else no filter. */
export function parseHasSeries(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes') return 1;
  if (s === '0' || s === 'false' || s === 'no') return 0;
  return null;
}

export function buildHasSeriesFilterSql(hasSeries = null) {
  const flag = hasSeries === 0 || hasSeries === 1 ? hasSeries : parseHasSeries(hasSeries);
  if (flag !== 0 && flag !== 1) return null;
  const inSeries = '(SELECT 1 FROM book_series bs WHERE bs.book_id = active_books.id LIMIT 1)';
  return {
    where: flag === 1 ? `${inSeries} IS NOT NULL` : `${inSeries} IS NULL`,
    params: []
  };
}

/** «Скрыть прочитанное»: books the user marked read are left out (PK lookup on read_books). */
export function buildHideReadFilterSql(hideReadUser = '') {
  const username = String(hideReadUser || '').trim();
  if (!username) return null;
  return {
    where: 'NOT EXISTS (SELECT 1 FROM read_books rb WHERE rb.username = ? AND rb.book_id = active_books.id)',
    params: [username]
  };
}

/** Collect AND-able catalog filters (lang/format/year/minRate/hasSeries/hideRead). Genre is separate. */
export function buildCatalogExtraFilters({ lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, hideReadUser = '' } = {}) {
  return [
    buildLanguageFilterSql(lang, langs),
    buildFormatFilterSql(format),
    buildYearFilterSql(year),
    buildMinRateFilterSql(minRate),
    buildHasSeriesFilterSql(hasSeries),
    buildHideReadFilterSql(hideReadUser)
  ].filter(Boolean);
}
