import { db, getSetting } from '../db.js';
import { splitAuthorValues } from '../inpx.js';
import { annotationBbCodeToHtml, hasBbCode } from '../html-sanitize.js';
import { sanitizeHtml } from '../templates/shared.js';

export const FANTLAB_API_BASE = 'https://api.fantlab.ru';
export const FANTLAB_WORK_URL_BASE = 'https://fantlab.ru/work/';
export const FANTLAB_TIMEOUT_MS = 10_000;
export const FANTLAB_PAGE_SIZE = 15;
const FANTLAB_USER_AGENT = 'INPX-Library-Server/1.0 (+https://github.com/habsa/inpx-library-server)';

export function isFantlabEnabled() {
  return getSetting('fantlab_enabled') === '1';
}

function escapePlainText(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Render FantLab review text (plain text or BB-code with [spoiler]) into safe HTML.
 * Reuses annotationBbCodeToHtml + sanitizeHtml and preserves plain newlines as <br>.
 */
export function formatFantlabReviewHtml(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return '';
  let html;
  if (hasBbCode(raw)) {
    html = annotationBbCodeToHtml(raw, false).annotation;
  } else {
    html = escapePlainText(raw).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>');
  }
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
  // Primary token (usually surname in INPX "Фамилия Имя") must match.
  return candTokens.has(bookTokens[0]);
}

export function pickExactCandidate(candidates, book) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  if (candidates.length === 1) return candidates[0];

  const normTitle = normalizeMatchText(book?.title || '');
  const primaryAuthor = extractPrimaryAuthor(book);
  if (!normTitle) return null;

  const titleMatches = candidates.filter((c) => {
    const n1 = normalizeMatchText(c.name);
    const n2 = normalizeMatchText(c.nameOrig);
    return (n1 && n1 === normTitle) || (n2 && n2 === normTitle);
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
  const raw = Array.isArray(value) ? value[0] : value;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100) / 100;
}

function parseYear(value) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function parseNonNegInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

async function fetchFantlabJson(urlPath, { fetchImpl = globalThis.fetch, timeoutMs = FANTLAB_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') {
    const err = new Error('Fetch API is not available');
    err.code = 'FANTLAB_UPSTREAM';
    throw err;
  }
  const url = `${FANTLAB_API_BASE}${urlPath}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': FANTLAB_USER_AGENT,
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (cause) {
    const err = new Error(`FantLab request failed: ${cause?.message || String(cause)}`);
    err.code = 'FANTLAB_UPSTREAM';
    err.cause = cause;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(`FantLab responded with HTTP ${response.status}`);
    err.code = 'FANTLAB_UPSTREAM';
    err.status = response.status;
    throw err;
  }
  try {
    return await response.json();
  } catch (cause) {
    const err = new Error('FantLab returned invalid JSON');
    err.code = 'FANTLAB_UPSTREAM';
    err.cause = cause;
    throw err;
  }
}

export async function searchFantlabWorks(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const data = await fetchFantlabJson(`/search-works.json?q=${encodeURIComponent(q)}`, opts);
  const matches = Array.isArray(data?.matches) ? data.matches : [];
  const seen = new Set();
  const out = [];
  for (const m of matches) {
    const workId = Number(m?.work_id);
    if (!Number.isInteger(workId) || workId <= 0 || seen.has(workId)) continue;
    seen.add(workId);
    const name = String(m?.rusname || m?.name || '').trim();
    const nameOrig = String(m?.name || '').trim();
    const author = String(m?.all_autor_rusname || m?.autor_rusname || m?.all_autor_name || '').trim();
    const type = String(m?.name_show_im || m?.name_eng || '').trim();
    out.push({
      workId,
      name: name || nameOrig,
      nameOrig,
      author,
      type,
      year: parseYear(m?.year),
      rating: parseRating(m?.rating),
      voters: parseNonNegInt(m?.markcount)
    });
  }
  return out;
}

export async function fetchFantlabWork(workId, opts = {}) {
  const data = await fetchFantlabJson(`/work/${encodeURIComponent(workId)}`, opts);
  const id = Number(data?.work_id) || Number(workId);
  const authors = Array.isArray(data?.authors)
    ? data.authors.map((a) => String(a?.name || a?.name_orig || '').trim()).filter(Boolean).join(', ')
    : '';
  const ratingVal = parseRating(data?.rating?.rating ?? data?.rating?.true_rating);
  return {
    workId: id,
    name: String(data?.work_name || data?.work_name_orig || '').trim(),
    nameOrig: String(data?.work_name_orig || '').trim(),
    type: String(data?.work_type || '').trim(),
    year: parseYear(data?.work_year),
    author: authors,
    rating: ratingVal,
    voters: parseNonNegInt(data?.rating?.voters)
  };
}

export async function fetchFantlabResponses(workId, { page = 1, sort = 'rating' } = {}, opts = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSort = sort === 'date' ? 'date' : 'rating';
  const data = await fetchFantlabJson(
    `/work/${encodeURIComponent(workId)}/responses?page=${safePage}&sort=${safeSort}`,
    opts
  );
  const rawItems = Array.isArray(data?.items) ? data.items : [];
  const items = rawItems.map((item) => {
    const markNum = item?.mark != null && item?.mark !== '' ? Number(item.mark) : null;
    return {
      id: parseNonNegInt(item?.response_id),
      userName: String(item?.user_name || '').trim(),
      date: String(item?.response_date || '').trim(),
      dateIso: String(item?.response_date_iso || '').trim(),
      mark: markNum != null && Number.isFinite(markNum) ? markNum : null,
      votes: Number.isFinite(Number(item?.response_votes)) ? Math.floor(Number(item.response_votes)) : 0,
      textHtml: formatFantlabReviewHtml(item?.response_text || '')
    };
  });
  const totalCount = Math.max(items.length, parseNonNegInt(data?.total_count));
  return { totalCount, items };
}

// --- SQLite cache helpers ---

export function getFantlabLink(bookId) {
  return db.prepare(`
    SELECT book_id, work_id, work_name, work_name_orig, work_type, work_year,
           author_name, rating, voters, total_responses, fetched_at
    FROM fantlab_book_links
    WHERE book_id = ?
  `).get(String(bookId)) || null;
}

export function saveFantlabLink(bookId, work, totalResponses, fetchedAt) {
  db.prepare(`
    INSERT INTO fantlab_book_links (
      book_id, work_id, work_name, work_name_orig, work_type, work_year,
      author_name, rating, voters, total_responses, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(book_id) DO UPDATE SET
      work_id = excluded.work_id,
      work_name = excluded.work_name,
      work_name_orig = excluded.work_name_orig,
      work_type = excluded.work_type,
      work_year = excluded.work_year,
      author_name = excluded.author_name,
      rating = excluded.rating,
      voters = excluded.voters,
      total_responses = excluded.total_responses,
      fetched_at = excluded.fetched_at
  `).run(
    String(bookId),
    work.workId,
    work.name || '',
    work.nameOrig || '',
    work.type || '',
    work.year ?? null,
    work.author || '',
    work.rating ?? null,
    work.voters || 0,
    totalResponses || 0,
    fetchedAt
  );
}

export function deleteFantlabLink(bookId) {
  return db.prepare('DELETE FROM fantlab_book_links WHERE book_id = ?').run(String(bookId)).changes > 0;
}

export function getCachedFantlabResponses(workId, sort, page) {
  const row = db.prepare(`
    SELECT total_count, items_json, fetched_at
    FROM fantlab_responses_cache
    WHERE work_id = ? AND sort = ? AND page = ?
  `).get(workId, sort, page);
  if (!row) return null;
  try {
    const items = JSON.parse(row.items_json);
    if (!Array.isArray(items)) return null;
    return {
      totalCount: parseNonNegInt(row.total_count),
      items,
      fetchedAt: row.fetched_at
    };
  } catch {
    return null;
  }
}

export function saveCachedFantlabResponses(workId, sort, page, totalCount, items, fetchedAt) {
  db.prepare(`
    INSERT INTO fantlab_responses_cache (work_id, sort, page, total_count, items_json, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(work_id, sort, page) DO UPDATE SET
      total_count = excluded.total_count,
      items_json = excluded.items_json,
      fetched_at = excluded.fetched_at
  `).run(workId, sort, page, totalCount, JSON.stringify(items), fetchedAt);
}

function formatLinkedPayload(linkRow, { page, sort, totalCount, items }) {
  const workId = Number(linkRow.work_id);
  const effectiveTotal = Math.max(totalCount, items.length);
  return {
    status: 'linked',
    work: {
      workId,
      name: linkRow.work_name || '',
      nameOrig: linkRow.work_name_orig || '',
      type: linkRow.work_type || '',
      year: linkRow.work_year ?? null,
      author: linkRow.author_name || '',
      rating: linkRow.rating ?? null,
      voters: Number(linkRow.voters) || 0,
      url: `${FANTLAB_WORK_URL_BASE}${workId}`,
      fetchedAt: linkRow.fetched_at
    },
    reviews: {
      page,
      pageSize: FANTLAB_PAGE_SIZE,
      totalCount: effectiveTotal,
      hasMore: page * FANTLAB_PAGE_SIZE < effectiveTotal,
      sort,
      items
    }
  };
}

export async function linkBookToFantlabWork(bookId, workId, { page = 1, sort = 'rating', fetchImpl } = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSort = sort === 'date' ? 'date' : 'rating';
  const fetchOpts = fetchImpl ? { fetchImpl } : {};

  const [work, responses] = await Promise.all([
    fetchFantlabWork(workId, fetchOpts),
    fetchFantlabResponses(workId, { page: safePage, sort: safeSort }, fetchOpts)
  ]);

  const now = new Date().toISOString();
  saveFantlabLink(bookId, work, responses.totalCount, now);
  saveCachedFantlabResponses(work.workId, safeSort, safePage, responses.totalCount, responses.items, now);

  const savedLink = getFantlabLink(bookId);
  return formatLinkedPayload(savedLink, {
    page: safePage,
    sort: safeSort,
    totalCount: responses.totalCount,
    items: responses.items
  });
}

export async function getBookFantlabData(book, { page = 1, sort = 'rating', refresh = false, fetchImpl } = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSort = sort === 'date' ? 'date' : 'rating';
  const fetchOpts = fetchImpl ? { fetchImpl } : {};

  const existingLink = getFantlabLink(book.id);
  if (existingLink) {
    if (refresh) {
      return linkBookToFantlabWork(book.id, Number(existingLink.work_id), {
        page: safePage,
        sort: safeSort,
        fetchImpl
      });
    }
    const cached = getCachedFantlabResponses(Number(existingLink.work_id), safeSort, safePage);
    if (cached) {
      return formatLinkedPayload(existingLink, {
        page: safePage,
        sort: safeSort,
        totalCount: cached.totalCount,
        items: cached.items
      });
    }
    const responses = await fetchFantlabResponses(
      Number(existingLink.work_id),
      { page: safePage, sort: safeSort },
      fetchOpts
    );
    const now = new Date().toISOString();
    saveCachedFantlabResponses(Number(existingLink.work_id), safeSort, safePage, responses.totalCount, responses.items, now);
    if (responses.totalCount !== Number(existingLink.total_responses)) {
      db.prepare('UPDATE fantlab_book_links SET total_responses = ? WHERE book_id = ?')
        .run(responses.totalCount, String(book.id));
    }
    return formatLinkedPayload(existingLink, {
      page: safePage,
      sort: safeSort,
      totalCount: responses.totalCount,
      items: responses.items
    });
  }

  // Not linked yet: search FantLab by title + primary author, fallback to title.
  const title = String(book?.title || '').trim();
  const primaryAuthor = extractPrimaryAuthor(book);
  const fullQuery = [title, primaryAuthor].filter(Boolean).join(' ').trim();
  let candidates = fullQuery ? await searchFantlabWorks(fullQuery, fetchOpts) : [];
  if (!candidates.length && title && primaryAuthor) {
    candidates = await searchFantlabWorks(title, fetchOpts);
  }
  if (!candidates.length) {
    return { status: 'not_found', candidates: [] };
  }

  const exact = pickExactCandidate(candidates, book);
  if (exact) {
    return linkBookToFantlabWork(book.id, exact.workId, {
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
