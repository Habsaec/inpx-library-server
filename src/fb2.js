import fs from 'node:fs';
import path from 'node:path';
import unzipper from 'unzipper';
import { config } from './config.js';
import { db, getSourceById } from './db.js';
import { statSyncCached } from './utils/fs-probe.js';
import { getLibraryRoot, getSourceRoot, effectiveSourceFlibustaForBook } from './inpx.js';
import { readArchiveEntryBuffer, ARCHIVE_ENTRY_NOT_FOUND } from './archives.js';
import { isSevenZipPath } from './seven-zip.js';
import { detectImageMimeFromBuffer } from './services/cover.js';
import {
  readFlibustaAnnotation,
  readFlibustaCover,
  mergeSidecarBinariesIntoFb2Xml,
  fb2SidecarMergeSignature,
  resolveLibraryArchiveFile,
  hasCoversArchives,
  hasImagesArchives
} from './flibusta-sidecar.js';
import { ensureEpubZipFromBookBuffer } from './epub-seven-zip.js';
import { mergedFb2CacheKey, readMergedFb2, storeMergedFb2, withMergedFb2Lock } from './fb2-sidecar-cache.js';
import { decodeXmlEntitiesOnce, normalizeCachedAnnotation, unwrapEscapedMarkup } from './html-sanitize.js';
import { isCalibreBook, readCalibreBookDetails } from './calibre.js';
import { isDocumentFormat } from './utils/book-format.js';
import { readFolderBookSidecarDetails } from './folder-sidecar-meta.js';

/** Кэш по корню источника: есть ли на диске covers|images (без обхода при каждой книге). */
const coverImageMediaRootCache = new Map();

function rootHasCoverOrImageMedia(root) {
  const key = path.resolve(String(root || ''));
  if (!key) return false;
  if (coverImageMediaRootCache.has(key)) return coverImageMediaRootCache.get(key);
  let v = false;
  try {
    v = hasCoversArchives(key) || hasImagesArchives(key);
  } catch {
    v = false;
  }
  coverImageMediaRootCache.set(key, v);
  return v;
}

/**
 * Пробовать обложку из Flibusta-sidecar (covers/images), если:
 * - effective flibusta в БД, или
 * - на диске у источника реально есть covers/ или images/ (флаг в БД мог быть 0).
 */
function shouldTryFlibustaCoverPaths(book) {
  if (!book?.archiveName) return false;
  if (bookHasFlibustaSidecar(book)) return true;
  const root = getSourceRoot(book.sourceId);
  return rootHasCoverOrImageMedia(root);
}

