import { hasBackgroundPressure, runBackgroundTask } from './services/background-tasks.js';
import { setTimeout as delay } from 'node:timers/promises';
import { indexUnderPressure } from './services/index-pressure.js';
import { computeAdaptiveBatchSize } from './services/maintenance-gate.js';
import { queryAsync } from './services/query-pool.js';
import { hasActiveRequests } from './services/perf-metrics.js';
import { workerMemoryMB } from './services/cache-registry.js';
import fs from 'node:fs';
import path from 'node:path';
import { makeFolderBookId as makeBookId } from './folder-book-id.js';
import unzipper from 'unzipper';
import { listArchiveFiles, readArchiveEntryBuffer } from './archives.js';
import { parseEnvTimeoutMs, promiseWithTimeout } from './utils/async-timeout.js';
import { tempDirPath } from './utils/temp-dir.js';
import { resolveIndexImportMode } from './index-import-mode.js';
import iconv from 'iconv-lite';
import {
  db,
  getMeta,
  setMeta,
  updateSourceBookCount,
  updateSourceIndexedAt,
  reattachDetachedUserData,
  stashUserDataRefsForSource,
  runWithForeignKeysOff,
  stashMovedFolderBookRef,
  hasMovedFolderBookRefs,
  reattachMovedFolderUserData,
  finalizeMovedFolderRefsForSource,
  getBooksFtsStatus,
  dropBooksFtsTriggers,
  ensureBooksFtsTriggers,
  rebuildBooksFtsFromContent,
  invalidateBooksFtsHealthCache,
  beginFastSqliteImport,
  endFastSqliteImport,
  dropBulkImportIndexes,
  ensureBulkImportIndexes,
  ensureBulkImportIndexesAsync,
  beginExclusiveOperation,
  endExclusiveOperation,
  getSourceById,
  getSuppressedBookIds
} from './db.js';
import { saveIndexDates, clearIndexDates } from './db/index-dates.js';
import {
  enrichBookRow, normalizeText,
  bumpIndexNewBooks,
  repairBookJunctionLinks
} from './inpx.js';
import { getOrExtractBookDetails, detectDjvuMetadataTool, readDjvuMetadata, readFbzFb2Buffer } from './fb2.js';
import { prepareBookCatalogWriter } from './index-book-writer.js';
import { DOCUMENT_FORMATS } from './utils/book-format.js';
import { detectFormatFromFile, normalizeFormatExt } from './format-sniff.js';
import {
  cleanPdfTitle,
  folderSeriesMetadata,
  isGarbageOpfTitle,
  isGarbagePdfText,
  isZipComicFile,
  mergeBookMetadata,
  parseSidecarOpf,
  pickSidecarFbdName,
  pickSidecarOpfName,
  readComicInfo,
  decodeXmlBuffer,
  readPdfMetadata,
  readSidecarFbd,
  readSidecarOpf,
  splitPdfAuthors
} from './folder-sidecar-meta.js';
import { invalidateCoverThumbCaches, invalidateCoverThumbCachesMany } from './services/cover.js';
import { resolvePendingFavorites } from './services/pending-favorites.js';
import { clearKosyncXmlCache } from './services/kosync-position-bridge.js';
import { isServerBusyError } from './services/heavy-task-limiter.js';
import { logSystemEvent } from './services/system-events.js';
import { PERF_LOG_ENABLED, perfLog, readMemoryUsageMb } from './services/perf-log.js';

/** Уступка циклу событий без лишней задержки (см. inpx.js — setTimeout(2) накладывался тысячи раз). */
const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));
const BOOKS_FTS_DIRTY_META_KEY = 'books_fts_dirty';
const PERF_INDEX_BATCH_EVERY = Math.max(1, Number.parseInt(String(process.env.PERF_INDEX_BATCH_EVERY || '5'), 10) || 5);
const PERF_INDEX_MEM_EVERY = Math.max(1, Number.parseInt(String(process.env.PERF_INDEX_MEM_EVERY || '10'), 10) || 10);

/**
 * Фоновое предизвлечение обложек/аннотаций для книг источника.
 * Вызывается после индексации, чтобы при первом открытии страницы книги
 * данные уже были в book_details_cache.
 * @internal - вызывается только из indexFolder
 */
export async function warmupBookDetailsCache(sourceId, { limit = 200 } = {}) {
  try {
    await runBackgroundTask(`details:${sourceId}`, () => preloadBookDetails(sourceId, limit));
  } catch (err) {
    console.error('[cache-warmup] Failed:', err.message);
  }
}

async function preloadBookDetails(sourceId, limit) {
  const books = await queryAsync(`
    SELECT id, title, file_name AS fileName, archive_name AS archiveName,
           ext, lang, lib_id AS libId, source_id AS sourceId
    FROM books
    WHERE source_id = ? AND deleted = 0
      AND id NOT IN (SELECT book_id FROM book_details_cache)
    ORDER BY imported_at DESC
    LIMIT ?
  `, [sourceId, limit], { lane: 'heavy', priority: 'background' });

  if (!books.length) return;

  console.log(`[cache-warmup] Preloading details for ${books.length} books from source ${sourceId}`);

  // Group books by archive so the same archive is opened once
  const booksByArchive = new Map();
  for (const book of books) {
    const key = book.archiveName || '__flat__';
    if (!booksByArchive.has(key)) booksByArchive.set(key, []);
    booksByArchive.get(key).push(book);
  }

  let processed = 0;
  const WARMUP_BATCH = 2;
  for (const [, archiveBooks] of booksByArchive) {
    for (let i = 0; i < archiveBooks.length; i += WARMUP_BATCH) {
      // Optional preloading yields the disk to readers between batches.
      if (hasBackgroundPressure()) return;
      const batch = archiveBooks.slice(i, i + WARMUP_BATCH);
      await Promise.all(batch.map(book =>
        getOrExtractBookDetails(book).catch(err => {
          console.warn(`[cache-warmup] Failed to extract details for book ${book.id}:`, err.message);
        })
      ));
      processed += batch.length;
      await yieldEventLoop();
    }
  }
  console.log(`[cache-warmup] Completed: ${processed}/${books.length} books cached for source ${sourceId}`);
}

function readBoundedConcurrency(envName, fallback) {
  const raw = Number.parseInt(String(process.env[envName] || ''), 10);
  const n = Number.isFinite(raw) ? raw : fallback;
  return Math.max(1, Math.min(6, n));
}

function resolveMetadataExtractConcurrency(incremental) {
  const common = readBoundedConcurrency('INDEX_METADATA_CONCURRENCY', 3);
  const full = readBoundedConcurrency('INDEX_METADATA_CONCURRENCY_FULL', Math.max(common, 4));
  const inc = readBoundedConcurrency('INDEX_METADATA_CONCURRENCY_INCREMENTAL', common);
  return incremental ? inc : full;
}

