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
  const n2 = normalizeMatchText(candidate.nameOrig);
  if ((n1 && n1 === normTitle) || (n2 && n2 === normTitle)) return 2;
  if (
    titleContainsWordBounded(n1, normTitle) ||
    titleContainsWordBounded(normTitle, n1) ||
    titleContainsWordBounded(n2, normTitle) ||
    titleContainsWordBounded(normTitle, n2)
  ) {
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

export function pickExactCandidate(candidates, book) {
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

function sortCandidates(candidates, book) {
  const normTitle = normalizeMatchText(book?.title || '');
  return [...candidates].sort((a, b) => {
    const scoreDiff = titleMatchScore(b, normTitle) - titleMatchScore(a, normTitle);
    if (scoreDiff !== 0) return scoreDiff;
    return (b.voters || 0) - (a.voters || 0);
  });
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

function fantlabCacheGenerationKey(workId) {
  return `review_cache_gen:fantlab:${String(workId)}`;
}

function getFantlabCacheGeneration(workId) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(fantlabCacheGenerationKey(workId));
  return Number(row?.value) || 0;
}

function bumpFantlabCacheGeneration(workId) {
  db.prepare(`
    INSERT INTO meta(key, value) VALUES(?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
  `).run(fantlabCacheGenerationKey(workId));
}

/** Drop cached pages for a work (all sorts by default) after a fresh upstream fetch. */
export function clearFantlabResponsesCache(workId, sort = '') {
  bumpFantlabCacheGeneration(workId);
  if (sort) {
    return db.prepare('DELETE FROM fantlab_responses_cache WHERE work_id = ? AND sort = ?')
      .run(workId, sort).changes;
  }
  return db.prepare('DELETE FROM fantlab_responses_cache WHERE work_id = ?').run(workId).changes;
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

function isSameFantlabLink(link, expectedWorkId, expectedFetchedAt) {
  return Boolean(link) &&
    Number(link.work_id) === Number(expectedWorkId) &&
    String(link.fetched_at) === String(expectedFetchedAt);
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

export async function linkBookToFantlabWork(bookId, workId, {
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

  const [work, responses] = await Promise.all([
    fetchFantlabWork(workId, fetchOpts),
    fetchFantlabResponses(workId, { page: safePage, sort: safeSort }, fetchOpts)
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
    const currentLink = getFantlabLink(bookId);
    if (expectedLink) {
      if (!isSameFantlabLink(currentLink, expectedLink.workId, expectedLink.fetchedAt)) {
        throw reviewLinkConflictError();
      }
    } else if (onlyIfUnlinked && currentLink) {
      throw reviewLinkConflictError();
    }
    // A refresh only re-fetches one page. Drop every cached page for the work first so
    // previously cached later pages cannot survive with older text/counts.
    clearFantlabResponsesCache(work.workId);
    saveFantlabLink(bookId, work, responses.totalCount, now);
    saveCachedFantlabResponses(work.workId, safeSort, safePage, responses.totalCount, responses.items, now);
    savedLink = getFantlabLink(bookId);
  }).immediate();

  return formatLinkedPayload(savedLink, {
    page: safePage,
    sort: safeSort,
    totalCount: responses.totalCount,
    items: responses.items
  });
}

export async function getBookFantlabData(book, { page = 1, sort = 'rating', refresh = false, auto = true, fetchImpl } = {}) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSort = sort === 'date' ? 'date' : 'rating';
  const fetchOpts = fetchImpl ? { fetchImpl } : {};

  const existingLink = getFantlabLink(book.id);
  if (existingLink) {
    if (refresh) {
      return linkBookToFantlabWork(book.id, Number(existingLink.work_id), {
        page: safePage,
        sort: safeSort,
        fetchImpl,
        expectedLink: {
          workId: Number(existingLink.work_id),
          fetchedAt: existingLink.fetched_at
        }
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
    const cacheGeneration = getFantlabCacheGeneration(existingLink.work_id);
    const responses = await fetchFantlabResponses(
      Number(existingLink.work_id),
      { page: safePage, sort: safeSort },
      fetchOpts
    );
    const now = new Date().toISOString();
    db.transaction(() => {
      const currentLink = getFantlabLink(book.id);
      if (!isSameFantlabLink(currentLink, existingLink.work_id, existingLink.fetched_at)) return;
      if (getFantlabCacheGeneration(existingLink.work_id) !== cacheGeneration) return;
      saveCachedFantlabResponses(Number(existingLink.work_id), safeSort, safePage, responses.totalCount, responses.items, now);
      if (responses.totalCount !== Number(existingLink.total_responses)) {
        db.prepare('UPDATE fantlab_book_links SET total_responses = ? WHERE book_id = ? AND work_id = ? AND fetched_at = ?')
          .run(responses.totalCount, String(book.id), existingLink.work_id, existingLink.fetched_at);
      }
    }).immediate();
    return formatLinkedPayload(existingLink, {
      page: safePage,
      sort: safeSort,
      totalCount: responses.totalCount,
      items: responses.items
    });
  }

  const expectedBook = getBookIdentity(book.id);

  // Not linked yet: search FantLab by title + primary author (dropping patronymic if >= 3 words),
  // then title + surname; if results are weak (empty, max voters < 100, only excerpts, or co-authored),
  // also run title-only search and merge author-matched candidates before picking.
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
    const raw = await searchFantlabWorks(q, fetchOpts);
    candidates = filterCandidatesByBookAuthors(raw, book);
    if (candidates.length) break;
  }

  const maxVoters = candidates.reduce((m, c) => Math.max(m, c.voters || 0), 0);
  const onlyExcerpts = candidates.length > 0 && candidates.every((c) => isExcerptWork(c));
  const shouldAlsoSearchTitleOnly =
    Boolean(title) &&
    (candidates.length === 0 || maxVoters < 100 || onlyExcerpts || bookAuthors.length >= 2);

  if (shouldAlsoSearchTitleOnly) {
    const rawTitleOnly = await searchFantlabWorks(title, fetchOpts);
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
      candidates: sortCandidates(candidates, book).slice(0, 10)
    };
  }

  const exact = pickExactCandidate(candidates, book);
  if (exact) {
    return linkBookToFantlabWork(book.id, exact.workId, {
      page: safePage,
      sort: safeSort,
      fetchImpl,
      onlyIfUnlinked: true,
      expectedBook
    });
  }

  return {
    status: 'candidates',
    candidates: sortCandidates(candidates, book).slice(0, 10)
  };
}
