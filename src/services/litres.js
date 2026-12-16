import { db, getSetting } from '../db.js';
import { splitAuthorValues } from '../inpx.js';
import { annotationBbCodeToHtml, hasBbCode } from '../html-sanitize.js';
import { sanitizeHtml } from '../templates/shared.js';

export const LITRES_API_BASE = 'https://api.litres.ru/foundation/api';
export const LITRES_SITE_BASE = 'https://www.litres.ru';
export const LITRES_TIMEOUT_MS = 10_000;
export const LITRES_PAGE_SIZE = 15;
const LITRES_USER_AGENT = 'Mozilla/5.0 (compatible; INPXLibraryServer/1.0)';

export function isLitresEnabled() {
  return getSetting('litres_enabled') === '1';
}

/**
 * Sanitize LitRes review HTML (usually <p>...</p>). If BB-code is present, convert it first.
 */
export function formatLitresReviewHtml(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return '';
  const html = hasBbCode(raw) ? annotationBbCodeToHtml(raw, true).annotation : raw;
  return sanitizeHtml(html);
}

function normalizeMatchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function extractBookAuthors(book) {
  if (Array.isArray(book?.authorsList) && book.authorsList.length) {
    const list = book.authorsList
      .map((item) => String(typeof item === 'string' ? item : (item?.displayName || item?.name || '')).trim())
      .filter(Boolean);
    if (list.length) return list;
  }
  const raw = String(book?.authors || book?.author || '').trim();
  if (!raw) return [];
  return splitAuthorValues(raw).map((s) => s.trim()).filter(Boolean);
}

function extractPrimaryAuthor(book) {
  const first = extractBookAuthors(book)[0] || '';
  return first.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
}

function authorTokenMatches(a, b) {
  if (a === b) return true;
  if (a.length >= 5 && b.length >= 5 && Math.abs(a.length - b.length) <= 2) {
    const prefixLen = Math.max(5, Math.min(a.length, b.length) - 2);
    return a.slice(0, prefixLen) === b.slice(0, prefixLen);
  }
  return false;
}

function authorMatches(bookAuthor, candidateAuthor) {
  const normBook = normalizeMatchText(bookAuthor);
  const normCand = normalizeMatchText(candidateAuthor);
  if (!normBook || !normCand) return false;
  if (normCand.includes(normBook) || normBook.includes(normCand)) return true;
  const bookTokens = normBook.split(' ').filter((t) => t.length >= 2);
  if (!bookTokens.length) return false;
  const candTokens = normCand.split(' ').filter((t) => t.length >= 2);
  if (candTokens.some((ct) => authorTokenMatches(bookTokens[0], ct))) return true;
  if (bookTokens.length >= 2) {
    let matched = 0;
    for (const tok of bookTokens) {
      if (candTokens.some((ct) => authorTokenMatches(tok, ct))) matched += 1;
    }
    if (matched >= 2) return true;
  }
  return false;
}

function filterCandidatesByBookAuthors(candidates, book) {
  const authors = extractBookAuthors(book);
  if (!authors.length) return candidates;
  return candidates.filter((c) => authors.some((a) => authorMatches(a, c.author)));
}

function titleContainsWordBounded(haystack, needle) {
  if (!haystack || !needle || needle.length < 4) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

function titleMatchScore(candidate, normTitle) {
  if (!normTitle) return 0;
  const n1 = normalizeMatchText(candidate.name);
  if (n1 && n1 === normTitle) return 2;
  if (titleContainsWordBounded(n1, normTitle) || titleContainsWordBounded(normTitle, n1)) {
    return 1;
  }
  return 0;
}

const EXCERPT_TYPE_RE = /отрывок|фрагмент|глава|excerpt/i;

function isExcerptWork(candidate) {
  return EXCERPT_TYPE_RE.test(String(candidate?.type || ''));
}

function mergeCandidatesByWorkId(primary, secondary) {
  const seen = new Set(primary.map((c) => c.workId));
  const merged = [...primary];
  for (const c of secondary) {
    if (!seen.has(c.workId)) {
      seen.add(c.workId);
      merged.push(c);
    }
  }
  return merged;
}

export function pickExactLitresCandidate(candidates, book) {
  if (!Array.isArray(candidates) || !candidates.length) return null;

  const normTitle = normalizeMatchText(book?.title || '');
  if (!normTitle) return null;

  const exactMatches = candidates
    .filter((c) => titleMatchScore(c, normTitle) === 2)
    .sort((a, b) => {
      const exDiff = Number(isExcerptWork(a)) - Number(isExcerptWork(b));
      if (exDiff !== 0) return exDiff;
      return (b.voters || 0) - (a.voters || 0);
    });
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) {
    const [top, second] = exactMatches;
    if (!isExcerptWork(top) && isExcerptWork(second)) {
      return top;
    }
    if ((top.voters || 0) >= 50 && (top.voters || 0) >= (second.voters || 0) * 5) {
      return top;
    }
  }

  return null;
}

