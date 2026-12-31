import { isUtf8 } from 'node:buffer';
import { SizedCache } from '../../services/sized-cache.js';
import { allowGuestMedia } from '../../middleware/rate-limiter-browse.js';
import fs from 'node:fs';
import path from 'node:path';
import iconv from 'iconv-lite';
import { getSharp } from '../../services/sharp-loader.js';
import {
  coverCacheId, getCoverOverride, getCoverRevision,
  acquireSharpSlot,
  releaseSharpSlot,
  ALLOWED_BOOK_IMAGE_TYPES,
  detectImageMimeFromBuffer,
  normalizeBookImageForClient,
  computeBufferEtag,
  matchesIfNoneMatch,
  getCachedCoverThumb,
  setCachedCoverThumb,
  getDiskCachedCoverThumb,
  cacheGeneratedCoverThumb,
  coverThumbGeneration,
  invalidateCoverThumbCaches,
  coverThumbCacheKey,
  getCoverWidth,
  getCoverHeight,
  getCoverQuality
} from '../../services/cover.js';
import { scheduleCoverTone, setCoverToneSource, clearCoverToneMissing } from '../../services/cover-tones.js';
import { config } from '../../config.js';
import { readBookSample } from '../../services/book-sample.js';
import { canOpenInWebReader, sampleContentFilename, sampleFormat } from '../../utils/book-format.js';
import { getSetting, isBookInActiveView, guestSamplesOnly } from '../../db.js';
import { t } from '../../i18n.js';
import { ApiErrorCode, apiFail } from '../../api-errors.js';
import { requireReaderAccess, requireBrowseAuth, requireBrowseOrOpds } from '../../middleware/auth.js';
import { invalidateUserPageCaches } from '../../services/cache.js';
import { cacheRegistry, workerMemoryMB } from '../../services/cache-registry.js';
import { apiBookPath, bookPagePath } from '../../utils/book-ref.js';
import { DETAILS_CACHE_MAX } from '../../constants.js';
import { getBookById, getBooksByIds, getBookDuplicateCandidates, getAuthorFlibustaSourceId, getLibraryRoot, getSourceRoot, effectiveSourceFlibustaForBook, normalizeBookId, recordReadingHistory, resolveAuthorName, splitAuthorValues } from '../../inpx.js';
import { getOrExtractBookDetails, getStoredBookDetailsCover, bookUsesSevenZipArchive, getBookPublishInfo } from '../../fb2.js';
import { annotationBbCodeToHtml } from '../../html-sanitize.js';
import { parseEnvTimeoutMs, promiseWithTimeout } from '../../utils/async-timeout.js';
import {
  readFlibustaCover,
  listFlibustaIllustrationsForBook,
  readFlibustaIllustrationForBook,
  readFlibustaAuthorPortraitForAuthorName,
  readFlibustaBookReviewHtml
} from '../../flibusta-sidecar.js';

/* Cover tones are computed through the same sharp slots as thumbs (one at a time, in the background). */
const SHARP_SLOTS = { acquire: acquireSharpSlot, release: releaseSharpSlot };
/* Lists schedule missing tones from the disk thumb cache (covers cached by the browser / app never come back). */
setCoverToneSource({
  ...SHARP_SLOTS,
  loadCached: async (bookId) => (await getDiskCachedCoverThumb(coverThumbCacheKey(coverCacheId(bookId))))?.data || null,
});

const detailsCache = new SizedCache(Math.min(24, workerMemoryMB / 128) * 1024 ** 2);

cacheRegistry.register('detailsCache', {
  tags: ['catalog', 'covers'],
  clear: () => detailsCache.clear(),
  stats: () => ({ entries: detailsCache.size, bytes: detailsCache.bytes, maxEntries: DETAILS_CACHE_MAX })
});

/** /api/books/:id/content for files that are not FB2 / EPUB. */
const CONTENT_MIME_BY_EXT = {
  pdf: 'application/pdf',
  djvu: 'image/vnd.djvu',
  cbz: 'application/vnd.comicbook+zip',
  txt: 'text/plain; charset=utf-8'
};

