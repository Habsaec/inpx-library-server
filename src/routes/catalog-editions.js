import { getCachedPageDataAsync } from '../services/cache.js';
import { queryAsync } from '../services/query-pool.js';
import { ADDED_AT_PRED } from '../inpx-following.js';
import { db, getUserDownloadFormat } from '../db.js';
import { getLocale } from '../i18n.js';
import { editionKey } from '../editions.js';
import { attachCachedAnnotationsToBooks, getBooksByIds, searchBooks, searchCatalogAsync } from '../inpx.js';
import { buildCatalogExtraFilters, buildGenreFilterSql } from '../inpx-filters.js';
import { authorAliasMatchSql } from '../inpx-authors-match.js';
import { effectiveContentLangs } from '../user-content-langs.js';

// Share only raw results. Edition selection and user state stay per request.
export function cachedCatalogPage({ hideReadUser, ...filters }) {
  const key = `catalog:v5:${JSON.stringify(filters)}:r:${hideReadUser || ''}`;
  return getCachedPageDataAsync(key, () => searchCatalogAsync({ ...filters, hideReadUser, groupEditions: true }));
}

// Suggestion counts use the same visible works as the destination page.
// Run the aggregate off-thread, including for large publisher series.
export async function countSuggestedWorks(suggestions, langs) {
  const language = buildCatalogExtraFilters({ langs })[0];
  const where = language ? ' AND ' + language.where.replaceAll('active_books.', 'b.') : '';
  for (const kind of ['authors', 'series']) {
    const rows = suggestions[kind];
    if (!rows.length) continue;
    const join = kind === 'series'
      ? 'series_catalog c JOIN book_series link ON link.series_id=c.id'
      : `authors c
         JOIN authors a_alias ON (
           a_alias.id = c.id
           OR (c.search_name IS NOT NULL AND TRIM(c.search_name) != '' AND a_alias.search_name = c.search_name)
           OR (c.sort_name IS NOT NULL AND TRIM(c.sort_name) != '' AND a_alias.sort_name = c.sort_name)
         )
         JOIN book_authors link ON link.author_id=a_alias.id`;
    const counts = await queryAsync(`SELECT c.name, COUNT(DISTINCT ${editionKey('b')}) AS n
      FROM ${join} JOIN active_books b ON b.id=link.book_id
      WHERE c.name IN (SELECT value FROM json_each(?))${where} GROUP BY c.name`,
        [JSON.stringify(rows.map(r => r.name)), ...(language?.params || [])], { lane: 'interactive', fallback: () => [] });
    const totals = new Map(counts.map(row => [row.name, row.n]));
    for (const row of rows) row.bookCount = totals.get(row.name) ?? row.bookCount;
  }
  return suggestions;
}