function sortLitresCandidates(candidates, book) {
  const normTitle = normalizeMatchText(book?.title || '');
  return [...candidates].sort((a, b) => {
    const scoreDiff = titleMatchScore(b, normTitle) - titleMatchScore(a, normTitle);
    if (scoreDiff !== 0) return scoreDiff;
    return (b.voters || 0) - (a.voters || 0);
  });
}

function parseRating(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100) / 100;
}

function parseYearFromDates(dateWrittenAt, releaseDate) {
  const raw = String(dateWrittenAt || releaseDate || '').trim();
  const match = raw.match(/^(\d{4})/);
  if (!match) return null;
  const year = Number(match[1]);
  return Number.isInteger(year) && year > 0 ? year : null;
}

function parseNonNegInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

function extractLitresAuthors(persons) {
  if (!Array.isArray(persons)) return '';
  return persons
    .filter((p) => p?.role === 'author')
    .map((p) => String(p?.full_name || '').trim())
    .filter(Boolean)
    .join(', ');
}

function normalizeLitresUrl(relOrFullUrl, artId) {
  const raw = String(relOrFullUrl || '').trim();
  if (!raw) return `${LITRES_SITE_BASE}/book/${artId}/`;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${LITRES_SITE_BASE}${raw.startsWith('/') ? '' : '/'}${raw}`;
}

function formatIsoDateShort(iso) {
  const raw = String(iso || '').trim();
  if (!raw) return '';
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : raw;
}

async function fetchLitresJson(urlPath, { fetchImpl = globalThis.fetch, timeoutMs = LITRES_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') {
    const err = new Error('Fetch API is not available');
    err.code = 'LITRES_UPSTREAM';
    throw err;
  }
  const url = `${LITRES_API_BASE}${urlPath}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': LITRES_USER_AGENT,
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (cause) {
    const err = new Error(`LitRes request failed: ${cause?.message || String(cause)}`);
    err.code = 'LITRES_UPSTREAM';
    err.cause = cause;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(`LitRes responded with HTTP ${response.status}`);
    err.code = 'LITRES_UPSTREAM';
    err.status = response.status;
    throw err;
  }
  try {
    return await response.json();
  } catch (cause) {
    const err = new Error('LitRes returned invalid JSON');
    err.code = 'LITRES_UPSTREAM';
    err.cause = cause;
    throw err;
  }
}

export async function searchLitresBooks(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const data = await fetchLitresJson(`/search?q=${encodeURIComponent(q)}&types=text_book&limit=10`, opts);
  const rows = Array.isArray(data?.payload?.data) ? data.payload.data : [];
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const inst = row?.instance || row;
    const workId = Number(inst?.id);
    if (!Number.isInteger(workId) || workId <= 0 || seen.has(workId)) continue;
    seen.add(workId);
    out.push({
      workId,
      name: String(inst?.title || '').trim(),
      nameOrig: '',
      author: extractLitresAuthors(inst?.persons),
      type: '',
      year: parseYearFromDates(inst?.date_written_at, inst?.release_date),
      rating: parseRating(inst?.rating?.rated_avg),
      ratingScale: 5,
      voters: parseNonNegInt(inst?.rating?.rated_total_count)
    });
  }
  return out;
}

export async function fetchLitresArt(artId, opts = {}) {
  const data = await fetchLitresJson(`/arts/${encodeURIComponent(artId)}`, opts);
  const inst = data?.payload?.data || {};
  const id = Number(inst?.id) || Number(artId);
  return {
    workId: id,
    name: String(inst?.title || '').trim(),
    nameOrig: '',
    type: '',
    year: parseYearFromDates(inst?.date_written_at, inst?.release_date),
    author: extractLitresAuthors(inst?.persons),
    url: normalizeLitresUrl(inst?.url, id),
    rating: parseRating(inst?.rating?.rated_avg),
    ratingScale: 5,
    voters: parseNonNegInt(inst?.rating?.rated_total_count)
  };
}