function cachedDetails(book) {
  const cached = detailsCache.get(book.id);
  if (cached) {
    const staleDbFlibusta =
      Number(book.sourceFlibusta) !== 1 && effectiveSourceFlibustaForBook(book) === 1;
    // A card rendered while the book file was still downloading holds no annotation and must not
    // answer forever: keep serving it, but only until getOrExtractBookDetails can settle it.
    const unsettled = !cached.annotationResolved;
    if (!staleDbFlibusta && !unsettled) {
      return cached;
    }
    detailsCache.delete(book.id);
  }
  return null;
}

const SILENT_LIMIT_RES = {
  set() { return this; },
  status() { return this; },
  type() { return this; },
  json() { return this; },
  send() { return this; }
};

export function allowBookDetails(req, res, book) {
  return Boolean(req.user?.username || cachedDetails(book)) || allowGuestMedia(req, res);
}

/**
 * Consume one guest media token for a best-effort secondary detail read (e.g. series hero
 * annotation, OPDS book annotation) without writing a 429 onto the real response so the
 * enclosing page or feed can still render cleanly when the guest budget is exhausted.
 */
export function tryConsumeGuestDetailsBudget(req, book) {
  if (req.user?.username || (book && cachedDetails(book))) return true;
  return allowGuestMedia(req, SILENT_LIMIT_RES);
}

async function getDetails(book) {
  const cached = cachedDetails(book);
  if (cached) return cached;
  const details = await getOrExtractBookDetails(book, { skipCoverAugment: true });
  // BB-codes become HTML here, so the book page, /details (Android) and card hovers all get it.
  const annotation = annotationBbCodeToHtml(details.annotation, details.annotationIsHtml);
  const lite = {
    title: details.title,
    annotation: annotation.annotation,
    annotationIsHtml: annotation.annotationIsHtml,
    publishYear: details.publishYear || null,
    isbn: details.isbn || '',
    metaResolved: Boolean(details.metaResolved),
    annotationResolved: Boolean(details.annotationResolved),
    cover: details.cover ? { contentType: details.cover.contentType, hasData: true } : null
  };
  detailsCache.set(book.id, lite, DETAILS_CACHE_MAX);
  return lite;
}

async function getDetailsFull(book) {
  return getOrExtractBookDetails(book);
}

function clearBookDetailsCache() {
  detailsCache.clear();
}

function invalidateBookDetails(bookId) {
  if (!bookId) return false;
  let removed = detailsCache.delete(bookId);
  const canonical = normalizeBookId(bookId);
  if (canonical && canonical !== bookId) {
    removed = detailsCache.delete(canonical) || removed;
  }
  return removed;
}

function bookFlibustaSidecarEffective(book) {
  return effectiveSourceFlibustaForBook(book) === 1;
}

// --- Cover resolution ---

async function resolveBestCoverBook(book, { limit = 8 } = {}) {
  if (!book) return null;
  const candidates = getBookDuplicateCandidates(book.id, limit);
  const seen = new Set();
  const ordered = [];
  if (book?.id) {
    ordered.push(book);
    seen.add(String(book.id));
  }
  for (const candidate of candidates) {
    const id = String(candidate?.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ordered.push(candidate);
  }
  for (const candidate of ordered) {
    try {
      const details = await getDetails(candidate);
      if (details?.cover) return candidate;
    } catch {
      /* ignore broken candidate */
    }
  }
  return null;
}

async function tryFastSidecarCover(book) {
  if (!book?.archiveName || !bookFlibustaSidecarEffective(book)) return null;
  try {
    const root = getSourceRoot(book.sourceId);
    return await readFlibustaCover(root, book.archiveName, book);
  } catch {
    return null;
  }
}

const COVER_RESOLVE_MS = parseEnvTimeoutMs('COVER_RESOLVE_TIMEOUT_MS', 8_000);
const coverResolveInflight = new Map();
const coverThumbInflight = new Map();

function sendCachedMedia(req, res, contentType, data, etag = computeBufferEtag(data)) {
  // A metadata edit can change the cover at the same URL.
  res.set('Cache-Control', /\/cover(?:-thumb)?\/?$/.test(req.path) ? 'private, no-cache' : 'private, max-age=86400');
  if (etag) {
    res.set('ETag', etag);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      return res.status(304).end();
    }
  }
  res.type(contentType);
  return res.send(data);
}

