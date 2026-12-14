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

function extractPrimaryAuthor(book) {
  const raw = String(book?.author || '').trim();
  if (!raw) return '';
  const parts = splitAuthorValues(raw);
  return (parts[0] || raw).trim();
}

function authorMatches(bookAuthor, candidateAuthor) {
  const normBook = normalizeMatchText(bookAuthor);
  const normCand = normalizeMatchText(candidateAuthor);
  if (!normBook || !normCand) return false;
  if (normCand.includes(normBook) || normBook.includes(normCand)) return true;
  const bookTokens = normBook.split(' ').filter((t) => t.length >= 2);
  if (!bookTokens.length) return false;
  const candTokens = new Set(normCand.split(' ').filter((t) => t.length >= 2));
  return candTokens.has(bookTokens[0]);
}

export function pickExactLitresCandidate(candidates, book) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  if (candidates.length === 1) return candidates[0];

  const normTitle = normalizeMatchText(book?.title || '');
  const primaryAuthor = extractPrimaryAuthor(book);
  if (!normTitle) return null;

  const titleMatches = candidates.filter((c) => {
    const n1 = normalizeMatchText(c.name);
    return n1 && n1 === normTitle;
  });

  if (titleMatches.length === 1 && (!primaryAuthor || authorMatches(primaryAuthor, titleMatches[0].author))) {
    return titleMatches[0];
  }
  if (primaryAuthor && titleMatches.length > 1) {
    const exactBoth = titleMatches.filter((c) => authorMatches(primaryAuthor, c.author));
    if (exactBoth.length === 1) return exactBoth[0];
  }
  return null;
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

export async function linkBookToLitresArt(bookId, artId, { page = 1, sort = 'rating', fetchImpl } = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSort = sort === 'date' ? 'date' : 'rating';
  const fetchOpts = fetchImpl ? { fetchImpl } : {};

  const [work, reviews] = await Promise.all([
    fetchLitresArt(artId, fetchOpts),
    fetchLitresReviews(artId, { page: safePage, sort: safeSort }, fetchOpts)
  ]);

  const now = new Date().toISOString();
  saveLitresLink(bookId, work, now);
  saveCachedLitresReviews(work.workId, safeSort, safePage, reviews.hasMore, reviews.items, now);

  const savedLink = getLitresLink(bookId);
  return formatLinkedPayload(savedLink, {
    page: safePage,
    sort: safeSort,
    hasMore: reviews.hasMore,
    items: reviews.items
  });
}

export async function getBookLitresData(book, { page = 1, sort = 'rating', refresh = false, fetchImpl } = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSort = sort === 'date' ? 'date' : 'rating';
  const fetchOpts = fetchImpl ? { fetchImpl } : {};

  const existingLink = getLitresLink(book.id);
  if (existingLink) {
    if (refresh) {
      return linkBookToLitresArt(book.id, Number(existingLink.art_id), {
        page: safePage,
        sort: safeSort,
        fetchImpl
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
    const reviews = await fetchLitresReviews(
      Number(existingLink.art_id),
      { page: safePage, sort: safeSort },
      fetchOpts
    );
    const now = new Date().toISOString();
    saveCachedLitresReviews(Number(existingLink.art_id), safeSort, safePage, reviews.hasMore, reviews.items, now);
    return formatLinkedPayload(existingLink, {
      page: safePage,
      sort: safeSort,
      hasMore: reviews.hasMore,
      items: reviews.items
    });
  }

  const title = String(book?.title || '').trim();
  const primaryAuthor = extractPrimaryAuthor(book);
  const fullQuery = [title, primaryAuthor].filter(Boolean).join(' ').trim();
  let candidates = fullQuery ? await searchLitresBooks(fullQuery, fetchOpts) : [];
  if (!candidates.length && title && primaryAuthor) {
    candidates = await searchLitresBooks(title, fetchOpts);
  }
  if (!candidates.length) {
    return { status: 'not_found', candidates: [] };
  }

  const exact = pickExactLitresCandidate(candidates, book);
  if (exact) {
    return linkBookToLitresArt(book.id, exact.workId, {
      page: safePage,
      sort: safeSort,
      fetchImpl
    });
  }

  return {
    status: 'candidates',
    candidates: candidates.slice(0, 10)
  };
}