export async function fetchLitresReviews(artId, { page = 1, sort = 'rating' } = {}, opts = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const offset = (safePage - 1) * LITRES_PAGE_SIZE;
  const orderParam = sort === 'date' ? 'new' : 'popular';
  const data = await fetchLitresJson(
    `/arts/${encodeURIComponent(artId)}/reviews?limit=${LITRES_PAGE_SIZE}&offset=${offset}&o=${orderParam}`,
    opts
  );
  const rawItems = Array.isArray(data?.payload?.data) ? data.payload.data : [];
  const items = [];
  for (const item of rawItems) {
    if (item?.is_removed_by_moderator === true) continue;
    const markNum = item?.item_rating != null && item?.item_rating !== '' ? Number(item.item_rating) : null;
    const dateIso = String(item?.created_at || '').trim();
    items.push({
      id: parseNonNegInt(item?.id),
      userName: String(item?.user_display_name || '').trim(),
      date: formatIsoDateShort(dateIso),
      dateIso,
      mark: markNum != null && Number.isFinite(markNum) ? markNum : null,
      markScale: 5,
      votes: Number.isFinite(Number(item?.likes_rating)) ? Math.floor(Number(item.likes_rating)) : 0,
      textHtml: formatLitresReviewHtml(item?.text || '')
    });
  }
  const hasMore = Boolean(data?.payload?.pagination?.next_page);
  return { hasMore, items };
}

// --- SQLite cache helpers ---

export function getLitresLink(bookId) {
  return db.prepare(`
    SELECT book_id, art_id, title, author_name, work_year, url, rating, voters, fetched_at
    FROM litres_book_links
    WHERE book_id = ?
  `).get(String(bookId)) || null;
}

export function saveLitresLink(bookId, work, fetchedAt) {
  db.prepare(`
    INSERT INTO litres_book_links (
      book_id, art_id, title, author_name, work_year, url, rating, voters, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(book_id) DO UPDATE SET
      art_id = excluded.art_id,
      title = excluded.title,
      author_name = excluded.author_name,
      work_year = excluded.work_year,
      url = excluded.url,
      rating = excluded.rating,
      voters = excluded.voters,
      fetched_at = excluded.fetched_at
  `).run(
    String(bookId),
    work.workId,
    work.name || '',
    work.author || '',
    work.year ?? null,
    work.url || '',
    work.rating ?? null,
    work.voters || 0,
    fetchedAt
  );
}

function litresCacheGenerationKey(artId) {
  return `review_cache_gen:litres:${String(artId)}`;
}

function getLitresCacheGeneration(artId) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(litresCacheGenerationKey(artId));
  return Number(row?.value) || 0;
}

function bumpLitresCacheGeneration(artId) {
  db.prepare(`
    INSERT INTO meta(key, value) VALUES(?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
  `).run(litresCacheGenerationKey(artId));
}

/** Drop cached review pages for an art (all sorts by default) after a fresh upstream fetch. */
export function clearLitresReviewsCache(artId, sort = '') {
  bumpLitresCacheGeneration(artId);
  if (sort) {
    return db.prepare('DELETE FROM litres_reviews_cache WHERE art_id = ? AND sort = ?')
      .run(artId, sort).changes;
  }
  return db.prepare('DELETE FROM litres_reviews_cache WHERE art_id = ?').run(artId).changes;
}

export function deleteLitresLink(bookId) {
  return db.prepare('DELETE FROM litres_book_links WHERE book_id = ?').run(String(bookId)).changes > 0;
}

export function getCachedLitresReviews(artId, sort, page) {
  const row = db.prepare(`
    SELECT has_more, items_json, fetched_at
    FROM litres_reviews_cache
    WHERE art_id = ? AND sort = ? AND page = ?
  `).get(artId, sort, page);
  if (!row) return null;
  try {
    const items = JSON.parse(row.items_json);
    if (!Array.isArray(items)) return null;
    return {
      hasMore: Boolean(row.has_more),
      items,
      fetchedAt: row.fetched_at
    };
  } catch {
    return null;
  }
}