function isAdaptiveConcurrencyEnabled() {
  const raw = String(process.env.INDEX_METADATA_ADAPTIVE || '1').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

async function measureEventLoopLagMs() {
  const started = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return Date.now() - started;
}

async function asyncMapLimit(items, limit, mapper) {
  const arr = Array.isArray(items) ? items : [];
  const out = new Array(arr.length);
  const max = Math.max(1, Math.floor(Number(limit) || 1));
  let index = 0;
  const workers = Array.from({ length: Math.min(max, arr.length) }, async () => {
    for (;;) {
      const i = index++;
      if (i >= arr.length) return;
      out[i] = await mapper(arr[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const SUPPORTED_EXTENSIONS = new Set(['fb2', 'fbz', 'epub', 'mobi', 'azw3']);
/**
 * PDF, DJVU, CBZ, CBR, CB7, TXT, RTF, DOCX — only as loose files (inside zip/7z containers readme.txt и т. п.
 * засорили бы каталог); метаданные — только из имени файла, файл не открывается.
 */
const LOOSE_ONLY_EXTENSIONS = new Set([...DOCUMENT_FORMATS, 'cb7']);
/** Файлы, которые заведомо не являются книгой по содержимому: не открываем их при сканировании. */
const NON_BOOK_SCAN_EXTENSIONS = new Set([
  'opf', 'fbd', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'svg', 'ico',
  'db', 'sqlite', 'log', 'tmp', 'part', 'bak', 'nfo', 'url', 'lnk'
]);

/** Каноническое расширение для индекса по реальной сигнатуре; null — файл не книга. */
async function sniffIndexedFormat(fullPath, physicalExt) {
  const detected = normalizeFormatExt(await detectFormatFromFile(fullPath, physicalExt));
  if (detected === 'rar' && physicalExt === 'cbr') return 'cbr';
  if (detected === '7z' && physicalExt === 'cb7') return 'cb7';
  if (physicalExt === 'cbr' && (detected === 'cbz' || detected === 'zip')) return 'cbr';
  if (SUPPORTED_EXTENSIONS.has(detected) || LOOSE_ONLY_EXTENSIONS.has(detected)) return detected;
  // Preserve the old behavior for a known book extension whose archive is unreadable or corrupt.
  if (SUPPORTED_EXTENSIONS.has(physicalExt) || LOOSE_ONLY_EXTENSIONS.has(physicalExt)) return physicalExt;
  return null;
}

const MAX_ATTENTION_ITEMS = 100;
const MAX_ATTENTION_STORED = 10_000;
const normalizeAttentionPath = (value) => String(value || '').replace(/\\/g, '/');

function createAttentionCollector() {
  const items = [];
  const allItems = [];
  let total = 0;
  return {
    add(relPath, reason) {
      total += 1;
      const item = { path: normalizeAttentionPath(relPath), reason };
      if (items.length < MAX_ATTENTION_ITEMS) items.push(item);
      if (allItems.length < MAX_ATTENTION_STORED) allItems.push(item);
    },
    snapshot() {
      const shown = allItems.slice(0, MAX_ATTENTION_ITEMS);
      const hidden = allItems.slice(MAX_ATTENTION_ITEMS);
      return {
        updatedAt: new Date().toISOString(),
        total,
        truncated: total > shown.length,
        items: shown,
        ...(hidden.length ? { hiddenItems: hidden } : {})
      };
    }
  };
}

/** Рекурсивный обход дерева; уступки циклу событий — иначе на больших зеркалах (Флибуста) HTTP «висит» минутами. */
const SCAN_YIELD_EVERY_DIRS = 48;

async function scanDirectory(rootPath, onScanTick = null, control = null, attention = null) {
  const waitIfPaused = async () => {
    if (typeof control?.waitIfPaused === 'function') {
      await control.waitIfPaused();
    }
  };
  const throwIfCancelled = () => {
    if (typeof control?.throwIfCancelled === 'function') {
      control.throwIfCancelled();
    }
  };
  const results = [];
  const containerArchives = [];
  const readableDirs = [];
  const MAX_WALK_DEPTH = 100;
  const visitedInodes = new Set();
  const stack = [{ path: rootPath, depth: 0 }];
  let hadReadErrors = false;
  let dirsVisited = 0;
  while (stack.length) {
    throwIfCancelled();
    await waitIfPaused();
    const { path: dir, depth } = stack.pop();
    if (depth > MAX_WALK_DEPTH) {
      console.warn(`[folder-indexer] max depth exceeded at ${dir}, skipping`);
      continue;
    }
    dirsVisited += 1;
    if (dirsVisited % SCAN_YIELD_EVERY_DIRS === 0) {
      await yieldEventLoop();
      if (onScanTick) {
        onScanTick({
          dirs: dirsVisited,
          looseFiles: results.length,
          containerArchives: containerArchives.length
        });
      }
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      hadReadErrors = true;
      attention?.add(normalizeAttentionPath(path.relative(rootPath, dir)) || '.', 'read_error');
      console.warn(`[folder-indexer] Cannot read directory ${dir}: ${err.message}`);
      continue;
    }
    readableDirs.push(normalizeAttentionPath(path.relative(rootPath, dir)) || '.');
    // OPF рядом с книгами берём из того же списка папки — без лишнего stat на каждую книгу.
    const fileNames = [];
    const bookFiles = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        try {
          const st = fs.statSync(fullPath);
          if (st.ino && visitedInodes.has(st.ino)) {
            console.warn(`[folder-indexer] symlink loop detected at ${fullPath}, skipping`);
            continue;
          }
          if (st.ino) visitedInodes.add(st.ino);
        } catch { /* stat failed, will fail on readdir later */ }
        stack.push({ path: fullPath, depth: depth + 1 });
      } else if (entry.isFile()) {
        fileNames.push(entry.name);
        const ext = path.extname(entry.name).slice(1).toLowerCase();
        if (NON_BOOK_SCAN_EXTENSIONS.has(ext)) continue;
        let detected = null;
        try {
          detected = await sniffIndexedFormat(fullPath, ext);
        } catch {
          detected = null;
        }
        // Known book extension with an unreadable/short body keeps its old meaning; unknown
        // extensions and archives are indexed only when their bytes prove a supported format.
        // A physical .zip that looks like FB2.ZIP stays a container archive for folder
        // sources: its inner .fb2 entry keeps archive_name/file_name semantics as before.
        const keepAsContainer = (ext === 'zip' || ext === '7z') && detected === 'fbz';
        if (detected && !keepAsContainer && (SUPPORTED_EXTENSIONS.has(ext) || LOOSE_ONLY_EXTENSIONS.has(ext) || detected !== ext)) {
          const file = {
            fullPath,
            relativePath: path.relative(rootPath, fullPath),
            ext: detected,
            physicalExt: ext,
            zipPath: null,
            zipEntry: null,
            sidecarOpf: null
          };
          results.push(file);
          bookFiles.push(file);
        } else if (detected === 'zip' || detected === '7z' || ext === 'zip' || ext === '7z') {
          containerArchives.push({
            fullPath,
            relativePath: path.relative(rootPath, fullPath),
            ext: detected === '7z' || detected === 'zip' ? detected : ext
          });
        }
      }
    }
    if (bookFiles.length && fileNames.some((name) => name.toLowerCase().endsWith('.opf'))) {
      const bookNames = bookFiles.map((file) => path.basename(file.fullPath));
      for (const file of bookFiles) {
        const opf = pickSidecarOpfName(fileNames, path.basename(file.fullPath), bookNames);
        if (opf) file.sidecarOpf = path.join(dir, opf);
      }
    }
    if (bookFiles.length && fileNames.some((name) => name.toLowerCase().endsWith('.fbd'))) {
      for (const file of bookFiles) {
        const fbd = pickSidecarFbdName(fileNames, path.basename(file.fullPath));
        if (fbd) file.sidecarFbd = path.join(dir, fbd);
      }
    }
  }
  if (onScanTick) {
    onScanTick({
      dirs: dirsVisited,
      looseFiles: results.length,
      containerArchives: containerArchives.length,
      done: true
    });
  }
  return { files: results, containerArchives, hadReadErrors, readableDirs };
}

const LIST_ARCHIVES_LOG_EVERY = 200;
const ARCHIVE_SCAN_CONCURRENCY = Math.max(
  1,
  Math.min(6, Number.parseInt(String(process.env.ARCHIVE_SCAN_CONCURRENCY || ''), 10) || 3)
);

export async function scanContainerArchives(rootPath, archives, onArchiveTick = null, control = null, attention = null) {
  const waitIfPaused = async () => {
    if (typeof control?.waitIfPaused === 'function') {
      await control.waitIfPaused();
    }
  };
  const throwIfCancelled = () => {
    if (typeof control?.throwIfCancelled === 'function') {
      control.throwIfCancelled();
    }
  };
  const results = [];
  const readableArchives = [];
  let hadListErrors = false;
  let listedCount = 0;
  let index = 0;
  const workers = Array.from({ length: Math.min(ARCHIVE_SCAN_CONCURRENCY, archives.length) }, async () => {
    for (;;) {
      const ai = index++;
      if (ai >= archives.length) return;
      const arch = archives[ai];
      try {
        throwIfCancelled();
        await waitIfPaused();
        const listed = await listArchiveFiles(arch.fullPath);
        readableArchives.push(normalizeAttentionPath(arch.relativePath));
        await yieldEventLoop();
        // Lightweight central-directory OPF matching for .zip containers only (never full-extract solid 7z).
        const zipDirMap = arch.ext === 'zip' ? new Map() : null;
        const normToRaw = arch.ext === 'zip' ? new Map() : null;
        if (zipDirMap) {
          for (const entry of listed) {
            const norm = path.posix.normalize(String(entry.path || '').replace(/\\/g, '/'));
            normToRaw.set(norm, entry.path);
            const dir = path.posix.dirname(norm);
            const base = path.posix.basename(norm);
            let bucket = zipDirMap.get(dir);
            if (!bucket) {
              bucket = { all: [], books: [], hasOpf: false, opfByName: new Map(), workNames: new Set() };
              zipDirMap.set(dir, bucket);
            }
            bucket.all.push(base);
            if (base.toLowerCase().endsWith('.opf')) {
              bucket.hasOpf = true;
              bucket.opfByName.set(base.toLowerCase(), base);
            }
            const ext = path.extname(base).slice(1).toLowerCase();
            if (SUPPORTED_EXTENSIONS.has(ext)) {
              bucket.books.push(base);
              bucket.workNames.add(path.parse(base).name.toLowerCase());
            }
          }
        }
        for (const entry of listed) {
          const ext = path.extname(entry.path).slice(1).toLowerCase();
          if (!SUPPORTED_EXTENSIONS.has(ext)) continue;
          const virtualRelPath = arch.relativePath + '/' + entry.path;
          let sidecarOpfEntry = null;
          if (zipDirMap) {
            const norm = path.posix.normalize(String(entry.path || '').replace(/\\/g, '/'));
            const dir = path.posix.dirname(norm);
            const base = path.posix.basename(norm);
            const bucket = zipDirMap.get(dir);
            if (bucket?.hasOpf) {
              const ownKey = `${path.parse(base).name.toLowerCase()}.opf`;
              const sharedOpf = bucket.workNames.size === 1 ? bucket.opfByName.get('metadata.opf') : null;
              const opfName = bucket.opfByName.get(ownKey) || sharedOpf;
              if (opfName) {
                const candidate = dir === '.' ? opfName : `${dir}/${opfName}`;
                sidecarOpfEntry = normToRaw.get(candidate) || null;
              }
            }
          }
          results.push({
            fullPath: arch.fullPath,
            relativePath: virtualRelPath,
            ext,
            zipPath: arch.relativePath,
            zipEntry: entry.path,
            sidecarOpfEntry,
            uncompressedSize: entry.uncompressedSize || 0
          });
        }
      } catch (err) {
        if (/cancelled by user/i.test(String(err?.message || err))) {
          throw err;
        }
        hadListErrors = true;
        attention?.add(arch.relativePath, 'read_error');
        const label = arch.ext === '7z' ? '7z' : 'ZIP';
        console.error(`[folder-indexer] Failed to read ${label} ${arch.fullPath}: ${err.message}`);
        logSystemEvent('warn', 'index', `Corrupted or unreadable ${label} archive: ${path.basename(arch.fullPath)}`, {
          path: arch.fullPath,
          error: err.message
        });
      } finally {
        listedCount += 1;
        if (listedCount > 0 && listedCount % LIST_ARCHIVES_LOG_EVERY === 0) {
          console.log(`[folder-index] archive listings ${listedCount}/${archives.length}, virtual files so far: ${results.length}`);
        }
        onArchiveTick?.({ listed: listedCount, totalArchives: archives.length, virtualFiles: results.length });
      }
    }
  });
  await Promise.all(workers);
  onArchiveTick?.({ listed: archives.length, totalArchives: archives.length, virtualFiles: results.length });
  return { entries: results, hadListErrors, readableArchives };
}

const TRAILING_FORMAT_TAG_RE = /(?:\s*(?:[-–—]\s*)?(?:[\[(](?:eBook|FB2|EPUB|PDF|DJVU|DJV)[\])]|(?<![\p{L}\d])(?:eBook|FB2|EPUB|PDF|DJVU|DJV)(?![\p{L}\d])))+\s*$/iu;
const YEAR_TOKEN = '(?:19|20)\\d{2}';
const SAFE_TRAILING_YEAR_RE = new RegExp(`\\s*[\\[(]\\s*(${YEAR_TOKEN})\\s*[\\])]\\s*$`);
// Magazines: a year immediately before an issue number, or an issue number before a
// parenthesized year. Requiring the left side to be a single dash-free phrase prevents
// an ordinary "Author - Title - 02 (2010)" from being mistaken for a magazine.
const MAGAZINE_YEAR_BEFORE_ISSUE_RE = new RegExp(`^([^-–—]+?)\\s+(${YEAR_TOKEN})\\s*[-–—]\\s*(?:№\\s*|#\\s*|No\\.?\\s*)?(\\d{1,3}(?:\\s*[-–—]\\s*\\d{1,3})?)$`, 'iu');
const MAGAZINE_ISSUE_BEFORE_YEAR_RE = new RegExp(`^([^-–—]+?)\\s*[-–—]\\s*(?:№\\s*|#\\s*|No\\.?\\s*)?(\\d{1,3}(?:\\s*[-–—]\\s*\\d{1,3})?)\\s*[\\[(]\\s*(${YEAR_TOKEN})\\s*[\\])]\\s*$`, 'iu');

const DOWNLOAD_SUFFIX = /_(?:rulit_me_\d+|litmir\.net_bid\d+(?:_original)?(?:_[a-f0-9]+)?)$/i;

export function parseFilenameMetadata(relativePath) {
  const parsed = path.parse(relativePath);
  const rawBaseName = parsed.name;
  const dirParts = parsed.dir ? parsed.dir.split(/[\\/]/).filter(Boolean) : [];

  // 1. Strip trailing format tags (eBook, FB2, EPUB, PDF, DJVU, DJV).
  let cleaned = rawBaseName.replace(DOWNLOAD_SUFFIX, '').trim();
  if (cleaned !== rawBaseName.trim()) {
    if (/_litmir\.net_/i.test(rawBaseName)) {
      cleaned = cleaned.replace(/^([\p{L}-]+)_([\p{L}-]+)_(?=.)/u, '$1 $2 - ').replaceAll('_', ' ');
    } else {
      cleaned = cleaned.replace(/[-_]+/g, ' ').replace(/^./u, c => c.toUpperCase());
    }
  }
  cleaned = cleaned.replace(TRAILING_FORMAT_TAG_RE, '').trim();
  if (!cleaned) cleaned = rawBaseName.trim();

  const asMagazineResult = (magTitle, issueRaw, yearRaw) => {
    const year = Number.parseInt(yearRaw, 10);
    const issue = issueRaw.replace(/\s*[-–—]\s*/g, '-').trim();
    return {
      title: `${magTitle.trim()} - №${issue} (${year})`,
      authors: '',
      series: '',
      seriesNo: '',
      publishYear: year,
      date: String(year),
      unparseableName: false,
      authorFromFilename: false
    };
  };
  const magYearFirst = cleaned.match(MAGAZINE_YEAR_BEFORE_ISSUE_RE);
  if (magYearFirst) return asMagazineResult(magYearFirst[1], magYearFirst[3], magYearFirst[2]);
  const magIssueFirst = cleaned.match(MAGAZINE_ISSUE_BEFORE_YEAR_RE);
  if (magIssueFirst) return asMagazineResult(magIssueFirst[1], magIssueFirst[2], magIssueFirst[3]);

  // Leading series ordinal ("1 - Author - Title"): keep it as seriesNo, parse the rest as usual.
  let leadingSeriesNo = '';
  const leadingOrdinal = cleaned.match(/^(\d{1,3})\s+[-–—]\s+(.+)$/);
  if (leadingOrdinal) {
    leadingSeriesNo = leadingOrdinal[1];
    cleaned = leadingOrdinal[2].trim();
  }

  // 2. Only explicit trailing bracketed years are safe to strip. A bare year inside
  // a title ("Moscow 2042", "2001 A Space Odyssey") stays part of the title.
  let publishYear = null;
  const trailingYear = cleaned.match(SAFE_TRAILING_YEAR_RE);
  if (trailingYear) {
    publishYear = Number.parseInt(trailingYear[1], 10);
    const stripped = cleaned.slice(0, trailingYear.index).trim();
    cleaned = stripped || String(publishYear);
  }

  let author = '';
  let title = cleaned;
  let series = '';
  let authorFromFilename = false;

  // 3. Split "Author - Title". A year at the end is allowed only when it is the
  // whole title ("George Orwell - 1984"), never an arbitrary token in the middle.
  const dashMatch = cleaned.match(/^(.+?)(?:\s+-\s+|\s*[–—]\s*)(.+)$/);
  if (dashMatch) {
    author = dashMatch[1].trim();
    title = dashMatch[2].trim();
    authorFromFilename = true;
    // Strip a trailing " - YYYY" / " - YYYY (Edition)" from the title part, but keep a sole year title.
    const titleYear = title.match(/^(.+?)\s+[-–—]\s+((?:19|20)\d{2})(?:\s*(\([^)]*\)))?\s*$/);
    if (titleYear) {
      title = titleYear[1].trim();
      if (!publishYear) publishYear = Number.parseInt(titleYear[2], 10);
      const suffix = titleYear[3];
      if (suffix && !/^\((?:19|20)\d{2}\)$/.test(suffix)) title = `${title} ${suffix}`;
    }
  }

  // In a subdirectory a long/parenthesized title followed by a year is a title, not an author.
  if (dirParts.length >= 1 && authorFromFilename && /^(?:19|20)\d{2}$/.test(title)
    && (author.length > 25 || /[(]/.test(author))) {
    publishYear = Number.parseInt(title, 10);
    title = author;
    author = '';
    authorFromFilename = false;
  }

  if (!author && dirParts.length >= 1) {
    // "Янссон Туве - Собрание произведений..." -> author part before the dash.
    const dirAuthor = dirParts[0].split(/\s+[-–—]\s+/)[0].trim();
    author = dirAuthor || dirParts[0];
  }
  if (!series && dirParts.length >= 2) {
    const cyclesIdx = dirParts.findIndex((part) => /^(?:циклы|cycles)$/i.test(part));
    series = cyclesIdx >= 0 && dirParts[cyclesIdx + 1] ? dirParts[cyclesIdx + 1] : dirParts[1];
  }
  if (!publishYear && new RegExp(`^${YEAR_TOKEN}$`).test(title)) {
    publishYear = Number.parseInt(title, 10);
  }

  const unparseableName = !cleaned || cleaned.length < 3 || !/\p{L}{2,}/u.test(cleaned);

  return {
    title,
    authors: author,
    series,
    seriesNo: leadingSeriesNo,
    publishYear,
    date: publishYear ? String(publishYear) : '',
    unparseableName,
    authorFromFilename
  };
}

function parseFb2Metadata(content) {
  const titleMatch = content.match(/<book-title[^>]*>([\s\S]*?)<\/book-title>/i);
  const title = titleMatch ? stripXmlTags(titleMatch[1]) : '';

  const titleInfoMatch = content.match(/<title-info[\s\S]*?<\/title-info>/i);
  const titleInfoBlock = titleInfoMatch ? titleInfoMatch[0] : content;
  const authorMatches = [...titleInfoBlock.matchAll(/<author>([\s\S]*?)<\/author>/gi)];
  const authors = authorMatches.map((m) => {
    const block = m[1];
    const last = extractTag(block, 'last-name');
    const first = extractTag(block, 'first-name');
    const middle = extractTag(block, 'middle-name');
    return [last, first, middle].filter(Boolean).join(' ');
  }).filter(Boolean);

  const genreMatches = [...titleInfoBlock.matchAll(/<genre[^>]*>([\s\S]*?)<\/genre>/gi)];
  const genres = genreMatches.map((m) => stripXmlTags(m[1]).trim()).filter(Boolean);

  const seqMatch = titleInfoBlock.match(/<sequence\s+name=["']([^"']+)["'](?:\s+number=["']([^"']+)["'])?/i);
  const series = seqMatch ? seqMatch[1] : '';
  const seriesNo = seqMatch ? (seqMatch[2] || '') : '';

  const langMatch = titleInfoBlock.match(/<lang[^>]*>([\s\S]*?)<\/lang>/i);
  const lang = langMatch ? stripXmlTags(langMatch[1]).trim() : '';

  const kwMatch = titleInfoBlock.match(/<keywords[^>]*>([\s\S]*?)<\/keywords>/i);
  const keywords = kwMatch ? stripXmlTags(kwMatch[1]).trim() : '';

  const dateMatch = titleInfoBlock.match(/<date[^>]*\bvalue=["']([^"']+)["']/i);
  const date = dateMatch ? dateMatch[1] : '';

  return { title, authors: authors.join(':'), genres: genres.join(':'), series, seriesNo, lang, keywords, date };
}

function parseEpubMetadata(filePath) {
  const zipOpenMs = parseEnvTimeoutMs('ARCHIVE_ZIP_OPEN_TIMEOUT_MS', 120_000);
  try {
    const zip = promiseWithTimeout(
      unzipper.Open.file(filePath),
      zipOpenMs,
      `epub open ${path.basename(filePath)}`
    );
    return zip.then((directory) => {
      const containerEntry = directory.files.find((f) => f.path === 'META-INF/container.xml');
      if (!containerEntry) return null;
      return containerEntry.buffer().then((buf) => {
        const containerXml = decodeXmlBuffer(buf);
        const rootFileMatch = containerXml.match(/rootfile[^>]+full-path=["']([^"']+)["']/i);
        if (!rootFileMatch) return null;
        const opfPath = rootFileMatch[1];
        const opfEntry = directory.files.find((f) => f.path === opfPath);
        if (!opfEntry) return null;
        return opfEntry.buffer().then((opfBuf) => {
          const opf = decodeXmlBuffer(opfBuf);
          return parseOpfMetadata(opf);
        });
      });
    });
  } catch {
    return Promise.resolve(null);
  }
}

function parseOpfMetadata(opf) {
  const title = extractDcTag(opf, 'title');
  const creatorsRaw = [...opf.matchAll(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/gi)];
  const authors = creatorsRaw.map((m) => stripXmlTags(m[1]).trim()).filter(Boolean);

  const subjects = [...opf.matchAll(/<dc:subject[^>]*>([\s\S]*?)<\/dc:subject>/gi)];
  const genres = subjects.map((m) => stripXmlTags(m[1]).trim()).filter(Boolean);

  const lang = extractDcTag(opf, 'language');

  const seriesMatch = opf.match(/<meta\s+name=["']calibre:series["']\s+content=["']([^"']+)["']/i);
  const seriesNoMatch = opf.match(/<meta\s+name=["']calibre:series_index["']\s+content=["']([^"']+)["']/i);
  const series = seriesMatch ? seriesMatch[1] : '';
  const seriesNo = seriesNoMatch ? seriesNoMatch[1] : '';

  const dateTag = extractDcTag(opf, 'date');
  const date = dateTag ? dateTag.slice(0, 10) : '';

  return { title, authors: authors.join(':'), genres: genres.join(':'), series, seriesNo, lang, keywords: '', date };
}

function extractTag(xml, tagName) {
  const match = xml.match(new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
  return match ? stripXmlTags(match[1]).trim() : '';
}

function extractDcTag(xml, tagName) {
  const match = xml.match(new RegExp(`<dc:${tagName}[^>]*>([\\s\\S]*?)<\\/dc:${tagName}>`, 'i'));
  return match ? stripXmlTags(match[1]).trim() : '';
}

function stripXmlTags(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMobiMetadata(buf) {
  if (buf.length < 132) return {};

  const numRecords = buf.readUInt16BE(76);
  if (numRecords < 1 || 78 + numRecords * 8 > buf.length) return {};
  const record0Offset = buf.readUInt32BE(78);
  if (record0Offset + 16 >= buf.length) return {};

  const rec = buf.slice(record0Offset);
  if (rec.length < 232) return {};

  const mobiMagic = rec.slice(16, 20).toString('ascii');
  if (mobiMagic !== 'MOBI') return {};

  const fullNameOffset = rec.readUInt32BE(84);
  const fullNameLength = rec.readUInt32BE(88);
  const encoding = rec.readUInt32BE(28);
  const codec = encoding === 65001 ? 'utf8' : 'latin1';

  let title = '';
  if (fullNameOffset + fullNameLength <= rec.length && fullNameLength > 0 && fullNameLength < 4096) {
    title = rec.slice(fullNameOffset, fullNameOffset + fullNameLength).toString(codec).trim();
  }

  const exthFlag = rec.readUInt32BE(128);
  if (!(exthFlag & 0x40)) return { title };

  const mobiHeaderLength = rec.readUInt32BE(20);
  const exthStart = 16 + mobiHeaderLength;
  if (exthStart + 12 > rec.length) return { title };

  const exthMagic = rec.slice(exthStart, exthStart + 4).toString('ascii');
  if (exthMagic !== 'EXTH') return { title };

  const exthCount = rec.readUInt32BE(exthStart + 8);
  let authors = [];
  let series = '';
  let seriesNo = '';
  let lang = '';
  let genres = [];
  let date = '';

  let pos = exthStart + 12;
  for (let i = 0; i < exthCount && pos + 8 <= rec.length; i++) {
    const type = rec.readUInt32BE(pos);
    const len = rec.readUInt32BE(pos + 4);
    if (len < 8 || pos + len > rec.length) break;
    const val = rec.slice(pos + 8, pos + len).toString(codec).trim();
    switch (type) {
      case 100: if (val) authors.push(val); break;
      case 105: if (val) genres.push(val); break;
      case 106: if (val) date = val.slice(0, 10); break;
      case 503: if (val && !title) title = val; break;
    }
    pos += len;
  }

  return {
    title: title || '',
    authors: authors.join(':'),
    genres: genres.join(':'),
    series,
    seriesNo,
    lang,
    keywords: '',
    date
  };
}

function parseFb2FromBuffer(raw) {
  return parseFb2Metadata(decodeXmlBuffer(raw));
}

/**
 * Метаданные файла: OPF рядом (`sidecarOpf`) и ComicInfo.xml (CBZ) важнее встроенных в книгу,
 * затем сама книга (FB2 / EPUB / MOBI / PDF), затем имя файла. Для отдельных PDF с явным
 * «Автор - Название» в имени файла имя важнее PDF Info; иначе PDF-метаданные заполняют поля,
 * а имя файла добирает пустые. В режиме «серия = папка» серия и номер тома, которых нет ни в одном
 * слое, берутся из папки и имени файла. Быстрое сканирование книгу не открывает, но OPF рядом
 * читает (маленький файл, найден ещё при обходе папок).
 */
async function extractMetadata(filePath, relativePath, ext, { zipEntry = null, zipPath = null, fastScan = false, sidecarOpf = null, sidecarOpfEntry = null, sidecarFbd = null, folderSeries = false, attention = null } = {}) {
  const nameForParsing = zipEntry || relativePath;
  const loose = !zipEntry;
  let opf = null;
  if (loose && sidecarOpf) {
    opf = await readSidecarOpf(sidecarOpf);
    if (!opf || opf.brokenOpf) {
      attention?.add(relativePath, 'broken_opf');
    } else if (opf.garbageTitle) {
      attention?.add(relativePath, 'garbage_title');
    }
  } else if (zipEntry && sidecarOpfEntry && String(filePath || '').toLowerCase().endsWith('.zip')) {
    try {
      const opfBuf = await readArchiveEntryForIndexer(filePath, sidecarOpfEntry);
        opf = parseSidecarOpf(decodeXmlBuffer(opfBuf));
      if (opf.brokenOpf) attention?.add(relativePath, 'broken_opf');
      else if (opf.garbageTitle) attention?.add(relativePath, 'garbage_title');
    } catch {
      attention?.add(relativePath, 'broken_opf');
    }
  }
  const comic = loose && !fastScan && await isZipComicFile(filePath, ext) ? await readComicInfo(filePath) : null;
  const pdfRaw = loose && !fastScan && ext === 'pdf' ? await readPdfMetadata(filePath) : null;
  const pdf = pdfRaw ? {
    ...pdfRaw,
    title: cleanPdfTitle(pdfRaw.title || '', path.parse(nameForParsing).name),
    authors: splitPdfAuthors(pdfRaw.authors || '').join(':'),
    keywords: isGarbagePdfText(pdfRaw.keywords || '') ? '' : (pdfRaw.keywords || ''),
    annotation: isGarbagePdfText(pdfRaw.annotation || '') ? '' : (pdfRaw.annotation || '')
  } : null;
  const fbd = loose && sidecarFbd ? await readSidecarFbd(sidecarFbd) : null;
  const embedded = fastScan ? null : await extractEmbeddedMetadata(filePath, relativePath, ext, zipEntry);
  const baseLayers = [fbd, comic, opf, embedded, pdf];
  const hadMetadataTitle = baseLayers.some((layer) => layer?.title);
  // Имя файла — когда больше нечего взять (как раньше), а для документов (PDF, CBZ…) всегда: прежде у них
  // были только имя файла, и автор «Автор - Название.pdf» не должен пропасть из-за названия из PDF.
  let filenameMeta = null;
  if (!hadMetadataTitle || LOOSE_ONLY_EXTENSIONS.has(ext)) {
    filenameMeta = folderSeries ? folderSeriesMetadata(nameForParsing) : parseFilenameMetadata(nameForParsing);
    if (!hadMetadataTitle && filenameMeta?.unparseableName) {
      attention?.add(relativePath, 'unparseable_name');
    }
  } else if (folderSeries) {
    filenameMeta = { ...folderSeriesMetadata(nameForParsing), title: '' };
  }
  // Для отдельных PDF с явным «Автор - Название» в имени файла имя надёжнее Info-словаря PDF
  // (там часто имя сканера/загрузчика или чужой/серийный заголовок). Иначе — PDF-метаданные,
  // имя файла добирает пустые поля.
  const preferFilenameForPdf = Boolean(
    ext === 'pdf' && loose && filenameMeta && !folderSeries && filenameMeta.authorFromFilename
    && filenameMeta.title && !isGarbagePdfText(filenameMeta.title)
    && !isGarbagePdfText(filenameMeta.authors || '')
  );
  const layers = preferFilenameForPdf
    ? [fbd, comic, opf, filenameMeta, pdf]
    : [...baseLayers, filenameMeta].filter(Boolean);
  const merged = mergeBookMetadata(...layers);

  // For books inside .zip/.7z archives whose parsed title is generic/unnamed or missing author context,
  // prepend the archive basename (without full archive extraction).
  if (zipEntry && zipPath) {
    const archiveBase = path.parse(zipPath).name.trim();
    const entryBase = path.parse(zipEntry).name.trim();
    const needsArchiveContext = !merged.authors && (
      !merged.title ||
      isGarbageOpfTitle(merged.title) ||
      (!hadMetadataTitle && (filenameMeta?.unparseableName || merged.title === entryBase))
    );
    if (archiveBase && needsArchiveContext) {
      const lowerArchive = archiveBase.toLowerCase();
      const lowerTitle = String(merged.title || '').toLowerCase();
      if (!lowerTitle.startsWith(lowerArchive)) {
        merged.title = merged.title ? `${archiveBase} - ${merged.title}` : archiveBase;
      }
    }
  }

  return merged;
}

async function parseFbzMetadata(filePath, zipEntry) {
  let buf;
  if (zipEntry) {
    buf = await readArchiveEntryForIndexer(filePath, zipEntry);
  } else {
    buf = await fs.promises.readFile(filePath);
  }
  const raw = await readFbzFb2Buffer(buf);
  return parseFb2FromBuffer(raw);
}

async function extractEmbeddedMetadata(filePath, relativePath, ext, zipEntry) {
  if (ext === 'djvu' && !zipEntry) return readDjvuMetadataForIndex(filePath, relativePath);
  if (ext === 'fb2') {
    try {
      const raw = zipEntry
        ? await readArchiveEntryForIndexer(filePath, zipEntry)
        : fs.readFileSync(filePath);
      const meta = parseFb2FromBuffer(raw);
      if (meta.title) return meta;
    } catch (err) {
      console.warn(`[folder-indexer] FB2 metadata extraction failed for ${relativePath}: ${err.message}`);
    }
  }

  if (ext === 'fbz') {
    try {
      const meta = await parseFbzMetadata(filePath, zipEntry);
      if (meta?.title) return meta;
    } catch (err) {
      console.warn(`[folder-indexer] FBZ metadata extraction failed for ${relativePath}: ${err.message}`);
    }
  }

  if (ext === 'epub') {
    try {
      if (zipEntry) {
        const buf = await readArchiveEntryForIndexer(filePath, zipEntry);
        const meta = await parseEpubMetadataFromBuffer(buf);
        if (meta?.title) return meta;
      } else {
        const meta = await parseEpubMetadata(filePath);
        if (meta?.title) return meta;
      }
    } catch (err) {
      console.warn(`[folder-indexer] EPUB metadata extraction failed for ${relativePath}: ${err.message}`);
    }
  }

  if (ext === 'mobi' || ext === 'azw3') {
    try {
      const raw = zipEntry
        ? await readArchiveEntryForIndexer(filePath, zipEntry)
        : fs.readFileSync(filePath);
      const meta = parseMobiMetadata(raw);
      if (meta.title) return meta;
    } catch (err) {
      console.warn(`[folder-indexer] MOBI metadata extraction failed for ${relativePath}: ${err.message}`);
    }
  }
  return null;
}

/**
 * Метаданные DjVu во время индексации: если limiter `djvused` переполнен (SERVER_BUSY),
 * это временная ошибка, а не битый файл. Не роняем извлечение метаданных (иначе книга
 * выпадает из прохода, а её mtime/size уже записаны в индекс файлов и больше не проверяются):
 * возвращаем null и даём индексатору взять название/автора из имени файла.
 */
export async function readDjvuMetadataForIndex(filePath, relativePath, readMeta = readDjvuMetadata) {
  try {
    return await readMeta(filePath);
  } catch (err) {
    if (!isServerBusyError(err)) throw err;
    console.warn(`[folder-indexer] DjVu metadata skipped (busy) for ${relativePath}: ${err.message}`);
    return null;
  }
}

const MAX_ZIP_ENTRY_SIZE = 100 * 1024 * 1024;

async function readArchiveEntryForIndexer(archivePath, entryPath) {
  const buf = await readArchiveEntryBuffer(archivePath, entryPath);
  if (buf.length > MAX_ZIP_ENTRY_SIZE) throw new Error(`Archive entry too large: ${(buf.length / 1024 / 1024).toFixed(1)} MB`);
  return buf;
}

async function parseEpubMetadataFromBuffer(buf) {
  /* A sandboxed runtime may not write to the OS temp dir; tempDirPath() falls back to data/tmp. */
  const tmpDir = await fs.promises.mkdtemp(path.join(tempDirPath(), 'job-'));
  const tmpPath = path.join(tmpDir, 'book.epub');
  try {
    await fs.promises.writeFile(tmpPath, buf);
    return await parseEpubMetadata(tmpPath);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function indexFolder(source, { incremental = true, onProgress = null, control = null } = {}) {
  const waitIfPaused = async () => {
    if (typeof control?.waitIfPaused === 'function') {
      await control.waitIfPaused();
    }
  };
  const throwIfCancelled = () => {
    if (typeof control?.throwIfCancelled === 'function') {
      control.throwIfCancelled();
    }
  };
  const rootPath = source.path;
  if (!fs.existsSync(rootPath)) {
    throw new Error(`Папка не найдена: ${rootPath}`);
  }
  const fastScan = Boolean(source.fastScan);
  const folderSeries = Boolean(source.folderSeries);
  console.log(`[folder-index] start source_id=${source.id} path=${rootPath} incremental=${incremental} fastScan=${fastScan}`);
  logSystemEvent('info', 'index', 'folder index started', {
    sourceId: source.id,
    name: source.name || '',
    incremental,
    fastScan,
    path: rootPath
  });

  const metaKey = `folder_index_${source.id}`;
  let previousFiles = {};
  if (incremental) {
    try { previousFiles = JSON.parse(getMeta(metaKey) || '{}'); } catch { previousFiles = {}; }
  }

  const sourceLabel = source.name || `id ${source.id}`;
  const maxMetadataExtractConcurrency = resolveMetadataExtractConcurrency(incremental);
  const adaptiveConcurrencyEnabled = isAdaptiveConcurrencyEnabled();
  let metadataExtractConcurrency = maxMetadataExtractConcurrency;
  let fastBatchStreak = 0;
  let slowBatchStreak = 0;
  const scanLogEvery = SCAN_YIELD_EVERY_DIRS * 25;
  const scanProgressEvery = SCAN_YIELD_EVERY_DIRS * 10;
  const attention = createAttentionCollector();
  const { files: looseFiles, containerArchives, hadReadErrors, readableDirs = [] } = await scanDirectory(rootPath, (tick) => {
    if (tick.done) {
      console.log(
        `[folder-index] scan done: ${tick.dirs} dirs, ${tick.looseFiles} loose books, ${tick.containerArchives} zip/7z containers`
      );
      logSystemEvent('info', 'index', 'folder scan completed', {
        sourceId: source.id,
        name: sourceLabel,
        dirs: tick.dirs,
        looseFiles: tick.looseFiles,
        containerArchives: tick.containerArchives
      });
      onProgress?.({
        processed: 0,
        total: 0,
        imported: 0,
        currentArchive: `${sourceLabel}: обход завершён (${tick.dirs} кат., ${tick.containerArchives} арх.)`
      });
      return;
    }
    if (tick.dirs % scanLogEvery === 0) {
      console.log(
        `[folder-index] scanning… ${tick.dirs} dirs, ${tick.looseFiles} loose, ${tick.containerArchives} containers`
      );
    }
    if (tick.dirs % scanProgressEvery === 0) {
      onProgress?.({
        processed: 0,
        total: 0,
        imported: 0,
        currentArchive: `${sourceLabel}: обход папок… ${tick.dirs} кат., ${tick.containerArchives} арх., ${tick.looseFiles} файлов`
      });
    }
  }, control, attention);

  const { entries: zipEntries, hadListErrors, readableArchives = [] } = await scanContainerArchives(rootPath, containerArchives, (tick) => {
    onProgress?.({
      processed: tick.listed,
      total: Math.max(1, tick.totalArchives),
      imported: 0,
      currentArchive: `${sourceLabel}: список архивов ${tick.listed}/${tick.totalArchives}, записей ${tick.virtualFiles}`
    });
  }, control, attention);
  const allFiles = [...zipEntries, ...looseFiles];
  // Пустой обход при уже проиндексированных книгах — почти всегда не смонтированный том, а не «все файлы удалены».
  // Прерываемся до любых изменений БД, иначе чистка удалит книги источника (вместе с пользовательскими данными).
  if (allFiles.length === 0 && db.prepare('SELECT 1 FROM books WHERE source_id = ? LIMIT 1').get(source.id)) {
    const message = `Папка источника пуста или недоступна: ${rootPath}. В индексе уже есть книги этого источника — индексация прервана, ничего не удалено. Проверьте монтирование диска; если файлы удалены намеренно, удалите источник.`;
    logSystemEvent('error', 'index', 'folder source is empty, index aborted to keep existing books', {
      sourceId: source.id,
      name: sourceLabel,
      path: rootPath,
      incremental,
      hadReadErrors,
      hadListErrors
    });
    throw new Error(message);
  }
  const canReconcileDeletedFiles = !hadReadErrors && !hadListErrors;
  console.log(`[folder-index] ${allFiles.length} paths to stat (loose + inside archives)`);
  const filesToProcess = [];
  const currentFiles = {};
  const canReadDjvu = !fastScan && looseFiles.some(file => file.ext === 'djvu') && await detectDjvuMetadataTool();
  /* fullPath → { mtimeMs, size } | null (сбой stat). Записи одного архива делят его stat.
     Асинхронный stat окнами: statSync на SMB/NFS держал event loop на каждом файле. */
  const statCache = new Map();
  let statFailed = false;
  const STAT_WINDOW = 2500;
  const STAT_CONCURRENCY = 8;

  for (let fi = 0; fi < allFiles.length; fi++) {
    throwIfCancelled();
    await waitIfPaused();
    const file = allFiles[fi];
    if (fi % STAT_WINDOW === 0) {
      if (fi > 0) {
        await yieldEventLoop();
        onProgress?.({
          processed: fi,
          total: allFiles.length,
          imported: 0,
          currentArchive: `${sourceLabel}: проверка mtime/size ${fi}/${allFiles.length}`
        });
      }
      const pending = new Set();
      for (let j = fi; j < Math.min(fi + STAT_WINDOW, allFiles.length); j++) {
        const p = allFiles[j].fullPath;
        if (!statCache.has(p)) pending.add(p);
        const opf = allFiles[j].sidecarOpf;
        if (opf && !statCache.has(opf)) pending.add(opf);
        const fbd = allFiles[j].sidecarFbd;
        if (fbd && !statCache.has(fbd)) pending.add(fbd);
      }
      await asyncMapLimit([...pending], STAT_CONCURRENCY, async (p) => {
        try {
          const st = await fs.promises.stat(p);
          statCache.set(p, { mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          statFailed = true;
          statCache.set(p, null);
        }
      });
    }
    const stat = statCache.get(file.fullPath);
    if (!stat) {
      /* Сбой stat (SMB/NFS) — не «файл удалён»: иначе чистка ниже удалит книгу каскадом
         вместе с пользовательскими данными. Оставляем прежний отпечаток, файл не переобрабатываем. */
      if (previousFiles[file.relativePath]) currentFiles[file.relativePath] = previousFiles[file.relativePath];
      continue;
    }
    const key = file.relativePath;
    const mtimeMs = String(stat.mtimeMs);
    const size = stat.size;
    file._statSize = size;
    currentFiles[key] = { mtimeMs, size };
    // Revisit old download slugs once, without invalidating the entire folder.
    if (DOWNLOAD_SUFFIX.test(path.parse(key).name)) currentFiles[key].nameVersion = 1;
    // Отпечаток OPF рядом — только когда он есть: книги без OPF сохраняют прежний вид отпечатка
    // (иначе после обновления все книги источника выглядели бы изменёнными). Правка одного OPF
    // перечитывает книгу; сбой stat OPF оставляет прежнее значение.
    const prev = previousFiles[key];
    // Refresh existing loose documents once. Fast scans and a missing optional
    // tool must not invalidate previously extracted metadata.
    if (!fastScan && !file.zipEntry && (file.ext === 'pdf' || (file.ext === 'djvu' && canReadDjvu))) {
      currentFiles[key].documentVersion = 1;
    }
    if (file.sidecarOpf) {
      const opfStat = statCache.get(file.sidecarOpf);
      const opf = opfStat ? `${opfStat.mtimeMs}:${opfStat.size}` : prev?.opf;
      if (opf) currentFiles[key].opf = opf;
    }
    if (file.sidecarFbd) {
      const fbdStat = statCache.get(file.sidecarFbd);
      const fbd = fbdStat ? `${fbdStat.mtimeMs}:${fbdStat.size}` : prev?.fbd;
      if (fbd) currentFiles[key].fbd = fbd;
    }

    if (incremental && prev && prev.nameVersion === currentFiles[key].nameVersion &&
        (!currentFiles[key].documentVersion || prev.documentVersion === currentFiles[key].documentVersion) &&
        prev.mtimeMs === mtimeMs && prev.size === size && (prev.opf || '') === (currentFiles[key].opf || '') &&
        (prev.fbd || '') === (currentFiles[key].fbd || '')) {
      if (prev.documentVersion) currentFiles[key].documentVersion = prev.documentVersion;
      continue;
    }
    filesToProcess.push(file);
  }

  const deletedKeys = incremental
    ? Object.keys(previousFiles).filter((k) => !(k in currentFiles))
    : [];
  const willReconcileDeletes = incremental && canReconcileDeletedFiles && deletedKeys.length > 0;
  const workUnits = filesToProcess.length + (willReconcileDeletes ? deletedKeys.length : 0);

  // Доля изменений считается от всей библиотеки, а не от числа файлов источника. Иначе небольшое пополнение
  // (например, 135 книг в источнике, который был пуст) = 100% и включает bulk-режим: полная пересборка FTS и
  // всех индексов по всей БД — минуты эксклюзивной работы ради нескольких десятков книг.
  // A full pass removes every old book with foreign keys off: snapshot their ids to drop the
  // derived cover thumbnails / tones that would otherwise survive the delete (FK cascade is off).
  const previousIds = [];
  if (!incremental) {
    saveIndexDates(source.id);
    for (const { id } of db.prepare('SELECT id FROM books WHERE source_id = ?').iterate(source.id)) {
      previousIds.push(id);
    }
  }
  const libraryRows = db.prepare('SELECT MAX(rowid) AS n FROM books').get()?.n || 0;
  // A full folder replacement still deletes and reinserts every source row.
  // Count both sides before deciding whether to rebuild indexes for ALL sources.
  const { ftsBulkMode, useFastSqlite } = resolveIndexImportMode({
    incremental,
    toProcess: workUnits,
    total: Math.max(allFiles.length, libraryRows),
    replacedRows: !incremental && libraryRows && getBooksFtsStatus().status === 'ok'
      ? previousIds.length : undefined
  });
  console.log(
    `[folder-index] import plan source_id=${source.id}: process=${filesToProcess.length}/${allFiles.length} ftsBulk=${ftsBulkMode}`
  );
  beginExclusiveOperation('indexing');
  let completedSuccessfully = false;
  let imported = 0;
  let fastSqliteEntered = false;
  let ftsBulkEntered = false;
  try {
  if (useFastSqlite) {
    beginFastSqliteImport();
    fastSqliteEntered = true;
  }
  if (ftsBulkMode) {
    setMeta(BOOKS_FTS_DIRTY_META_KEY, '1');
    invalidateBooksFtsHealthCache();
    dropBooksFtsTriggers();
    dropBulkImportIndexes();
    ftsBulkEntered = true;
  }
  if (!incremental) {
    // Полный проход тоже теряет старые id при переименовании/переносе: сначала запоминаем
    // source-scoped «переездные» отпечатки только для пропавших/переименованных путей; книги,
    // оставшиеся на месте (тот же id), не должны становиться кандидатами на «переезд».
    const currentBookIds = new Set(Object.keys(currentFiles).map((key) => makeBookId(source.id, key)));
    db.transaction(() => {
      for (const bookId of previousIds) {
        if (!currentBookIds.has(bookId)) stashMovedFolderBookRef(bookId, source.id);
      }
    }).immediate();
    stashUserDataRefsForSource(source.id);
    runWithForeignKeysOff(() => db.transaction(() => {
      db.prepare('DELETE FROM book_details_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_reviews WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_authors WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_series WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_genres WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    })());
    await yieldEventLoop();
    invalidateCoverThumbCachesMany(previousIds);
  } else {
    if (!canReconcileDeletedFiles && deletedKeys.length > 0) {
      console.warn(
        `[folder-indexer] Skipping deletion reconciliation (${deletedKeys.length} candidates): scan/list had transient errors`
      );
    } else if (deletedKeys.length > 0) {
      console.log(`[folder-indexer] Removing ${deletedKeys.length} deleted files from index`);
      const deletedBookIds = [];
      const deleteBook = db.prepare('DELETE FROM books WHERE id = ? AND source_id = ?');
      const deleteBookAuthors = db.prepare('DELETE FROM book_authors WHERE book_id = ?');
      const deleteBookSeries = db.prepare('DELETE FROM book_series WHERE book_id = ?');
      const deleteBookGenres = db.prepare('DELETE FROM book_genres WHERE book_id = ?');
      const deleteBookCache = db.prepare('DELETE FROM book_details_cache WHERE book_id = ?');
      const deleteBookReviews = db.prepare('DELETE FROM book_reviews WHERE book_id = ?');
      const DEL_CHUNK = 100;
      for (let j = 0; j < deletedKeys.length; j += DEL_CHUNK) {
        const slice = deletedKeys.slice(j, j + DEL_CHUNK);
        // Пропавший файл мог быть переименован/перенесён: книги с пользовательскими данными запоминаем
        // (stashMovedFolderBookRef) и удаляем без FK-каскада — данные переедут на новый id в конце прохода.
        runWithForeignKeysOff(() => db.transaction(() => {
          for (const key of slice) {
            const bookId = makeBookId(source.id, key);
            deletedBookIds.push(bookId);
            stashMovedFolderBookRef(bookId, source.id);
            deleteBookCache.run(bookId);
            deleteBookReviews.run(bookId);
            deleteBookAuthors.run(bookId);
            deleteBookSeries.run(bookId);
            deleteBookGenres.run(bookId);
            deleteBook.run(bookId, source.id);
          }
        })());
        await yieldEventLoop();
      }
      if (deletedBookIds.length) {
        invalidateCoverThumbCachesMany(deletedBookIds, { clearGlobalDiskDir: false });
        clearKosyncXmlCache();
      }
    }
    // Incremental with few changes: FTS triggers stay on (cheap per-row updates).
  }

  const writer = prepareBookCatalogWriter();
  const suppressedIds = getSuppressedBookIds();
  const deleteDetailsCache = db.prepare('DELETE FROM book_details_cache WHERE book_id = ?');
  const deleteFantlabLink = db.prepare('DELETE FROM fantlab_book_links WHERE book_id = ?');
  const deleteLitresLink = db.prepare('DELETE FROM litres_book_links WHERE book_id = ?');

  // Most incremental scans touch only a handful of files. Probe the primary key
  // inside the write transaction instead of retaining every id in the source.
  const existingBook = db.prepare('SELECT 1 FROM books WHERE id = ? AND source_id = ?');
  // Книги, появившиеся в этом проходе, — кандидаты на «переезд» пропавших файлов (только если такие есть).
  const newBookIds = incremental
    ? (hasMovedFolderBookRefs(source.id) ? [] : null)
    : [];

  /** Меньший batch = короче одна db.transaction(); в bulk — уступка после каждого batch. */
  const previousDate = db.prepare('SELECT created_at FROM index_previous_dates WHERE source_id = ? AND id = ?');
  const restoreDate = db.prepare('UPDATE books SET created_at = ? WHERE id = ? AND source_id = ?');
  const defaultBatchSize = workerMemoryMB <= 1024 ? 32 : (ftsBulkMode ? 350 : 120);
  const minBatchSize = Math.min(24, defaultBatchSize);
  let adaptiveBatchSize = defaultBatchSize;
  let batchSeq = 0;
  for (let i = 0; i < filesToProcess.length;) {
    const underPressure = hasActiveRequests() || indexUnderPressure();
    const batchSize = underPressure ? Math.min(minBatchSize, adaptiveBatchSize) : adaptiveBatchSize;
    throwIfCancelled();
    await waitIfPaused();
    const batchEnd = Math.min(i + batchSize, filesToProcess.length);
    console.log(`[folder-index] files ${i + 1}–${batchEnd} of ${filesToProcess.length} (source_id=${source.id})`);
    const batch = filesToProcess.slice(i, i + batchSize);
    const batchRows = [];

    const metaStartedAt = Date.now();
    const extracted = await asyncMapLimit(batch, metadataExtractConcurrency, async (file) => {
      throwIfCancelled();
      await waitIfPaused();
      let meta;
      try {
        meta = await extractMetadata(file.fullPath, file.relativePath, file.ext, {
          zipEntry: file.zipEntry,
          zipPath: file.zipPath,
          fastScan,
          sidecarOpf: file.sidecarOpf,
          sidecarOpfEntry: file.sidecarOpfEntry,
          sidecarFbd: file.sidecarFbd,
          folderSeries,
          attention
        });
      } catch {
        attention.add(file.relativePath, 'read_error');
        return null;
      }
      let archiveName = '';
      let fileName;
      if (file.zipEntry) {
        archiveName = file.zipPath.replace(/\\/g, '/');
        fileName = file.zipEntry.replace(/\.[^.]+$/, '');
      } else {
        const relativePosix = file.relativePath.replace(/\\/g, '/');
        const physicalExt = path.extname(relativePosix).slice(1).toLowerCase();
        // When the extension is wrong/missing, keep the real on-disk name in file_name:
        // the canonical ext lives in `ext`, and fb2.js resolves the plain file_name fallback.
        fileName = physicalExt !== file.ext
          ? relativePosix
          : relativePosix.replace(/\.[^.]+$/, '');
      }

      const displayName = file.zipEntry
        ? path.parse(file.zipEntry).name
        : path.parse(file.relativePath).name;

      const title = normalizeText(meta.title) || displayName;
      const authors = normalizeText(meta.authors) || '';
      const series = normalizeText(meta.series) || '';
      const seriesNo = normalizeText(meta.seriesNo) || '';

      const rawRow = {
        id: makeBookId(source.id, file.relativePath),
        title,
        authors,
        genres: normalizeText(meta.genres) || '',
        series,
        seriesNo,
        fileName,
        archiveName,
        size: Number(file._statSize) || 0,
        libId: '',
        deleted: 0,
        ext: file.ext,
        date: normalizeText(meta.date) || '',
        lang: normalizeText(meta.lang) || '',
        keywords: normalizeText(meta.keywords) || '',
        libRate: 0
      };
      return { rawRow };
    });
    const metaMs = Date.now() - metaStartedAt;

    for (const item of extracted) {
      if (!item?.rawRow) continue;
      batchRows.push(item.rawRow);
    }

    const txStartedAt = Date.now();
    const rereadIds = [];
    const tx = db.transaction((rows) => {
      const batchSeenIds = new Set();
      for (const rawRow of rows) {
        const row = enrichBookRow(rawRow);
        if (!row || suppressedIds.has(row.id)) continue;
        row.sourceId = source.id;
        const prior = incremental ? null : previousDate.get(source.id, row.id);
        const isNewBook = incremental
          ? !existingBook.get(row.id, source.id)
          : !prior;
        // Перечитанная книга (сменился файл или OPF рядом): аннотация / обложка в кэше устарели.
        if (incremental && !isNewBook) {
          deleteDetailsCache.run(row.id);
          deleteFantlabLink.run(row.id);
          deleteLitresLink.run(row.id);
          rereadIds.push(row.id);
        }
        writer.upsertBook(row);
        const originalDate = prior?.created_at;
        if (originalDate != null) restoreDate.run(originalDate, row.id, source.id);
        if (isNewBook) {
          if (incremental) bumpIndexNewBooks();
          if (newBookIds) newBookIds.push(row.id);
        }

        if (incremental && !batchSeenIds.has(row.id)) {
          batchSeenIds.add(row.id);
          writer.unlinkAuthors(row.id);
          writer.unlinkSeries(row.id);
          writer.unlinkGenres(row.id);
        }

        writer.linkFacets(row);

        imported++;
      }
    });
    tx.immediate(batchRows);
    for (const id of rereadIds) invalidateCoverThumbCaches(id);
    if (rereadIds.length) clearKosyncXmlCache();
    throwIfCancelled();
    const txMs = Date.now() - txStartedAt;
    const batchMs = metaMs + txMs;

    if (PERF_LOG_ENABLED && (batchSeq === 0 || (batchSeq + 1) % PERF_INDEX_BATCH_EVERY === 0)) {
      perfLog('index-batch', 'folder batch', {
        sourceId: source.id,
        batch: batchSeq + 1,
        filesTotal: filesToProcess.length,
        rows: batchRows.length,
        metaMs,
        txMs,
        batchMs,
        concurrency: metadataExtractConcurrency,
        mode: incremental ? 'incremental' : 'full'
      });
    }
    if (PERF_LOG_ENABLED && (batchSeq === 0 || (batchSeq + 1) % PERF_INDEX_MEM_EVERY === 0)) {
      perfLog('memory', 'folder index snapshot', {
        sourceId: source.id,
        batch: batchSeq + 1,
        ...readMemoryUsageMb()
      });
    }

    if (adaptiveConcurrencyEnabled) {
      const loopLagMs = await measureEventLoopLagMs();
      const isSlowBatch = metaMs > 6500 || txMs > 4200 || loopLagMs > 120;
      const isFastBatch = metaMs < 2200 && txMs < 1600 && loopLagMs < 35;

      if (isSlowBatch) {
        slowBatchStreak += 1;
        fastBatchStreak = 0;
      } else if (isFastBatch) {
        fastBatchStreak += 1;
        slowBatchStreak = 0;
      } else {
        fastBatchStreak = 0;
        slowBatchStreak = 0;
      }

      if (slowBatchStreak >= 2 && metadataExtractConcurrency > 1) {
        metadataExtractConcurrency -= 1;
        slowBatchStreak = 0;
        fastBatchStreak = 0;
        console.log(`[folder-index] adaptive concurrency down -> ${metadataExtractConcurrency} (meta=${metaMs}ms tx=${txMs}ms lag=${loopLagMs}ms)`);
      } else if (fastBatchStreak >= 3 && metadataExtractConcurrency < maxMetadataExtractConcurrency) {
        metadataExtractConcurrency += 1;
        slowBatchStreak = 0;
        fastBatchStreak = 0;
        console.log(`[folder-index] adaptive concurrency up -> ${metadataExtractConcurrency} (meta=${metaMs}ms tx=${txMs}ms lag=${loopLagMs}ms)`);
      }
    }
    i = batchEnd;
    batchSeq += 1;
    const postPressure = hasActiveRequests() || indexUnderPressure();
    adaptiveBatchSize = computeAdaptiveBatchSize(adaptiveBatchSize, txMs, {
      min: minBatchSize,
      max: defaultBatchSize,
      targetTxMs: 30,
      underPressure: postPressure
    });
    if (postPressure) await delay(5);
    else await yieldEventLoop();

    if (onProgress) {
      onProgress({ processed: batchEnd, total: filesToProcess.length, imported });
    }
  }
  if (incremental && !canReconcileDeletedFiles) {
    for (const k of deletedKeys) {
      if (previousFiles[k] && !(k in currentFiles)) currentFiles[k] = previousFiles[k];
    }
  }
  setMeta(metaKey, JSON.stringify(currentFiles));
  const attentionKey = `folder_attention_${source.id}`;
  let attentionReport = attention.snapshot();
  if (incremental) {
    let prevItems = [];
    let prevHiddenItems = [];
    let prevTotal = 0;
    try {
      const parsed = JSON.parse(getMeta(attentionKey) || 'null');
      if (Array.isArray(parsed?.items)) prevItems = parsed.items;
      if (Array.isArray(parsed?.hiddenItems)) prevHiddenItems = parsed.hiddenItems;
      prevTotal = Math.max(prevItems.length, Number(parsed?.total) || 0);
    } catch { /* ignore malformed meta */ }
    const prevAll = [...prevItems, ...prevHiddenItems];
    if (prevAll.length > 0 || prevTotal > 0) {
      const oldPrevSigs = new Set(prevAll.map((item) => `${normalizeAttentionPath(item.path)}\0${item.reason || ''}`));
      const stalePaths = new Set();
      for (const f of filesToProcess) stalePaths.add(normalizeAttentionPath(f.relativePath));
      for (const k of deletedKeys) stalePaths.add(normalizeAttentionPath(k));
      // A directory/archive that is readable on this pass recovers its own read_error.
      // Book paths inside it are not the same as its diagnostic path, so clear it explicitly.
      const recoveredReadPaths = new Set(
        [...readableDirs, ...readableArchives].map(normalizeAttentionPath)
      );
      const kept = prevAll.filter((item) => {
        if (!item?.path) return false;
        const itemPath = normalizeAttentionPath(item.path);
        if (stalePaths.has(itemPath)) return false;
        if (item.reason === 'read_error' && recoveredReadPaths.has(itemPath)) return false;
        return true;
      });
      const seen = new Set(kept.map((item) => `${normalizeAttentionPath(item.path)}\0${item.reason || ''}`));
      const incomingUnique = [];
      let refreshedOldCount = 0;
      for (const item of [...attentionReport.items, ...(attentionReport.hiddenItems || [])]) {
        if (!item?.path) continue;
        const sig = `${normalizeAttentionPath(item.path)}\0${item.reason || ''}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        if (oldPrevSigs.has(sig)) refreshedOldCount += 1;
        incomingUnique.push(item);
      }
      const mergedItems = [...kept, ...incomingUnique];
      /* Old reports only stored the displayed 100 items, so their hidden count stays opaque.
         New reports persist hiddenItems too, letting recovered hidden paths be removed. */
      const prevHidden = Math.max(0, prevTotal - prevAll.length);
      const incomingHidden = Math.max(0, attentionReport.total - attentionReport.items.length - (attentionReport.hiddenItems?.length || 0));
      /* If old stored errors were re-observed (a fuller rescan), the opaque remainder is the same
         population (max, do not double count). Otherwise new opaque errors add to the old ones. */
      const opaqueHidden = refreshedOldCount > 0
        ? Math.max(prevHidden, incomingHidden)
        : prevHidden + incomingHidden;
      const total = mergedItems.length + opaqueHidden;
      const storedItems = mergedItems.slice(0, MAX_ATTENTION_STORED);
      const items = storedItems.slice(0, MAX_ATTENTION_ITEMS);
      const hiddenItems = storedItems.slice(MAX_ATTENTION_ITEMS);
      attentionReport = {
        updatedAt: attentionReport.updatedAt,
        total,
        truncated: total > items.length,
        items,
        ...(hiddenItems.length ? { hiddenItems } : {})
      };
    }
  }
  if (attentionReport.total > 0) {
    setMeta(attentionKey, JSON.stringify(attentionReport));
  } else {
    db.prepare('DELETE FROM meta WHERE key = ?').run(attentionKey);
  }
  updateSourceBookCount(source.id);
  updateSourceIndexedAt(source.id);
  reattachDetachedUserData(source.id);
  reattachMovedFolderUserData(source.id, newBookIds || []);
  if (!incremental) finalizeMovedFolderRefsForSource(source.id);
  resolvePendingFavorites();

  const resolvedSidecarRoot = path.resolve(source.path);
  try {
    const { refreshFlibustaSidecarForSource } = await import('./flibusta-sidecar.js');
    await refreshFlibustaSidecarForSource(source.id, resolvedSidecarRoot, {
      rebuildAuxiliary: !incremental,
      onProgress: onProgress
        ? (msg) => {
            onProgress({
              processed: filesToProcess.length,
              total: filesToProcess.length,
              imported,
              currentArchive: msg
            });
          }
        : null
    });
  } catch (err) {
    console.error('[folder-index] Sidecar refresh failed:', err.message);
  }

  console.log(`[folder-index] done source_id=${source.id} imported=${imported} scanned_files=${allFiles.length}`);
  logSystemEvent('info', 'index', 'folder index import pass completed', {
    sourceId: source.id,
    name: sourceLabel,
    imported,
    scannedFiles: allFiles.length,
    processed: filesToProcess.length,
    skipped: allFiles.length - filesToProcess.length,
    deduplicated: 0
  });
  const result = {
    imported,
    unchanged: incremental && canReconcileDeletedFiles && !statFailed && workUnits === 0 && allFiles.length > 0,
    total: allFiles.length,
    processed: filesToProcess.length,
    skipped: allFiles.length - filesToProcess.length,
    deduplicated: 0,
    diagnostics: {
      directoryReadErrors: hadReadErrors,
      archiveReadErrors: hadListErrors
    }
  };
  completedSuccessfully = true;
  if (!result.unchanged) repairBookJunctionLinks();
  if (!incremental && !hadReadErrors && !hadListErrors) clearIndexDates(source.id);
  
  // Фоновое предизвлечение обложек/аннотаций для новых книг (не блокирует завершение индексации;
  // при быстром сканировании архивы не распаковываем)
  if (!fastScan) setImmediate(() => warmupBookDetailsCache(source.id));
  
  return result;
  } finally {
    if (ftsBulkEntered && completedSuccessfully) {
      logSystemEvent('info', 'index', 'folder FTS full rebuild started', { sourceId: source.id, name: sourceLabel });
      const ftsT0 = Date.now();
      try {
        await rebuildBooksFtsFromContent();
        ensureBooksFtsTriggers();
        setMeta(BOOKS_FTS_DIRTY_META_KEY, '0');
        invalidateBooksFtsHealthCache();
        logSystemEvent('info', 'index', 'folder FTS full rebuild completed', {
          sourceId: source.id,
          name: sourceLabel,
          seconds: Number(((Date.now() - ftsT0) / 1000).toFixed(1))
        });
      } catch (err) {
        console.error('[folder-index] FTS rebuild failed:', err.message);
        setMeta(BOOKS_FTS_DIRTY_META_KEY, '1');
        invalidateBooksFtsHealthCache();
        logSystemEvent('error', 'index', 'folder FTS full rebuild failed', {
          sourceId: source.id,
          name: sourceLabel,
          error: err.message
        });
      }
    } else if (ftsBulkEntered) {
      console.log('[folder-index] FTS: rebuilding after interrupted indexing…');
      logSystemEvent('info', 'index', 'folder FTS rebuild after interruption', { sourceId: source.id, name: sourceLabel });
      try {
        await rebuildBooksFtsFromContent();
        ensureBooksFtsTriggers();
        setMeta(BOOKS_FTS_DIRTY_META_KEY, '0');
        invalidateBooksFtsHealthCache();
      } catch (ftsErr) {
        console.error('[folder-index] FTS rebuild after interruption failed:', ftsErr.message);
        setMeta(BOOKS_FTS_DIRTY_META_KEY, '1');
        invalidateBooksFtsHealthCache();
      }
    }
    if (ftsBulkEntered) {
      await ensureBulkImportIndexesAsync({
        onProgress: ({ done, total }) => {
          onProgress?.({
            processed: workUnits,
            total: workUnits,
            imported,
            currentArchive: `БД: индексы ${done}/${total}…`
          });
        }
      });
    }
    if (fastSqliteEntered) {
      endFastSqliteImport();
    }
    endExclusiveOperation('indexing');
  }
}