function decodeXml(value) {
  return decodeXmlEntitiesOnce(String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value = '') {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractCover(xml) {
  const coverPageMatch = xml.match(/<coverpage[^>]*>([\s\S]*?)<\/coverpage>/i);
  if (!coverPageMatch) {
    return null;
  }

  const imageTagMatch = coverPageMatch[1].match(/<image\b[^>]*\b(?:l:href|xlink:href|href)\s*=\s*(['"])(.*?)\1/i);
  if (!imageTagMatch) {
    return null;
  }

  const rawCoverId = String(imageTagMatch[2] || '').trim().replace(/^#/, '');
  if (!rawCoverId) {
    return null;
  }

  const binaryTagMatch = xml.match(new RegExp(
    `<binary\\b[^>]*\\bid\\s*=\\s*(["'])${escapeRegExp(rawCoverId)}\\1[^>]*>`,
    'i'
  ));
  if (!binaryTagMatch) {
    return null;
  }

  const contentTypeMatch = binaryTagMatch[0].match(/content-type\s*=\s*(['"])([^'"]+)\1/i);
  const contentType = contentTypeMatch ? contentTypeMatch[2] : 'image/jpeg';

  const binaryContentMatch = xml.match(new RegExp(
    `<binary\\b[^>]*\\bid\\s*=\\s*(["'])${escapeRegExp(rawCoverId)}\\1[^>]*>([\\s\\S]*?)<\\/binary>`,
    'i'
  ));
  if (!binaryContentMatch) {
    return null;
  }

  try {
    const data = Buffer.from(binaryContentMatch[2].replace(/\s+/g, ''), 'base64');
    if (!data.length) return null;
    return { contentType, data };
  } catch {
    return null;
  }
}

/** Fallback-обложка из файла рядом с книгой (для книг без archiveName). */
/** Полный путь отдельного файла книги папочного источника (не запись архива, не Calibre, не INPX) или null. */
function looseFolderBookPath(book) {
  if (!book?.sourceId || book.archiveName || !book.fileName || isCalibreBook(book)) return null;
  const source = getSourceById(Number(book.sourceId));
  if (source?.type !== 'folder' || !source.path) return null;
  const root = path.resolve(source.path);
  const full = path.resolve(root, `${book.fileName}.${book.ext}`);
  return full.startsWith(root + path.sep) ? full : null;
}

function findNearFileCover(book) {
  if (book.archiveName) return null;
  try {
    const sourceRoot = getSourceRoot(book.sourceId);
    const bookPath = path.resolve(sourceRoot, `${book.fileName}.${book.ext}`);
    const dir = path.dirname(bookPath);
    const base = path.basename(bookPath, `.${book.ext}`);
    const exts = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'];
    const candidates = [
      ...exts.map((e) => path.join(dir, base + e)),
      ...exts.flatMap((e) => [
        path.join(dir, 'cover' + e),
        path.join(dir, 'folder' + e)
      ])
    ];
    for (const p of candidates) {
      try {
        const st = fs.statSync(p);
        if (!st.isFile() || st.size === 0 || st.size > 10 * 1024 * 1024) continue;
        const data = fs.readFileSync(p);
        const mime = detectImageMimeFromBuffer(data);
        if (mime) return { contentType: mime, data };
      } catch {
        /* ignore missing files */
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Flibusta range-archive fallback: archives like f.fb2-862059-866064.zip contain
 * books with numeric IDs in [start, end]. When the INPX-declared archive name
 * doesn't exist on disk (e.g. "usr-ru-ok-poetry.zip"), we scan for range archives
 * that may contain the book by its libId. A dump may keep them in a folder next to
 * the .inpx instead of the root, so immediate subdirectories are scanned as well.
 */
const _rangeArchiveCache = new Map();
const RANGE_CACHE_TTL = 120_000;
const RANGE_ARCHIVE_NAME_RE = /^(.+)-(\d+)-(\d+)\.(zip|7z)$/i;

function readRangeArchives(dir, into) {
  try {
    for (const f of fs.readdirSync(dir)) {
      // Match patterns like: f.fb2-862059-866064.zip, f.usr-862059-866064.zip
      const m = f.match(RANGE_ARCHIVE_NAME_RE);
      if (!m) continue;
      const abs = path.join(dir, f);
      try { const st = statSyncCached(abs); if (!st || !st.isFile()) continue; } catch { continue; }
      into.push({ file: abs, start: Number(m[2]), end: Number(m[3]) });
    }
  } catch { /* no access */ }
}

function scanRangeArchiveDirs(root) {
  const dirs = [root];
  try {
    for (const f of fs.readdirSync(root)) {
      const abs = path.join(root, f);
      try { if (statSyncCached(abs)?.isDirectory()) dirs.push(abs); } catch { /* skip */ }
    }
  } catch { /* no access */ }
  return dirs;
}

function findRangeArchive(libraryRoot, book) {
  const libId = Number(book.libId || book.fileName || '');
  if (!Number.isFinite(libId) || libId <= 0) return null;

  const root = path.resolve(libraryRoot);
  const now = Date.now();
  let cached = _rangeArchiveCache.get(root);
  if (!cached || cached.expiresAt < now) {
    const entries = [];
    for (const dir of scanRangeArchiveDirs(root)) readRangeArchives(dir, entries);
    cached = { entries, expiresAt: now + RANGE_CACHE_TTL };
    _rangeArchiveCache.set(root, cached);
    // Limit cache size
    if (_rangeArchiveCache.size > 32) {
      const oldest = _rangeArchiveCache.keys().next().value;
      if (oldest !== undefined) _rangeArchiveCache.delete(oldest);
    }
  }

  for (const entry of cached.entries) {
    if (libId >= entry.start && libId <= entry.end) {
      if (entry.file.startsWith(root + path.sep) && fs.existsSync(entry.file)) return entry.file;
    }
  }
  return null;
}

/** Книга лежит в .7z (в т.ч. INPX пишет .zip, а на диске — одноимённый .7z). */
export function bookUsesSevenZipArchive(book) {
  if (!book?.archiveName) return false;
  if (isSevenZipPath(book.archiveName)) return true;
  try {
    const root = book.sourceId ? getSourceRoot(book.sourceId) : getLibraryRoot();
    if (!root) return false;
    const resolved = resolveLibraryArchiveFile(root, book.archiveName);
    return resolved ? isSevenZipPath(resolved) : false;
  } catch {
    return false;
  }
}

/** The book's file (or its INPX archive) is gone from disk: an expected 404, not a server fault. */
export const BOOK_FILE_MISSING = 'BOOK_FILE_MISSING';

export function isBookFileMissingError(err) {
  return err?.code === BOOK_FILE_MISSING;
}

function bookFileMissingError(filePath, cause) {
  const error = new Error(`Book file not found on disk: ${filePath}`);
  error.code = BOOK_FILE_MISSING;
  if (cause) error.cause = cause;
  return error;
}

export async function readBookBuffer(book) {
  if (!book.archiveName) {
    return readDirectFile(book);
  }

  const libraryRoot = book.sourceId ? getSourceRoot(book.sourceId) : getLibraryRoot();
  const resolvedRoot = path.resolve(libraryRoot);
  let archivePath =
    resolveLibraryArchiveFile(libraryRoot, book.archiveName) ||
    path.resolve(libraryRoot, book.archiveName);

  // Fallback: if the declared archive doesn't exist, try Flibusta range-based archives
  if (!fs.existsSync(archivePath)) {
    const rangePath = findRangeArchive(libraryRoot, book);
    if (rangePath) archivePath = rangePath;
  }

  if (!archivePath.startsWith(resolvedRoot + path.sep) && archivePath !== resolvedRoot) {
    throw new Error('Invalid archive path');
  }
  if (!fs.existsSync(archivePath)) throw bookFileMissingError(archivePath);
  const normalizedFileName = `${book.fileName}.${book.ext}`;
  try {
    return await readArchiveEntryBuffer(archivePath, normalizedFileName);
  } catch (err) {
    if (err?.code !== ARCHIVE_ENTRY_NOT_FOUND) throw err;
    // Libruks packs the book as <libid>.zip inside the range archive; the FB2 is inside that zip.
    const nested = await readNestedArchiveBookBuffer(archivePath, book);
    if (!nested) throw err;
    return nested;
  }
}

/**
 * Book packed as `<libid>.zip` inside a range archive (Libruks), the FB2 lying inside that zip:
 * the buffer of the FB2, or null when the archive holds no such entry.
 */
async function readNestedArchiveBookBuffer(archivePath, book) {
  let nested;
  try {
    nested = await readArchiveEntryBuffer(archivePath, `${book.fileName}.zip`);
  } catch {
    return null;
  }
  const wanted = `${book.fileName}.${book.ext}`.toLowerCase();
  const files = ((await unzipper.Open.buffer(nested)).files || []).filter((f) => f.type !== 'Directory');
  const alone = files.length === 1 && path.extname(files[0].path).toLowerCase() === `.${String(book.ext).toLowerCase()}`;
  const entry =
    files.find((f) => f.path.toLowerCase() === wanted) ||
    files.find((f) => f.path.toLowerCase().endsWith(`/${wanted}`)) ||
    (alone ? files[0] : null);
  if (!entry) return null;
  return entry.buffer();
}

async function readDirectFile(book) {
  const sourceRoot = getSourceRoot(book.sourceId);
  const filePath = path.resolve(sourceRoot, `${book.fileName}.${book.ext}`);
  const resolvedRoot = path.resolve(sourceRoot);
  if (!filePath.startsWith(resolvedRoot + path.sep) && filePath !== resolvedRoot) {
    throw new Error('Invalid file path');
  }
  const MAX_BOOK_SIZE = 100 * 1024 * 1024;
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (err) {
    // Deleted / moved outside the catalog (e.g. a format removed by hand from a Calibre book folder).
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') throw bookFileMissingError(filePath, err);
    throw err;
  }
  if (stat.size > MAX_BOOK_SIZE) {
    throw new Error(`Book file too large: ${(stat.size / 1024 / 1024).toFixed(1)} MB`);
  }
  return fs.promises.readFile(filePath);
}

export async function readBookXml(book) {
  const buffer = await readBookBuffer(book);
  return decodeFb2BufferToString(buffer);
}

function decodeFb2BufferToString(buffer) {
  const head = buffer.slice(0, 200).toString('latin1');
  const encMatch = head.match(/encoding\s*=\s*["']([^"']+)["']/i);
  const declared = (encMatch?.[1] || 'utf-8').toLowerCase().replace(/\s/g, '');
  if (declared === 'windows-1251' || declared === 'cp1251' || declared === 'win-1251') {
    return new TextDecoder('windows-1251').decode(buffer);
  }
  return buffer.toString('utf8');
}

/**
 * FB2 для выдачи в читалку / скачивание / конвертацию: для Flibusta sidecar вшивает обложку и иллюстрации из ZIP.
 */
export async function readBookBufferForDelivery(book) {
  const ext = String(book?.ext || 'fb2').toLowerCase();
  if (ext !== 'fb2' || !shouldTryFlibustaCoverPaths(book)) {
    let buffer = await readBookBuffer(book);
    if (ext === 'epub') {
      buffer = await ensureEpubZipFromBookBuffer(buffer, book, getSourceRoot(book.sourceId));
    }
    return buffer;
  }
  const root = getSourceRoot(book.sourceId);
  const key = mergedFb2CacheKey([
    book.id, book.archiveName, book.fileName, String(book.size ?? ''), String(book.date ?? ''),
    ...(await fb2SidecarMergeSignature(root, book))
  ]);
  return withMergedFb2Lock(key, async () => {
    const cached = await readMergedFb2(key);
    if (cached) return cached;
    const buffer = await readBookBuffer(book);
    const startedAt = Date.now();
    try {
      const xml = decodeFb2BufferToString(buffer);
      const merged = await mergeSidecarBinariesIntoFb2Xml(xml, book, root);
      const out = Buffer.from(merged, 'utf8');
      storeMergedFb2(key, out, Date.now() - startedAt);
      return out;
    } catch {
      return buffer;
    }
  });
}

/** Bump to re-read publish info of cached rows (lazily, on the next /publish-info request). */
export const BOOK_DETAILS_META_VERSION = 1;

function xmlSection(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? m[1] : '';
}

function firstYearIn(value) {
  const m = String(value || '').match(/\b(1[0-9]{3}|20[0-9]{2})\b/);
  if (!m) return null;
  const year = Number(m[1]);
  return year >= 1000 && year <= new Date().getFullYear() + 1 ? year : null;
}

/**
 * Year and ISBN of the edition from FB2 `<publish-info>`; without a publish year falls back to
 * `<title-info><date>` (when the work was written / first published). `<isbn>` often holds several
 * numbers or a prefix («ISBN 5-...») — the first ISBN-10/13 is kept.
 */
export function extractPublishInfo(xml) {
  const text = String(xml || '');
  const publish = xmlSection(text, 'publish-info');
  let year = firstYearIn(decodeXml(xmlSection(publish, 'year')));
  const isbnRaw = decodeXml(xmlSection(publish, 'isbn')).replace(/<[^>]*>/g, ' ');
  const isbnMatch = isbnRaw.match(/(?:97[89][- ]?)?(?:[0-9][- ]?){9}[0-9Xx]/);
  const isbn = isbnMatch ? isbnMatch[0].replace(/\s+/g, '').replace(/-+$/, '').toUpperCase() : '';
  if (!year) {
    const titleInfo = xmlSection(text, 'title-info');
    const dateValue = titleInfo.match(/<date\b[^>]*\bvalue\s*=\s*["']([^"']*)["']/i);
    const dateText = titleInfo.match(/<date\b[^>]*>([\s\S]*?)<\/date>/i);
    year = firstYearIn(dateValue?.[1]) || firstYearIn(decodeXml(dateText?.[1] || ''));
  }
  return { publishYear: year || null, isbn };
}

async function extractBookDetails(book) {
  const xml = await readBookXml(book);
  const annotationMatch = xml.match(/<annotation[^>]*>([\s\S]*?)<\/annotation>/i);
  const titleMatch = xml.match(/<book-title[^>]*>([\s\S]*?)<\/book-title>/i);
  let cover = extractCover(xml);
  if (!cover) cover = findNearFileCover(book);

  let title = titleMatch ? decodeXml(titleMatch[1]) : book.title;
  if (title.includes('\uFFFD')) title = book.title;
  let annotation = annotationMatch ? decodeXml(annotationMatch[1]) : '';
  if (annotation.includes('\uFFFD')) annotation = '';

  const isFb2 = String(book?.ext || 'fb2').toLowerCase() === 'fb2';
  const { publishYear, isbn } = isFb2 ? extractPublishInfo(xml) : { publishYear: null, isbn: '' };

  return { title, annotation, cover, publishYear, isbn };
}

/**
 * Для Flibusta sidecar обложку не храним в book_details_cache (как FLibrary — по запросу из архива).
 * При попадании в кэш без обложки подгружаем: ZIP → при отсутствии — из тела FB2.
 */
async function augmentFlibustaCoverIfMissing(cached, book) {
  if (cached.cover?.data?.length) return cached;
  const root = getSourceRoot(book.sourceId);
  try {
    const cov = await readFlibustaCover(root, book.archiveName, book);
    if (cov) return { ...cached, cover: cov };
  } catch {
    /* optional */
  }
  try {
    const xml = await readBookXml(book);
    const cover = extractCover(xml);
    if (cover) return { ...cached, cover };
  } catch {
    /* optional */
  }
  return cached;
}

let _stmtGetCachedDetails;
let _stmtGetStoredAnnotation;
let _stmtSaveCachedDetails;

function getCachedBookDetails(bookId) {
  if (!_stmtGetCachedDetails) {
    _stmtGetCachedDetails = db.prepare(`
      SELECT title, annotation, annotation_is_html AS annotationIsHtml,
             annotation_resolved AS annotationResolved,
             cover_content_type AS contentType, cover_data AS data,
             publish_year AS publishYear, isbn, meta_version AS metaVersion
      FROM book_details_cache
      WHERE book_id = ?
    `);
  }
  const row = _stmtGetCachedDetails.get(bookId);

  if (!row) {
    return null;
  }

  const annotation = normalizeCachedAnnotation(row.annotation, row.annotationIsHtml);
  const hasAnnotation = String(annotation.annotation || '').trim() !== '';
  return {
    title: row.title || '',
    annotation: annotation.annotation,
    annotationIsHtml: annotation.annotationIsHtml,
    publishYear: Number(row.publishYear) || null,
    isbn: row.isbn || '',
    metaResolved: (Number(row.metaVersion) || 0) >= BOOK_DETAILS_META_VERSION,
    // A non-empty annotation is final by definition; an empty one only when the book itself was read.
    annotationResolved: hasAnnotation || Number(row.annotationResolved) === 1,
    cover: row.data ? { contentType: row.contentType, data: row.data } : null
  };
}

/** Аннотация из book_details_cache (для OPDS и пр. — без чтения архива). */
export function getStoredBookAnnotation(bookId) {
  if (!bookId) return '';
  try {
    if (!_stmtGetStoredAnnotation) {
      _stmtGetStoredAnnotation = db.prepare(`SELECT annotation FROM book_details_cache WHERE book_id = ?`);
    }
    const row = _stmtGetStoredAnnotation.get(bookId);
    return unwrapEscapedMarkup(row?.annotation || '');
  } catch { return ''; }
}

/** Обложка из book_details_cache без чтения архива (для быстрых ответов /cover). */
export function getStoredBookDetailsCover(book) {
  if (!book?.id) return null;
  try {
    const cached = getCachedBookDetails(book.id);
    const c = cached?.cover;
    if (c?.data && Buffer.isBuffer(c.data) && c.data.length) {
      return { contentType: c.contentType || 'application/octet-stream', data: c.data };
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Writes a details row. Returns false when nothing worth caching was read.
 *
 * A card can be opened before the book file is on disk (the gate prefetches files in the
 * background, one at a time): the read fails and the annotation is empty. Such a row must NOT be
 * written — getCachedBookDetails would answer from it forever and the annotation would never
 * appear (real cases 3:302483, 3:240182, 3:505179, 3:385251). A row is written only when the read
 * settled the annotation (a non-empty one, or an empty one after the book itself was read) or when
 * it carries publish info; `annotation_resolved` records which of the two it is.
 */
function saveCachedBookDetails(bookId, details) {
  const annHtml = details.annotationIsHtml ? 1 : 0;
  const hasAnnotation = String(details.annotation || '').trim() !== '';
  const annotationResolved = hasAnnotation || details.annotationResolved === true;
  const worthSaving = annotationResolved || details.metaResolved === true;
  if (!worthSaving) return false;
  if (!_stmtSaveCachedDetails) {
    _stmtSaveCachedDetails = db.prepare(`
      INSERT INTO book_details_cache (
        book_id, title, annotation, annotation_is_html, annotation_resolved,
        cover_content_type, cover_data,
        publish_year, isbn, meta_version, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(book_id) DO UPDATE SET
        title = excluded.title,
        annotation = excluded.annotation,
        annotation_is_html = excluded.annotation_is_html,
        annotation_resolved = excluded.annotation_resolved,
        cover_content_type = excluded.cover_content_type,
        cover_data = excluded.cover_data,
        publish_year = excluded.publish_year,
        isbn = excluded.isbn,
        meta_version = excluded.meta_version,
        updated_at = CURRENT_TIMESTAMP
    `);
  }
  _stmtSaveCachedDetails.run(
    bookId,
    details.title || '',
    details.annotation || '',
    annHtml,
    annotationResolved ? 1 : 0,
    details.cover?.contentType || null,
    details.cover?.data || null,
    details.publishYear || null,
    details.isbn || '',
    // Only when the archive was actually parsed; otherwise /publish-info reads it later.
    details.metaResolved ? BOOK_DETAILS_META_VERSION : 0
  );
  return true;
}

let _stmtSavePublishInfo;
const publishInfoInFlight = new Map();

/**
 * Year + ISBN for the book page / apps. Cached rows answer without I/O; otherwise the FB2 is read
 * once (Flibusta SSR never opens the archive, rows cached before 2.13 have no publish info) and the
 * result — «nothing there» included — is stored, so the archive is not read again.
 */
export async function getBookPublishInfo(book) {
  const empty = { publishYear: null, isbn: '' };
  if (!book?.id) return empty;
  const cached = getCachedBookDetails(book.id);
  if (cached?.metaResolved) return { publishYear: cached.publishYear, isbn: cached.isbn };
  if (isCalibreBook(book)) {
    const details = await getOrExtractBookDetails(book, { skipCoverAugment: true });
    return details?.metaResolved ? { publishYear: details.publishYear || null, isbn: details.isbn || '' } : empty;
  }
  if (String(book.ext || 'fb2').toLowerCase() !== 'fb2') {
    // EPUB / PDF / CBZ папки: год и ISBN только из OPF / ComicInfo рядом (сохраняются один раз в кэше деталей).
    if (cached || !looseFolderBookPath(book)) return empty;
    const details = await getOrExtractBookDetails(book, { skipCoverAugment: true });
    return details?.metaResolved ? { publishYear: details.publishYear || null, isbn: details.isbn || '' } : empty;
  }
  const pending = publishInfoInFlight.get(book.id);
  if (pending) return pending;
  const work = (async () => {
    let info = empty;
    try {
      const xml = await readBookXml(book);
      info = extractPublishInfo(xml);
    } catch {
      return empty; // unreadable archive: do not mark resolved, a later request retries
    }
    try {
      if (!_stmtSavePublishInfo) {
        _stmtSavePublishInfo = db.prepare(`
          UPDATE book_details_cache
          SET publish_year = ?, isbn = ?, meta_version = ?, updated_at = CURRENT_TIMESTAMP
          WHERE book_id = ?
        `);
      }
      const res = _stmtSavePublishInfo.run(info.publishYear || null, info.isbn || '', BOOK_DETAILS_META_VERSION, book.id);
      if (!res.changes) {
        saveCachedBookDetails(book.id, {
          title: book.title || '', annotation: '', annotationIsHtml: false, cover: null,
          ...info, metaResolved: true
        });
      }
    } catch {
      /* cache is optional */
    }
    return info;
  })();
  publishInfoInFlight.set(book.id, work);
  try {
    return await work;
  } finally {
    publishInfoInFlight.delete(book.id);
  }
}

function bookHasFlibustaSidecar(book) {
  return effectiveSourceFlibustaForBook(book) === 1;
}

/**
 * The book's own bytes are on disk right now (cheap check, no unpacking).
 *
 * Used to decide whether an in-memory failure may still be served: a file that has appeared since
 * the failure (the gate finishes its download a few minutes later) must be read, not skipped.
 */
function bookFilePresent(book) {
  if (!book?.fileName) return false;
  try {
    if (book.archiveName) {
      const root = book.sourceId ? getSourceRoot(book.sourceId) : getLibraryRoot();
      return Boolean(resolveLibraryArchiveFile(root, book.archiveName));
    }
    const root = getSourceRoot(book.sourceId);
    return fs.existsSync(path.resolve(root, `${book.fileName}.${book.ext || 'fb2'}`));
  } catch {
    return false;
  }
}

const failedExtractCache = new Map();
const FAILED_EXTRACT_CACHE_MAX = 1024;
const FAILED_EXTRACT_TTL_MS = 600_000; // 10 минут: при постоянно битом архиве не пытаться перечитывать каждый запрос.

export async function getOrExtractBookDetails(book, { skipCoverAugment = false } = {}) {
  const cached = getCachedBookDetails(book.id);
  /*
   * A row that carries an empty annotation without `annotation_resolved` is not an answer: it was
   * written when the book could not be read (card opened before the gate downloaded the file), so
   * the annotation would stay empty forever. Re-read the book and replace the row; what the earlier
   * read did find (cover, publish info) is kept.
   */
  const unsettled = cached && !cached.annotationResolved ? cached : null;
  if (cached && !unsettled) {
    // Calibre: обложка (cover.jpg) уже в кэше или её нет (has_cover = 0) — не перебираем файлы рядом.
    if (!cached.cover && !book.archiveName && !isCalibreBook(book)) {
      const nearCover = findNearFileCover(book);
      if (nearCover) return { ...cached, cover: nearCover };
    }
    if (!skipCoverAugment && shouldTryFlibustaCoverPaths(book)) {
      return augmentFlibustaCoverIfMissing(cached, book);
    }
    return cached;
  }

  let details = {
    title: book.title || '',
    annotation: '',
    annotationIsHtml: false,
    annotationResolved: false,
    publishYear: null,
    isbn: '',
    metaResolved: false,
    cover: null
  };
  if (unsettled) {
    details.title = unsettled.title || details.title;
    details.publishYear = unsettled.publishYear || null;
    details.isbn = unsettled.isbn || '';
    details.metaResolved = Boolean(unsettled.metaResolved);
    details.cover = unsettled.cover || null;
  }

  // Calibre: аннотация, год, ISBN — из снимка metadata.db, обложка — cover.jpg; книга не распаковывается.
  if (isCalibreBook(book)) {
    const calibre = await readCalibreBookDetails(book).catch(() => null);
    if (calibre) {
      try {
        saveCachedBookDetails(book.id, calibre);
      } catch {
        /* кэш необязателен */
      }
      return calibre;
    }
  }

  // Отдельный файл папочного источника: OPF рядом важнее встроенного в книгу; у PDF / CBZ это
  // единственный источник аннотации, у CBZ обложка — первая страница (если рядом нет cover.jpg).
  const loosePath = looseFolderBookPath(book);
  if (loosePath) {
    const sidecar = await readFolderBookSidecarDetails(loosePath, book.ext).catch(() => null);
    if (sidecar) {
      if (sidecar.annotation) {
        details.annotation = sidecar.annotation;
        details.annotationIsHtml = sidecar.annotationIsHtml;
      }
      details.publishYear = sidecar.publishYear || null;
      details.isbn = sidecar.isbn || '';
      if (details.publishYear || details.isbn) details.metaResolved = true;
      if (sidecar.cover && !findNearFileCover(book)) details.cover = sidecar.cover;
    }
  }

  /*
   * Flibusta: prefer sidecar annotation/cover BEFORE unzipping the book archive.
   * Book page SSR uses skipCoverAugment and only needs annotation — opening fb2.zip
   * on NAS made /book/:id multi-second even when annotations.7z already had the text.
   */
  if (shouldTryFlibustaCoverPaths(book)) {
    const root = getSourceRoot(book.sourceId);
    try {
      const sideAnn = await readFlibustaAnnotation(root, book.archiveName, book.fileName);
      if (sideAnn.annotation) {
        details.annotation = sideAnn.annotation;
        details.annotationIsHtml = true;
      }
      // Reading proof: the shard of this book archive was actually extracted from etc/annotations.7z.
      if (sideAnn.resolved) details.annotationResolved = true;
    } catch {
      /* sidecar optional */
    }
    if (!skipCoverAugment) {
      try {
        const cov = await readFlibustaCover(root, book.archiveName, book);
        if (cov) details.cover = cov;
      } catch {
        /* optional */
      }
    }
  }

  /*
   * Book page / OPDS meta (skipCoverAugment): never unzip the book archive for Flibusta.
   * Annotation comes from etc/annotations.7z; cover is served later via /cover*.
   * Opening fb2.zip on NAS was the main delay when clicking a search result.
   * The «settled» flag is set ONLY at the sidecar read above (shard actually extracted) — a mirror
   * with covers/ but no etc/annotations.7z must stay unresolved instead of poisoning the row.
   */
  const flibustaSsrSkipArchive = skipCoverAugment && bookHasFlibustaSidecar(book);
  // PDF, DJVU, CBZ, TXT…: no FB2-style annotation or cover inside — never read the whole file for them
  // (a 100 MB PDF decoded as text on every book page). A cover next to a loose file still counts.
  const bookExt = String(book.ext || 'fb2').toLowerCase().replace(/^\./, '').replace(/\.zip$/, '');
  const fb2Like = bookExt === 'fb2' || bookExt === 'fbz';
  const needArchiveExtract =
    !flibustaSsrSkipArchive &&
    fb2Like &&
    !isDocumentFormat(book.ext) &&
    (!String(details.annotation || '').trim() ||
      (!skipCoverAugment && !details.cover?.data?.length));

  // Back off only the failed book read. Covers and sidecars can become available independently.
  const failEntry = failedExtractCache.get(book.id);
  const skipFailedExtract = needArchiveExtract && failEntry &&
    Date.now() - failEntry.ts < FAILED_EXTRACT_TTL_MS &&
    (failEntry.filePresent || !bookFilePresent(book));
  if (needArchiveExtract && !skipFailedExtract) {
    failedExtractCache.delete(book.id);
    try {
      const extracted = await extractBookDetails(book);
      if (!String(details.annotation || '').trim() && extracted.annotation) {
        details.annotation = extracted.annotation;
        details.annotationIsHtml = false;
      }
      if (extracted.title) details.title = extracted.title;
      if (!details.cover?.data?.length && extracted.cover?.data?.length) {
        details.cover = extracted.cover;
      }
      details.publishYear = details.publishYear || extracted.publishYear || null;
      details.isbn = details.isbn || extracted.isbn || '';
      details.metaResolved = true;
      // The book itself was read: an empty annotation is the real answer, not a failed attempt.
      details.annotationResolved = true;
    } catch (error) {
      if (failedExtractCache.size >= FAILED_EXTRACT_CACHE_MAX && !failedExtractCache.has(book.id)) {
        failedExtractCache.delete(failedExtractCache.keys().next().value);
      }
      failedExtractCache.set(book.id, {
        ts: Date.now(),
        filePresent: !isBookFileMissingError(error) && bookFilePresent(book)
      });
    }
  }

  if (details.cover && !details.cover.data?.length) details.cover = null;

  if (!details.cover && !book.archiveName) {
    const nearCover = findNearFileCover(book);
    if (nearCover) details.cover = nearCover;
  }

  if (!details.annotationIsHtml) details.annotationIsHtml = false;

  /*
   * A non-empty annotation is final by definition — the same rule `saveCachedBookDetails` writes
   * with annotation_resolved = 1 — so a caller must not see it as unsettled. Covers the OPF /
   * ComicInfo / Flibusta-shard sources that set `details.annotation` directly.
   */
  if (String(details.annotation || '').trim()) details.annotationResolved = true;

  /*
   * Document formats (PDF / DJVU / CBZ / TXT…) never yield an annotation from the book itself, only
   * from a sidecar OPF / ComicInfo / the PDF's own Info dict — all of those are read from the file
   * that has to be on disk. Once it is, «no annotation» is the final answer and may be cached; while
   * it is missing (the gate is still downloading) the answer is left unsettled so a later request
   * reads the file that has arrived.
   */
  if (isDocumentFormat(book.ext) && bookFilePresent(book)) details.annotationResolved = true;

  try {
    const persist = bookHasFlibustaSidecar(book)
      ? { ...details, cover: null }
      : details;
    saveCachedBookDetails(book.id, persist);
  } catch {
    /* кэш (BLOB) может отказать при ограничениях БД — страница книги не должна падать 500 */
  }
  return details;
}