export function saveCachedLitresReviews(artId, sort, page, hasMore, items, fetchedAt) {
  db.prepare(`
    INSERT INTO litres_reviews_cache (art_id, sort, page, has_more, items_json, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(art_id, sort, page) DO UPDATE SET
      has_more = excluded.has_more,
      items_json = excluded.items_json,
      fetched_at = excluded.fetched_at
  `).run(artId, sort, page, hasMore ? 1 : 0, JSON.stringify(items), fetchedAt);
}

function reviewBookMissingError() {
  const err = new Error('Book no longer exists');
  err.code = 'REVIEW_BOOK_NOT_FOUND';
  return err;
}

function reviewLinkConflictError() {
  const err = new Error('Review link changed concurrently; retry the request');
  err.code = 'REVIEW_LINK_CONFLICT';
  return err;
}

function bookExists(bookId) {
  return Boolean(db.prepare('SELECT 1 FROM books WHERE id = ?').get(String(bookId)));
}

const BOOK_IDENTITY_COLUMNS = ['title', 'authors', 'lib_id', 'file_name', 'archive_name', 'ext', 'size'];

function getBookIdentity(bookId) {
  return db.prepare(
    `SELECT ${BOOK_IDENTITY_COLUMNS.join(', ')} FROM books WHERE id = ?`
  ).get(String(bookId)) || null;
}

function isSameBookIdentity(snapshot, current) {
  if (!snapshot || !current) return false;
  return BOOK_IDENTITY_COLUMNS.every((column) => snapshot[column] === current[column]);
}

function isSameLitresLink(link, expectedArtId, expectedFetchedAt) {
  return Boolean(link) &&
    Number(link.art_id) === Number(expectedArtId) &&
    String(link.fetched_at) === String(expectedFetchedAt);
}

function formatLinkedPayload(linkRow, { page, sort, hasMore, items }) {
  const workId = Number(linkRow.art_id);
  return {
    status: 'linked',
    work: {
      workId,
      name: linkRow.title || '',
      nameOrig: '',
      type: '',
      year: linkRow.work_year ?? null,
      author: linkRow.author_name || '',
      rating: linkRow.rating ?? null,
      ratingScale: 5,
      voters: Number(linkRow.voters) || 0,
      url: linkRow.url || `${LITRES_SITE_BASE}/book/${workId}/`,
      fetchedAt: linkRow.fetched_at
    },
    reviews: {
      page,
      pageSize: LITRES_PAGE_SIZE,
      totalCount: null,
      hasMore: Boolean(hasMore),
      sort,
      items
    }
  };
}

export async function linkBookToLitresArt(bookId, artId, {
  page = 1,
  sort = 'rating',
  fetchImpl,
  expectedLink = null,
  onlyIfUnlinked = false,
  expectedBook = undefined
} = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSort = sort === 'date' ? 'date' : 'rating';
  const fetchOpts = fetchImpl ? { fetchImpl } : {};

  const [work, reviews] = await Promise.all([
    fetchLitresArt(artId, fetchOpts),
    fetchLitresReviews(artId, { page: safePage, sort: safeSort }, fetchOpts)
  ]);

  const now = new Date().toISOString();
  let savedLink = null;
  db.transaction(() => {
    if (!bookExists(bookId)) throw reviewBookMissingError();
    if (expectedBook !== undefined) {
      const currentBook = getBookIdentity(bookId);
      if (!currentBook || !isSameBookIdentity(expectedBook, currentBook)) {
        throw reviewLinkConflictError();
      }
    }
    const currentLink = getLitresLink(bookId);
    if (expectedLink) {
      if (!isSameLitresLink(currentLink, expectedLink.artId, expectedLink.fetchedAt)) {
        throw reviewLinkConflictError();
      }
    } else if (onlyIfUnlinked && currentLink) {
      throw reviewLinkConflictError();
    }
    // Refresh only fetches page 1; invalidate every cached page for the work to avoid
    // mixing freshly fetched page 1 with outdated later pages.
    clearLitresReviewsCache(work.workId);
    saveLitresLink(bookId, work, now);
    saveCachedLitresReviews(work.workId, safeSort, safePage, reviews.hasMore, reviews.items, now);
    savedLink = getLitresLink(bookId);
  }).immediate();

  return formatLinkedPayload(savedLink, {
    page: safePage,
    sort: safeSort,
    hasMore: reviews.hasMore,
    items: reviews.items
  });
}