async function generateCoverThumb(bookId, cacheKey, hd) {
  const version = coverThumbGeneration();
  const jobKey = version + ':' + cacheKey;
  const existing = coverThumbInflight.get(jobKey);
  if (existing) return existing;

  const job = Promise.resolve().then(async () => {
    const book = getBookById(bookId);
    if (!book) {
      return { status: 404, transient: false };
    }
    let details;
    try {
      details = await promiseWithTimeout(resolveBestCoverDetails(book), COVER_RESOLVE_MS, `cover-thumb ${bookId}`);
    } catch {
      return { status: 404, transient: true };
    }
    const coverMimeHead = detectImageMimeFromBuffer(details?.cover?.data);
    if (!coverMimeHead || !ALLOWED_BOOK_IMAGE_TYPES.has(coverMimeHead)) {
      invalidateCoverThumbCaches(book.id);
      return { status: 404, transient: false };
    }

    const coverBuffer = details.cover.data;
    const coverMime = coverMimeHead;
    let outBuf = coverBuffer;
    let outType = 'image/webp';
    const sharp = await getSharp();
    if (sharp) {
      let gotSlot = false;
      try {
        await acquireSharpSlot();
        gotSlot = true;
        outBuf = await sharp(coverBuffer, { failOn: 'none' })
          .resize({
            width: hd ? Math.min(1200, getCoverWidth() * 2) : getCoverWidth(),
            height: hd ? Math.min(1600, getCoverHeight() * 2) : getCoverHeight(),
            fit: 'inside',
            withoutEnlargement: true
          })
          .webp({ quality: getCoverQuality(), effort: hd ? 4 : 2 })
          .toBuffer();
      } catch {
        outType = coverMime;
        outBuf = coverBuffer;
      } finally {
        if (gotSlot) releaseSharpSlot();
      }
    } else {
      /* Обработка отключена — отдаём оригинал без ресайза */
      outType = coverMime;
      outBuf = coverBuffer;
    }

    const etag = await cacheGeneratedCoverThumb(cacheKey, outType, outBuf, hd, version);
    if (!hd) {
      const thumb = outBuf;
      clearCoverToneMissing(book.id);
      scheduleCoverTone(book.id, async () => thumb, SHARP_SLOTS);
    }
    return { status: 200, contentType: outType, data: outBuf, etag };
  }).finally(() => {
    if (coverThumbInflight.get(jobKey) === job) {
      coverThumbInflight.delete(jobKey);
    }
  });

  coverThumbInflight.set(jobKey, job);
  return job;
}

async function resolveBestCoverDetails(book) {
  if (!book?.id) return null;
  const custom = getCoverOverride(book.id);
  if (custom) return { cover: { contentType: 'image/webp', data: custom } };
  const id = coverThumbGeneration() + ':' + book.id;
  const existing = coverResolveInflight.get(id);
  if (existing) return existing;

  const job = Promise.resolve().then(async () => {
    try {
      const sidecarCover = await tryFastSidecarCover(book);
      if (sidecarCover?.data?.length) return { cover: sidecarCover };

      const storedCover = getStoredBookDetailsCover(book);
      if (storedCover?.data?.length) {
        const mime = detectImageMimeFromBuffer(storedCover.data);
        if (mime && ALLOWED_BOOK_IMAGE_TYPES.has(mime)) return { cover: storedCover };
      }

      /* Solid .7z: извлечение FB2 ради обложки каталога занимает десятки секунд,
         держит 7z-слоты и замораживает Android (таймаут → reconnect loop). */
      if (bookUsesSevenZipArchive(book)) return { cover: null };

      let details = await getDetailsFull(book);
      if (details?.cover) return details;
      const bestCoverBook = await resolveBestCoverBook(book, { limit: 4 });
      if (bestCoverBook && bestCoverBook.id !== book.id) {
        const bestSidecarCover = await tryFastSidecarCover(bestCoverBook);
        if (bestSidecarCover?.data?.length) return { cover: bestSidecarCover };
        details = await getDetailsFull(bestCoverBook);
      }
      return details;
    } finally {
      coverResolveInflight.delete(id);
    }
  });

  coverResolveInflight.set(id, job);
  return job;
}