// Personalize a page AFTER the shared cache. Never change a direct book link or
// a personal list: those point at a particular file with its own progress.
export function catalogBooks(req, items, options = {}) {
  if (!items?.length) return items;
  const username = req.user?.username || '';
  const langs = options.langs || effectiveContentLangs(username);
  const preferred = langs.length && !langs.includes(getLocale()) ? langs[0] : getLocale();
  const format = getUserDownloadFormat(username).replace(/^(?:k?epub)[23]?$/, 'epub').replace(/^fb2zip$/, 'fb2');
  const { facet, value, cutoff, cutoffStamp } = options;
  const query = String(options.query || '').trim();
  const FIELD_MAP = {
    all: 'all',
    books: 'all',
    title: 'title',
    authors: 'authors',
    'book-authors': 'authors',
    series: 'series',
    'book-series': 'series',
    genres: 'genres',
    keywords: 'keywords'
  };
  const textField = FIELD_MAP[options.field] || 'all';
  const filters = buildCatalogExtraFilters({ ...options, langs });
  for (const genre of [buildGenreFilterSql(options.genre, options.genreMode), facet === 'genres' && buildGenreFilterSql(value)]) {
    if (genre) filters.push(genre);
  }
  if (facet === 'languages') filters.push({ where: "lower(coalesce(nullif(active_books.lang,''),'unknown')) = lower(?)", params: [value] });
  if (facet === 'series') filters.push({
    where: 'EXISTS (SELECT 1 FROM book_series bs JOIN series_catalog sc ON sc.id=bs.series_id WHERE bs.book_id=active_books.id AND sc.name=?)',
    params: [value]
  });
  if (facet === 'authors' || options.author) filters.push({
    where: `EXISTS (SELECT 1 FROM book_authors ba JOIN authors a ON a.id=ba.author_id WHERE ba.book_id=active_books.id AND ${authorAliasMatchSql('a')})`,
    params: [options.author || value]
  });
  if (options.authorGroups) filters.push({
    where: `(j.value ->> 1 IS NULL AND NOT EXISTS (SELECT 1 FROM book_series WHERE book_id=d.id)
      OR EXISTS (SELECT 1 FROM book_series bs JOIN series_catalog sc ON sc.id=bs.series_id
        WHERE bs.book_id=d.id AND sc.name=(j.value ->> 1)))`, params: []
  });
  const recentCutoffStamp = cutoffStamp || (cutoff ? `${cutoff} 00:00:00` : '');
  if (recentCutoffStamp) filters.push({ where: `${ADDED_AT_PRED('d')} AND substr(d.created_at,1,19) >= ?`, params: [recentCutoffStamp] });
  const allowed = filters.map(f => f.where.replaceAll('active_books.', 'd.')).join(' AND ') || '1';
  const sql = `SELECT j.key AS pos, b.id AS original, d.id, d.ext, d.lang, (${allowed}) AS allowed,
      ${username ? 'EXISTS (SELECT 1 FROM ereader_sends es WHERE es.book_id=d.id AND es.username=?)' : '0'} AS sent
    FROM json_each(?) j CROSS JOIN books b ON b.id=(j.value ->> 0)
    CROSS JOIN active_books d ON d.author_sort IS b.author_sort AND d.title_sort=b.title_sort AND ${editionKey('d')}=${editionKey('b')}`;
  const states = new Map();
  const ids = items.map(item => item.id);
  const keys = items.map((item, i) => [item.id, options.authorGroups?.[i] ?? null]);
  const rows = db.prepare(sql).all(...filters.flatMap(f => f.params), ...(username ? [username] : []), JSON.stringify(keys));
  /* A non-empty text query is also a membership filter: an edition that does not
     match it must never replace the representative chosen by the search. */
  const candidateIds = [...new Set(rows.filter(row => row.allowed && row.id !== row.original).map(row => row.id))];
  let matchedIds = null;
  if (query && candidateIds.length) {
    matchedIds = new Set();
    for (let i = 0; i < candidateIds.length; i += 200) {
      const chunk = candidateIds.slice(i, i + 200);
      const matched = searchBooks({
        query, field: textField, page: 1, pageSize: chunk.length,
        sort: 'title', order: '', totalMode: 'omit', allowTypoRetry: false, groupEditions: false, onlyIds: chunk
      });
      for (const book of matched.items || []) matchedIds.add(book.id);
    }
  }
  for (const row of rows) {
    const state = states.get(row.pos) || { count: 0, score: -1 };
    states.set(row.pos, state);
    state.count++;
    if (row.sent) state.sent = true;
    if (!row.allowed) continue;
    if (row.id !== row.original && query && !matchedIds?.has(row.id)) continue;
    const score = (row.lang?.toLowerCase() === preferred ? 4 : 0)
      + (format && row.ext?.toLowerCase() === format ? 2 : 0) + (row.id === row.original ? 1 : 0);
    if (score > state.score) {
      state.score = score;
      state.id = row.id;
    }
  }
  const changed = ids.map((_, i) => states.get(i)?.id).filter((id, i) => id && id !== ids[i]);
  const replacements = getBooksByIds([...new Set(changed)]);
  const wantsAnnotations = items.some((it) => 'annotation' in it);
  if (replacements.size && wantsAnnotations) {
    attachCachedAnnotationsToBooks([...replacements.values()]);
  }
  return items.map((item, i) => {
    const state = states.get(i);
    const replacement = replacements.get(state?.id);
    const book = replacement
      ? Object.fromEntries(Object.keys(item).filter(k => k in replacement).map(k => [k, replacement[k]]))
      : { ...item };
    delete book.workKey;
    delete book.leader;
    if (replacement) {
      if (replacement.coverColor) book.coverColor = replacement.coverColor;
      if (replacement.coverLqip) book.coverLqip = replacement.coverLqip;
      if (wantsAnnotations && replacement.annotation) {
        book.annotation = replacement.annotation;
        book.annotationIsHtml = replacement.annotationIsHtml;
      }
    }
    const series = facet === 'series' ? value : options.authorGroups?.[i];
    if (replacement && series) {
      book.series = series;
      book.seriesNo = replacement.seriesList?.find(s => s.name === series)?.seriesNo || '';
    }
    if (state?.count > 1) book.editionCount = state.count;
    if (state?.sent) book.sentToEreader = true;
    return book;
  });
}

// Preserve each series membership, even when a file belongs to several series.
export function authorEditions(req, grouped, options, lean = false) {
  const groups = lean ? [] : grouped.series;
  const items = [...grouped.standaloneBooks, ...groups.flatMap(s => s.books)];
  const authorGroups = [...grouped.standaloneBooks.map(() => null), ...groups.flatMap(s => s.books.map(() => s.name))];
  const books = catalogBooks(req, items, { ...options, authorGroups });
  let offset = grouped.standaloneBooks.length;
  const standaloneBooks = books.slice(0, offset);
  const series = lean ? grouped.series : groups.map(s => {
    const start = offset;
    offset += s.books.length;
    return { ...s, books: books.slice(start, offset) };
  });
  return { ...grouped, series, standaloneBooks };
}