export async function getBookLitresData(book, { page = 1, sort = 'rating', refresh = false, auto = true, fetchImpl } = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSort = sort === 'date' ? 'date' : 'rating';
  const fetchOpts = fetchImpl ? { fetchImpl } : {};

  const existingLink = getLitresLink(book.id);
  if (existingLink) {
    if (refresh) {
      return linkBookToLitresArt(book.id, Number(existingLink.art_id), {
        page: safePage,
        sort: safeSort,
        fetchImpl,
        expectedLink: {
          artId: Number(existingLink.art_id),
          fetchedAt: existingLink.fetched_at
        }
      });
    }
    const cached = getCachedLitresReviews(Number(existingLink.art_id), safeSort, safePage);
    if (cached) {
      return formatLinkedPayload(existingLink, {
        page: safePage,
        sort: safeSort,
        hasMore: cached.hasMore,
        items: cached.items
      });
    }
    const cacheGeneration = getLitresCacheGeneration(existingLink.art_id);
    const reviews = await fetchLitresReviews(
      Number(existingLink.art_id),
      { page: safePage, sort: safeSort },
      fetchOpts
    );
    const now = new Date().toISOString();
    db.transaction(() => {
      const currentLink = getLitresLink(book.id);
      if (!isSameLitresLink(currentLink, existingLink.art_id, existingLink.fetched_at)) return;
      if (getLitresCacheGeneration(existingLink.art_id) !== cacheGeneration) return;
      saveCachedLitresReviews(Number(existingLink.art_id), safeSort, safePage, reviews.hasMore, reviews.items, now);
    }).immediate();
    return formatLinkedPayload(existingLink, {
      page: safePage,
      sort: safeSort,
      hasMore: reviews.hasMore,
      items: reviews.items
    });
  }

  const expectedBook = getBookIdentity(book.id);

  const title = String(book?.title || '').trim();
  const bookAuthors = extractBookAuthors(book);
  const primaryAuthor = extractPrimaryAuthor(book);
  const authorWords = primaryAuthor.split(' ').filter(Boolean);
  const shortAuthor = authorWords.length >= 3 ? authorWords.slice(0, 2).join(' ') : primaryAuthor;
  const surnameOnly = authorWords[0] || '';

  const authorQueries = [];
  if (title && shortAuthor) authorQueries.push(`${title} ${shortAuthor}`);
  if (title && surnameOnly && surnameOnly !== shortAuthor) authorQueries.push(`${title} ${surnameOnly}`);

  let candidates = [];
  for (const q of authorQueries) {
    const raw = await searchLitresBooks(q, fetchOpts);
    candidates = filterCandidatesByBookAuthors(raw, book);
    if (candidates.length) break;
  }

  const maxVoters = candidates.reduce((m, c) => Math.max(m, c.voters || 0), 0);
  const onlyExcerpts = candidates.length > 0 && candidates.every((c) => isExcerptWork(c));
  const shouldAlsoSearchTitleOnly =
    Boolean(title) &&
    (candidates.length === 0 || maxVoters < 100 || onlyExcerpts || bookAuthors.length >= 2);

  if (shouldAlsoSearchTitleOnly) {
    const rawTitleOnly = await searchLitresBooks(title, fetchOpts);
    const titleFiltered = filterCandidatesByBookAuthors(rawTitleOnly, book);
    candidates = mergeCandidatesByWorkId(candidates, titleFiltered);
  }
  if (!candidates.length) {
    return { status: 'not_found', candidates: [] };
  }

  // Explicit candidate-pick mode: never save a link from a GET. This is used after
  // «Change work» so the deterministic auto-match cannot immediately bind the old work again.
  if (auto === false) {
    return {
      status: 'candidates',
      candidates: sortLitresCandidates(candidates, book).slice(0, 10)
    };
  }

  const exact = pickExactLitresCandidate(candidates, book);
  if (exact) {
    return linkBookToLitresArt(book.id, exact.workId, {
      page: safePage,
      sort: safeSort,
      fetchImpl,
      onlyIfUnlinked: true,
      expectedBook
    });
  }

  return {
    status: 'candidates',
    candidates: sortLitresCandidates(candidates, book).slice(0, 10)
  };
}