// --- Utility ---

async function asyncMapLimit(items, limit, mapper) {
  const arr = Array.isArray(items) ? items : [];
  const out = new Array(arr.length);
  const max = Math.max(1, Math.min(24, Math.floor(Number(limit) || 1)));
  let index = 0;
  const workers = Array.from({ length: Math.min(max, arr.length) }, async () => {
    for (; ;) {
      const i = index++;
      if (i >= arr.length) return;
      out[i] = await mapper(arr[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function safeRecordReadingHistory(username, bookId) {
  try {
    recordReadingHistory(username, bookId);
  } catch (error) {
    if (error?.code === 'SQLITE_BUSY') {
      return;
    }
    throw error;
  }
}


export { detailsCache, getDetails, getDetailsFull, clearBookDetailsCache, invalidateBookDetails, bookFlibustaSidecarEffective, resolveBestCoverDetails, safeRecordReadingHistory, COVER_RESOLVE_MS };

export function registerBookMediaRoutes(app, { renderReader, resolveAuthorNameLoose }) {
  // --- Book details API ---
  app.get('/api/books/:id/details', requireBrowseAuth, async (req, res, next) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      if (!allowBookDetails(req, res, book)) return;
      const details = await getDetails(book);
      res.json({
        annotation: details.annotation,
        annotationIsHtml: Boolean(details.annotationIsHtml),
        coverAvailable: Boolean(details.cover || getCoverRevision(book.id)),
        publishYear: details.publishYear || null,
        isbn: details.isbn || '',
        fantlabEnabled: Boolean(req.user?.username) && getSetting('fantlab_enabled') === '1',
        litresEnabled: Boolean(req.user?.username) && getSetting('litres_enabled') === '1'
      });
    } catch (error) {
      next(error);
    }
  });

  /** Year + ISBN of the edition (FB2 <publish-info>); reads the archive once when not cached yet. */
  app.get('/api/books/:id/publish-info', requireBrowseAuth, async (req, res, next) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      const info = await getBookPublishInfo(book, { allowRead: () => allowGuestMedia(req, res) });
      if (!info) return;
      res.json({ publishYear: info.publishYear || null, isbn: info.isbn || '' });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/books/details-batch', requireBrowseAuth, async (req, res, next) => {
    try {
      const idsRaw = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const ids = [...new Set(idsRaw.map((x) => String(x || '').trim()).filter(Boolean))];
      if (!ids.length) {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, 'ids must be a non-empty array');
      }
      if (ids.length > 200) {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, 'too many ids (max 200)');
      }

      const canonicalById = new Map(ids.map((id) => [id, normalizeBookId(id)]));
      const booksMap = getBooksByIds([...new Set(canonicalById.values())]);
      const ready = new Map();
      const missing = [];
      function remember(book, details) {
        ready.set(book.id, {
          annotation: details.annotation,
          annotationIsHtml: Boolean(details.annotationIsHtml),
          coverAvailable: Boolean(details.cover || getCoverRevision(book.id))
        });
      }
      for (const book of booksMap.values()) {
        const cached = cachedDetails(book);
        if (cached) remember(book, cached);
        else missing.push(book);
      }
      if (!allowGuestMedia(req, res, missing.length)) return;
      await asyncMapLimit(missing, 6, async (book) => {
        try {
          remember(book, await getDetails(book));
        } catch {
          /* skip broken item */
        }
      });
      const items = {};
      for (const [id, canonical] of canonicalById) {
        if (ready.has(canonical)) items[id] = ready.get(canonical);
      }
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  // --- Book review ---
  app.get('/api/books/:id/review', requireBrowseAuth, async (req, res, next) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      if (!allowGuestMedia(req, res)) return;
      let html = '';
      try {
        html = await readFlibustaBookReviewHtml(book, getSourceRoot(book.sourceId));
      } catch {
        html = '';
      }
      res.json({ html: html || '' });
    } catch (error) {
      next(error);
    }
  });

  // --- Cover routes ---
  app.get('/api/books/:id/cover', requireBrowseOrOpds, async (req, res, next) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) {
        return res.status(404).end();
      }
      if (!coverResolveInflight.has(coverThumbGeneration() + ':' + book.id) && !allowGuestMedia(req, res)) return;
      let details;
      try {
        details = await promiseWithTimeout(resolveBestCoverDetails(book), COVER_RESOLVE_MS, `cover ${book.id}`);
      } catch {
        res.set('X-Cover-Transient', '1');
        return res.status(404).end();
      }
      const coverMime = detectImageMimeFromBuffer(details?.cover?.data);
      if (coverMime && ALLOWED_BOOK_IMAGE_TYPES.has(coverMime)) {
        return sendCachedMedia(req, res, coverMime, details.cover.data);
      }
      invalidateCoverThumbCaches(book.id);
      return res.status(404).end();
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/books/:id/cover-thumb', requireBrowseOrOpds, async (req, res, next) => {
    try {
      // Check the active catalog BEFORE the memory/disk caches: a deleted, suppressed or hidden
      // book must not keep serving cached cover bytes. Canonicalize legacy U+FFFD ids to the
      // NUL-scoped id used by the cache and cover_tones before the lookup.
      const bookId = normalizeBookId(req.params.id);
      if (!bookId || !isBookInActiveView(bookId)) {
        return res.status(404).end();
      }
      // Additive `hd=1`: twice the configured size, for E-Ink readers (~300 ppi) where
      // the normal thumb is upscaled and looks soft. Cached apart from the normal one.
      const hd = req.query.hd === '1';
      const cacheKey = coverThumbCacheKey(coverCacheId(bookId), hd);
      const ifNoneMatch = req.headers['if-none-match'] || '';

      // 1. Check in-memory cache FIRST (cheapest). HD thumbs skip it: ~4× larger, disk is enough.
      const cached = hd ? null : getCachedCoverThumb(cacheKey);
      if (cached?.data?.length) {
        clearCoverToneMissing(bookId);
        scheduleCoverTone(bookId, async () => cached.data, SHARP_SLOTS);
        return sendCachedMedia(req, res, cached.contentType || 'image/webp', cached.data, cached.etag);
      }

      // 2. Check disk cache BEFORE expensive cover resolution (stat + ETag 304 before readFile)
      const diskCached = await getDiskCachedCoverThumb(cacheKey, { ifNoneMatch });
      if (diskCached?.notModified) {
        res.set('Cache-Control', 'private, no-cache');
        res.set('ETag', diskCached.etag);
        return res.status(304).end();
      }
      if (diskCached?.data?.length) {
        const etag = diskCached.etag || computeBufferEtag(diskCached.data);
        if (!hd) {
          setCachedCoverThumb(cacheKey, diskCached.contentType, diskCached.data, etag);
          clearCoverToneMissing(bookId);
          scheduleCoverTone(bookId, async () => diskCached.data, SHARP_SLOTS);
        }
        return sendCachedMedia(req, res, diskCached.contentType || 'image/webp', diskCached.data, etag);
      }

      // 3. Cache miss — coalesce concurrent cover-thumb generation by cacheKey
      if (!coverThumbInflight.has(coverThumbGeneration() + ':' + cacheKey) && !allowGuestMedia(req, res)) return;
      const generated = await generateCoverThumb(bookId, cacheKey, hd);
      if (generated.status !== 200) {
        if (generated.transient) res.set('X-Cover-Transient', '1');
        return res.status(generated.status).end();
      }
      return sendCachedMedia(req, res, generated.contentType, generated.data, generated.etag);
    } catch (error) {
      next(error);
    }
  });

  // --- Illustrations ---
  app.get('/api/books/:id/illustrations', requireBrowseAuth, async (req, res, next) => {
    try {
      if (guestSamplesOnly(req.user)) return res.json({ items: [] });
      const book = getBookById(req.params.id);
      if (!book) {
        return res.json({ items: [] });
      }
      if (!allowGuestMedia(req, res)) return;
      if (!bookFlibustaSidecarEffective(book)) {
        return res.json({ items: [] });
      }
      const root = getSourceRoot(book.sourceId);
      const list = await listFlibustaIllustrationsForBook(root, book);
      res.json({
        items: list.map((x) => ({
          index: x.index,
          url: `${apiBookPath(book.id, `illustration/${x.index}`)}`
        }))
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/books/:id/illustration/:idx', requireBrowseAuth, async (req, res, next) => {
    try {
      if (guestSamplesOnly(req.user)) return res.status(404).end();
      const book = getBookById(req.params.id);
      if (!book) {
        return res.status(404).end();
      }
      const idx = parseInt(req.params.idx, 10);
      if (!Number.isFinite(idx)) {
        return res.status(400).end();
      }
      if (!allowGuestMedia(req, res)) return;
      if (!bookFlibustaSidecarEffective(book)) {
        return res.status(404).end();
      }
      const root = getSourceRoot(book.sourceId);
      const img = await readFlibustaIllustrationForBook(root, book, idx);
      if (!img) {
        return res.status(404).end();
      }
      const normalized = await normalizeBookImageForClient(img);
      if (!normalized) {
        return res.status(415).end();
      }
      return sendCachedMedia(req, res, normalized.contentType, normalized.data);
    } catch (error) {
      next(error);
    }
  });

  // --- Author portraits ---
  app.get('/api/books/:id/author-photo', requireBrowseAuth, async (req, res, next) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) {
        return res.status(404).end();
      }
      if (!allowGuestMedia(req, res)) return;
      const primaryAuthor = book.authorsList?.[0] || splitAuthorValues(book.authors || '')[0] || '';
      if (!primaryAuthor || !bookFlibustaSidecarEffective(book)) {
        return res.status(404).end();
      }
      const root = getSourceRoot(book.sourceId);
      const pic = await promiseWithTimeout(
        readFlibustaAuthorPortraitForAuthorName(primaryAuthor, root),
        COVER_RESOLVE_MS,
        `author-photo ${book.id}`
      ).catch(() => null);
      if (!pic) {
        return res.status(404).end();
      }
      const normalized = await normalizeBookImageForClient(pic);
      if (!normalized) {
        return res.status(415).end();
      }
      return sendCachedMedia(req, res, normalized.contentType, normalized.data);
    } catch (error) {
      next(error);
    }
  });

  // OPDS clients load portraits of navigation entries with their Basic credentials, like covers.
  app.get('/api/authors/portrait', requireBrowseOrOpds, async (req, res, next) => {
    try {
      let name = String(req.query.name || '').trim();
      if (!name) {
        return res.status(400).end();
      }
      if (!allowGuestMedia(req, res)) return;
      const resolved = resolveAuthorName(name) || resolveAuthorNameLoose(name);
      if (resolved) name = resolved;
      const sourceId = getAuthorFlibustaSourceId(name);
      if (sourceId == null) {
        return res.status(404).end();
      }
      const root = getSourceRoot(sourceId);
      const pic = await promiseWithTimeout(
        readFlibustaAuthorPortraitForAuthorName(name, root),
        COVER_RESOLVE_MS,
        'authors/portrait'
      ).catch(() => null);
      if (!pic) {
        return res.status(404).end();
      }
      const normalized = await normalizeBookImageForClient(pic);
      if (!normalized) {
        return res.status(415).end();
      }
      return sendCachedMedia(req, res, normalized.contentType, normalized.data);
    } catch (error) {
      next(error);
    }
  });

  // --- Reader ---
  app.get('/read/:id', requireBrowseAuth, requireReaderAccess, async (req, res, next) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) return res.status(404).send(t('book.notFound'));
      const username = req.user?.username || '';
      if (username) {
        safeRecordReadingHistory(username, book.id);
        invalidateUserPageCaches(username);
      }
      const sample = guestSamplesOnly(req.user);
      if (sample && !sampleFormat(book.ext)) return res.redirect('/login');
      if (!sample && !canOpenInWebReader(book.ext) && sampleFormat(book.ext)) {
        return res.redirect(bookPagePath(book.id));
      }
      if (!sample && !allowBookDetails(req, res, book)) return;
      const details = sample ? null : await getDetails(book);
      res.set('Cache-Control', 'private, no-store');
      res.vary('Cookie, Authorization, Accept-Language');
      res.send(renderReader({ book, details, sample, user: req.user, csrfToken: req.csrfToken || '' }));
    } catch (error) {
      next(error);
    }
  });

  // --- Book content ---
  app.get(['/api/books/:id/content', '/api/books/:id/content/:filename'], requireBrowseAuth, requireReaderAccess, async (req, res, next) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      res.set('Cache-Control', 'private, no-store');
      res.vary('Cookie, Authorization, Accept-Language');
      // Keep Android's /content full-file contract even if the device token expires.
      if (guestSamplesOnly(req.user)) {
        const expectedFilename = sampleContentFilename(book.ext);
        if (!expectedFilename || req.params.filename !== expectedFilename) {
          return apiFail(res, 401, ApiErrorCode.UNAUTHORIZED, t('api.auth.unauthorized'));
        }
        const sample = await readBookSample(book).catch(error => {
          if (error.code === 'SERVER_BUSY' || error.code === 'BOOK_FILE_MISSING') throw error;
          return null;
        });
        if (!sample?.buffer?.length) return apiFail(res, 422, ApiErrorCode.VALIDATION, t('book.sampleUnavailable'));
        return res.type(sample.contentType).send(sample.buffer);
      }
      const { readBookBufferForDelivery } = await import('../../fb2.js');
      const { withCatalogEdits } = await import('../../conversion.js');
      const buffer = await withCatalogEdits(book, await readBookBufferForDelivery(book));
      const ext = String(book.ext || 'fb2').toLowerCase();
      if (ext === 'fb2') {
        // Avoid a full XML string and re-encoding for already valid UTF-8.
        const header = buffer.toString('latin1', 0, 256);
        if (/^(?:\xEF\xBB\xBF)?\s*<\?xml\s+[^?>]*?\bencoding=["']utf-?8["']/i.test(header) && isUtf8(buffer)) {
          return res.type('application/xml; charset=utf-8').send(buffer);
        }
        if (bookFlibustaSidecarEffective(book)) {
          res.type('application/xml; charset=utf-8');
          res.send(buffer.toString('utf8'));
        } else {
          let xml = buffer.toString('utf8');
          const encodingMatch = xml.match(/encoding=["']([^"']+)["']/i);
          const declaredEncoding = encodingMatch ? encodingMatch[1].toLowerCase() : '';
          if (declaredEncoding && declaredEncoding !== 'utf-8' && declaredEncoding !== 'utf8') {
            try {
              xml = iconv.decode(buffer, declaredEncoding);
            } catch {
              xml = buffer.toString('utf-8');
            }
            xml = xml.replace(/encoding=["'][^"']+["']/i, 'encoding="utf-8"');
          } else if (!encodingMatch && xml.includes('\uFFFD')) {
            xml = iconv.decode(buffer, 'win1251');
          }
          res.type('application/xml; charset=utf-8');
          res.send(xml);
        }
      } else if (ext === 'epub') {
        res.type('application/epub+zip');
        res.send(buffer);
      } else {
        // PDF: the web reader shows it in the browser's own viewer (iframe) — octet-stream would download it.
        res.type(CONTENT_MIME_BY_EXT[ext] || 'application/octet-stream');
        res.send(buffer);
      }
    } catch (error) {
      next(error);
    }
  });
}
