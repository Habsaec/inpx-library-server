import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { workerSlots } from './services/cache-registry.js';
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { db, getSetting } from './db.js';
import { logSystemEvent } from './services/system-events.js';
import {
  readBookBuffer,
  readBookBufferForDelivery,
  openBookStream,
  bookNeedsFb2SidecarDelivery,
  patchFb2TitleInfo,
  getStoredBookAnnotationInfo
} from './fb2.js';
import { ZipArchive } from 'archiver';
import {
  DOWNLOAD_FORMATS,
  FB2_ZIP_FORMAT,
  FORMAT_LABELS,
  getAvailableDownloadFormats,
  getBookExtraFile,
  normalizeDownloadFilenameTemplate,
  renderDownloadTemplate,
  sanitizeTemplateSegment
} from './download-formats.js';
import { buildDownloadBaseName } from './download-filename.js';
import { getFb2WebpMode, convertFb2WebpBinariesToPng } from './fb2-webp-images.js';
import { downloadLimiter } from './services/heavy-task-limiter.js';
import { getFb2cngOptionsHash, resolveFb2cngConfigForRun, getFb2cngVersion, ensureFb2cngBuiltinCss } from './fb2cng-options.js';
import { getFb2cngBinaryPath } from './fb2cng-binary.js';
import { converterTempEnv } from './utils/temp-dir.js';
const MIME_TYPES = {
  fb2: 'application/octet-stream',
  fb2zip: 'application/zip',
  epub: 'application/epub+zip',
  epub2: 'application/epub+zip',
  epub3: 'application/epub+zip',
  kepub: 'application/epub+zip',
  kepub3: 'application/epub+zip',
  md: 'text/markdown; charset=utf-8',
  kfx: 'application/octet-stream',
  azw8: 'application/octet-stream',
  azw3: 'application/x-mobipocket-ebook',
  mobi: 'application/x-mobipocket-ebook',
  // Stored extra files of Calibre books (book_files), served as is.
  pdf: 'application/pdf',
  djvu: 'image/vnd.djvu',
  cbz: 'application/vnd.comicbook+zip',
  cbr: 'application/vnd.comicbook-rar',
  txt: 'text/plain; charset=utf-8',
  rtf: 'application/rtf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  azw: 'application/vnd.amazon.ebook',
  lit: 'application/x-ms-reader',
  htmlz: 'application/zip',
  zip: 'application/zip'
};
const FILE_EXTENSIONS = {
  fb2: 'fb2',
  fb2zip: 'fb2.zip',
  epub: 'epub',
  epub2: 'epub',
  epub3: 'epub',
  kepub: 'kepub.epub',
  kepub3: 'kepub.epub',
  kfx: 'kfx',
  azw8: 'azw8',
  azw3: 'azw3',
  mobi: 'mobi'
};
/** Kindle outputs marked as a book (EBOK), not a personal document. */
const KINDLE_EBOOK_FORMATS = new Set(['kfx', 'azw8', 'azw3']);
const conversionLocks = new Map();
const converterWaiters = [];
let activeConverters = 0;

const CONVERSION_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CONVERSION_CACHE_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

async function cleanupConversionCache() {
  try {
    const dir = config.conversionCacheDir;
    if (!dir) return;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const now = Date.now();
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      try {
        const filePath = path.join(dir, entry.name);
        const stat = await fs.promises.stat(filePath);
        if (now - stat.mtimeMs > CONVERSION_CACHE_MAX_AGE_MS) {
          await fs.promises.unlink(filePath);
          removed++;
        }
      } catch { /* ignore per-file errors */ }
    }
    if (removed > 0) console.log(`[conversion] cache cleanup: removed ${removed} stale file(s)`);
  } catch (err) {
    console.warn('[conversion] cache cleanup error:', err.message);
  }
}

const STALE_TEMP_SESSION_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
/* Every production writer in data/tmp fits one of these prefixes; stray restore archives are
   files. `.restore-*` in DATA_DIR is intentionally not matched (may be kept for rollback). */
const STALE_TEMP_DIR_PREFIX_RE = /^(?:job-|email-batch-|inpx-zip-|inpx-cover-|fbc-update-|cssdump-|cfgcheck-|cfgcur-)/;
const STALE_TEMP_RESTORE_FILE_RE = /^portable-restore-.*\.gz$/;

function isStaleTempCleanupEntry(entry) {
  return (entry.isDirectory() && STALE_TEMP_DIR_PREFIX_RE.test(entry.name))
    || (entry.isFile() && STALE_TEMP_RESTORE_FILE_RE.test(entry.name));
}

/** Exported for tests: remove old owned data/tmp entries, leave unknown/foreign entries alone. */
export function cleanupStaleTempEntriesSync(tempBase, { now = Date.now(), maxAgeMs = STALE_TEMP_SESSION_MAX_AGE_MS } = {}) {
  if (!tempBase || !fs.existsSync(tempBase)) return 0;
  let cleaned = 0;
  for (const entry of fs.readdirSync(tempBase, { withFileTypes: true })) {
    if (!isStaleTempCleanupEntry(entry)) continue;
    try {
      const entryPath = path.join(tempBase, entry.name);
      const stat = fs.statSync(entryPath);
      if (now - stat.mtimeMs > maxAgeMs) {
        if (entry.isDirectory()) fs.rmSync(entryPath, { recursive: true, force: true });
        else fs.unlinkSync(entryPath);
        cleaned += 1;
      }
    } catch { /* ignore individual cleanup failures */ }
  }
  return cleaned;
}

async function cleanupStaleTempSessions() {
  try {
    const dir = config.conversionTempDir;
    if (!dir) return;
    try {
      await fs.promises.access(dir, fs.constants.F_OK);
    } catch {
      return;
    }
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const now = Date.now();
    let removed = 0;
    for (const entry of entries) {
      if (!isStaleTempCleanupEntry(entry)) continue;
      try {
        const dirPath = path.join(dir, entry.name);
        const stat = await fs.promises.stat(dirPath);
        if (now - stat.mtimeMs > STALE_TEMP_SESSION_MAX_AGE_MS) {
          if (entry.isDirectory()) await fs.promises.rm(dirPath, { recursive: true, force: true });
          else await fs.promises.unlink(dirPath);
          removed++;
        }
      } catch { /* ignore per-dir errors */ }
    }
    if (removed > 0) console.log(`[conversion] temp session cleanup: removed ${removed} stale temp entr${removed === 1 ? 'y' : 'ies'}`);
  } catch (err) {
    console.warn('[conversion] temp session cleanup error:', err.message);
  }
}

// Synchronous startup cleanup of stale temp directories (before async periodic cleanup)
function cleanupStaleTempDirsSync() {
  try {
    const tempBase = config.conversionTempDir;
    const cleaned = cleanupStaleTempEntriesSync(tempBase);
    if (cleaned > 0) {
      console.log(`[conversion] startup cleanup: removed ${cleaned} stale temp entr${cleaned === 1 ? 'y' : 'ies'}`);
    }
  } catch (err) {
    console.warn('[conversion] startup cleanup failed:', err.message);
  }
}

// Run synchronous cleanup immediately on module load
cleanupStaleTempDirsSync();

// Run async cleanup at startup and every 6 hours
try {
  fs.mkdirSync(config.conversionCacheDir, { recursive: true });
} catch { /* directory may already exist or config not set */ }
cleanupConversionCache();
cleanupStaleTempSessions();
setInterval(cleanupConversionCache, CONVERSION_CACHE_CLEANUP_INTERVAL_MS).unref();
setInterval(cleanupStaleTempSessions, CONVERSION_CACHE_CLEANUP_INTERVAL_MS).unref();
const DEFAULT_MAX_CONVERTERS = (() => {
  const cpuCount = workerSlots;
  return Math.max(1, Math.min(6, Math.floor(cpuCount / 2)));
})();
const MAX_CONVERTERS = Math.max(1, Math.min(8, Number(process.env.FB2CNG_MAX_PARALLEL) || DEFAULT_MAX_CONVERTERS));

async function acquireConverterSlot() {
  return new Promise((resolve) => {
    converterWaiters.push(resolve);
    tryGrantConverterSlot();
  });
}

function tryGrantConverterSlot() {
  while (activeConverters < MAX_CONVERTERS && converterWaiters.length > 0) {
    activeConverters += 1;
    const next = converterWaiters.shift();
    next();
  }
}

function releaseConverterSlot() {
  activeConverters = Math.max(0, activeConverters - 1);
  tryGrantConverterSlot();
}

/**
 * Конвертация FB2 через fb2cng: при отсутствии бинарника или конфига — ошибка с `code === 'FB2CNG_NOT_CONFIGURED'`.
 * Маршруты скачивания/email отвечают 503 с понятным текстом.
 */

function getFormatExtension(format) {
  return FILE_EXTENSIONS[format] || format;
}

function getFormatMimeType(format) {
  return MIME_TYPES[format] || 'application/octet-stream';
}

function getBookFormatFileName(book, format, style = null) {
  const baseName = style ? buildDownloadBaseName(book, style) : buildDownloadBaseName(book);
  return `${baseName}.${getFormatExtension(format)}`;
}

function getDownloadFileNames(book, format, style = null) {
  let template = '';
  if (!style) {
    try { template = normalizeDownloadFilenameTemplate(getSetting('download_filename_template')); } catch { template = ''; }
  }
  if (!template) {
    return { fileName: getBookFormatFileName(book, format, style) };
  }
  const extension = getFormatExtension(format);
  let rendered = renderDownloadTemplate(template, book, { ext: extension });
  if (!rendered) rendered = 'book';
  if (!rendered.toLowerCase().endsWith(`.${extension}`.toLowerCase())) rendered += `.${extension}`;
  const segments = rendered.split('/');
  const last = sanitizeTemplateSegment(segments.pop(), { fallback: `book.${extension}` }) || `book.${extension}`;
  segments.push(last);
  rendered = segments.join('/');
  return { fileName: last, relativePath: rendered };
}

function zipSingleFile(content, entryName) {
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 6 }, forceLocalTime: true });
    const chunks = [];
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    archive.append(content, { name: entryName });
    archive.finalize().catch(reject);
  });
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/** Форматы, которые делает fb2cng (на них действуют настройки конвертации). */
function isFb2cngFormat(format) {
  return format !== 'fb2' && format !== FB2_ZIP_FORMAT;
}

/** Admin → Конвертация → Скачивание: patch delivered FB2 <title-info> from SQLite metadata. */
export function isOverwriteFb2InfoEnabled() {
  try {
    return getSetting('overwrite_fb2_info') === '1';
  } catch {
    return false;
  }
}

function fb2MetaForBook(book) {
  const meta = { ...book };
  if (!meta.annotation && book?.id) {
    try {
      const stored = getStoredBookAnnotationInfo(book.id);
      if (stored.annotation) {
        meta.annotation = stored.annotation;
        meta.annotationIsHtml = stored.annotationIsHtml;
      }
    } catch { /* optional cache */ }
  }
  return meta;
}

function fb2OverwriteCacheTag(book) {
  if (!isOverwriteFb2InfoEnabled()) return [];
  const meta = fb2MetaForBook(book);
  const hash = crypto.createHash('sha1')
    .update([
      meta.title,
      meta.authors,
      meta.series,
      meta.seriesNo,
      meta.genres,
      meta.lang,
      meta.annotation,
      meta.annotationIsHtml ? '1' : '0'
    ].map((v) => String(v ?? '')).join('\u0000'))
    .digest('hex');
  return ['overwrite-fb2-info-v3', hash];
}

function applyFb2InfoOverwrite(book, buffer) {
  if (!isOverwriteFb2InfoEnabled()) return buffer;
  return patchFb2TitleInfo(buffer, fb2MetaForBook(book));
}

// A manual edit takes precedence over optional automatic FB2 metadata replacement.
// Keep cover blobs out of stream eligibility and conversion cache checks.
let deliveryEdits;
function savedEdits(book) {
  if (!book?.id || !['fb2', 'epub'].includes(book.ext || 'fb2')) return null;
  deliveryEdits ??= db.prepare(`SELECT
    (SELECT fields FROM book_metadata_overrides WHERE book_id = @id) AS fields,
    (SELECT titles FROM book_works WHERE book_id = @id) AS titles,
    (SELECT revision FROM book_cover_overrides WHERE book_id = @id) AS revision`);
  const row = deliveryEdits.get({ id: String(book.id) });
  return row.fields || row.titles || row.revision ? row : null;
}

async function deliveryContent(book, skipSidecar = false, saved = savedEdits(book)) {
  const ext = book.ext || 'fb2';
  let data = await (skipSidecar ? readBookBuffer(book) : readBookBufferForDelivery(book));
  if (ext === 'fb2') data = applyFb2InfoOverwrite(book, await applyFb2WebpMode(data));
  return withCatalogEdits(book, data, saved);
}

export async function withCatalogEdits(book, data, saved = savedEdits(book)) {
  const ext = book.ext || 'fb2';
  if (!saved || !['fb2', 'epub'].includes(ext)) return data;
  const meta = saved.fields ? JSON.parse(saved.fields) : book;
  const series = meta.manualSeries || meta.seriesList || [];
  const cover = saved.revision && db.prepare('SELECT data FROM book_cover_overrides WHERE revision = ?').pluck().get(saved.revision);
  if (saved.revision && !cover) throw Error('Cover changed during download');
  const { applySavedBookEdits } = await import('./services/book-file-edit.js');
  return applySavedBookEdits(data, ext, {
    title: meta.title, authors: meta.authors || '', genres: meta.genres || '',
    lang: meta.lang, date: meta.date, keywords: meta.keywords, libRate: meta.libRate,
    series: series.map(item => item.name), seriesNo: series.map(item => item.number ?? item.seriesNo),
    workTitles: JSON.parse(saved.titles || '[]'), cover
  });
}

function getBookCacheKey(book, format, saved) {
  return crypto.createHash('sha1')
    .update(
      [
        book.id,
        book.archiveName,
        book.fileName,
        format,
        String(book.size ?? ''),
        String(book.date ?? ''),
        String(book.importedAt ?? ''),
        'sidecar-images-v1',
        ...(getFb2WebpMode() === 'png' ? ['webp-png'] : []),
        ...fb2OverwriteCacheTag(book),
        ...(saved ? ['editor-v1', JSON.stringify(saved)] : []),
        ...(isFb2cngFormat(format) && getFb2cngOptionsHash() ? [`opts-${getFb2cngOptionsHash()}`] : []),
        ...(isFb2cngFormat(format) ? [`fbc-${getFb2cngVersion() || '0'}`] : [])
      ].join(':')
    )
    .digest('hex');
}

/** Админка → Контент: WebP-иллюстрации в FB2 отдавать как есть или перекодировать в PNG. */
async function applyFb2WebpMode(buffer) {
  return getFb2WebpMode() === 'png' ? convertFb2WebpBinariesToPng(buffer) : buffer;
}

function getFormatCachePath(book, format, saved) {
  return path.join(config.conversionCacheDir, `${getBookCacheKey(book, format, saved)}.${getFormatExtension(format)}`);
}

/**
 * Resource limits for fb2cng child processes.
 * CONVERTER_TIMEOUT_MS — hard kill after 2 minutes to prevent hanging conversions.
 * CONVERTER_OUTPUT_MAX — cap stdout/stderr capture at 10 MB per stream; prevents
 *   unbounded memory growth when a converter emits verbose diagnostics or binary
 *   garbage.  With up to MAX_CONVERTERS (6) parallel slots this bounds total
 *   buffered output to ~120 MB worst-case.
 */
const CONVERTER_TIMEOUT_MS = 120_000;
const CONVERTER_OUTPUT_MAX = 10 * 1024 * 1024; // 10 MB per stream — intentional resource limit

async function runConverter(args, bookInfo = {}, configOverride = '') {
  const fbcBin = getFb2cngBinaryPath();
  await fs.promises.access(fbcBin, fs.constants.R_OK);
  let configPath = '';
  let wantedConfig = '';
  // vignette size etc. are added on top of fbc's own stylesheet, which is read from a sample conversion once
  if (!configOverride && getFb2cngOptionsHash()) await ensureFb2cngBuiltinCss().catch(() => '');
  try {
    wantedConfig = configOverride || resolveFb2cngConfigForRun();
  } catch (err) {
    console.warn('[conversion] fb2cng options config failed, using base config:', err.message);
    wantedConfig = config.fb2cngConfigPath || '';
  }
  if (wantedConfig) {
    try {
      await fs.promises.access(wantedConfig, fs.constants.R_OK);
      configPath = wantedConfig;
    } catch {
      console.warn(`[conversion] fb2cng config missing at runtime: ${wantedConfig} — running without -c`);
    }
  }
  const fullArgs = configPath ? ['-c', configPath, ...args] : args;
  // fbc resolves stylesheet url("fonts/…") against its working directory (not the stylesheet's, as documented):
  // a generated config sits next to its stylesheet and fonts/, so it runs from there
  const cwd = configPath && configPath !== config.fb2cngConfigPath ? path.dirname(configPath) : config.conversionTempDir;
  /* fbc makes its own temp dirs (fbc-*, …). When the inherited OS temp is not writable (sandboxed
     runtime on Windows) redirect TMPDIR/TMP/TEMP to the fallback; on Linux/Docker this is null. */
  const tempEnv = converterTempEnv();
  const fallbackJobDir = tempEnv ? await fs.promises.mkdtemp(path.join(tempEnv.TMP, 'job-')) : '';
  await new Promise((resolve, reject) => {
    const child = spawn(fbcBin, fullArgs, {
      cwd,
      ...(tempEnv ? { env: { ...tempEnv, TMPDIR: fallbackJobDir, TMP: fallbackJobDir, TEMP: fallbackJobDir } } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      // Log timeout as a system event with book details for debugging
      const detail = {
        bookId: bookInfo.id || 'unknown',
        title: String(bookInfo.title || '').slice(0, 120),
        authors: String(bookInfo.authors || '').slice(0, 120),
        timeoutMs: CONVERTER_TIMEOUT_MS,
        args: fullArgs.join(' ').slice(0, 200)
      };
      logSystemEvent('error', 'conversion', 'fb2cng process timed out — killed', detail);
      console.error(`[conversion] fb2cng timed out after ${CONVERTER_TIMEOUT_MS} ms for book ${detail.bookId}: ${detail.title}`);
      reject(new Error(`fb2cng timed out after ${CONVERTER_TIMEOUT_MS} ms for book "${detail.title}" (${detail.bookId})`));
    }, CONVERTER_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      // Intentional cap: discard output beyond CONVERTER_OUTPUT_MAX to prevent OOM
      if (stdout.length < CONVERTER_OUTPUT_MAX) stdout += String(chunk || '');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < CONVERTER_OUTPUT_MAX) stderr += String(chunk || '');
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return;
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`fb2cng failed with code ${code}: ${(stderr || stdout).trim().slice(0, 500) || 'unknown error'}`));
    });
  }).finally(async () => {
    if (fallbackJobDir) await fs.promises.rm(fallbackJobDir, { recursive: true, force: true }).catch(() => {});
  });
}

async function convertFb2Book(book, format) {
  ensureDir(config.conversionTempDir);
  ensureDir(config.conversionCacheDir);
  const saved = savedEdits(book);
  const cachePath = getFormatCachePath(book, format, saved);
  const lockKey = cachePath;
  const existingLock = conversionLocks.get(lockKey);
  if (existingLock) {
    const result = await existingLock;
    return result;
  }

  try {
    await fs.promises.access(cachePath, fs.constants.R_OK);
    return cachePath;
  } catch {
  }

  const work = (async () => {
    let slotAcquired = false;
    try {
      await acquireConverterSlot();
      slotAcquired = true;
      const sessionDir = await fs.promises.mkdtemp(path.join(config.conversionTempDir, 'job-'));
      try {
        const sourcePath = path.join(sessionDir, 'source.fb2');
        const outputDir = path.join(sessionDir, 'out');
        ensureDir(outputDir);
        const rawBuffer = await deliveryContent(book, false, saved);
        await fs.promises.writeFile(sourcePath, rawBuffer);
        const convertArgs = ['convert', '--to', format, '--ow', '--nd'];
        if (KINDLE_EBOOK_FORMATS.has(format)) {
          convertArgs.push('--ebook');
        }
        convertArgs.push(sourcePath, outputDir);
        await runConverter(convertArgs, book);
        const outputItems = await fs.promises.readdir(outputDir, { withFileTypes: true });
        const files = outputItems.filter((item) => item.isFile()).map((item) => item.name);
        const expectedSuffix = `.${getFormatExtension(format)}`.toLowerCase();
        const matchedName = files.find((name) => name.toLowerCase().endsWith(expectedSuffix)) || files[0];
        if (!matchedName) {
          throw new Error(`fb2cng did not produce a ${format} file`);
        }
        const tmpCachePath = `${cachePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
          await fs.promises.copyFile(path.join(outputDir, matchedName), tmpCachePath);
          await fs.promises.rename(tmpCachePath, cachePath);
        } catch (err) {
          await fs.promises.unlink(tmpCachePath).catch(() => {});
          throw err;
        }
        return cachePath;
      } finally {
        await fs.promises.rm(sessionDir, { recursive: true, force: true });
      }
    } finally {
      if (slotAcquired) releaseConverterSlot();
    }
  })();

  conversionLocks.set(lockKey, work);  // must be set synchronously before any await in work yields
  try {
    return await work;
  } finally {
    conversionLocks.delete(lockKey);
  }
}

/**
 * Предпросмотр настроек в админке: конвертация одной книги (или готового FB2) с произвольным конфигом, без кэша.
 * @param {{ book?: object, buffer?: Buffer, format: string, configPath: string }} p
 * @returns {Promise<Buffer>} содержимое результата (EPUB)
 */
export async function convertForPreview({ book = null, buffer = null, format, configPath }) {
  ensureDir(config.conversionTempDir);
  await acquireConverterSlot();
  try {
    const sessionDir = await fs.promises.mkdtemp(path.join(config.conversionTempDir, 'job-'));
    try {
      const sourcePath = path.join(sessionDir, 'source.fb2');
      const outputDir = path.join(sessionDir, 'out');
      ensureDir(outputDir);
      const raw = book ? await applyFb2WebpMode(await readBookBufferForDelivery(book)) : buffer;
      await fs.promises.writeFile(sourcePath, raw);
      await runConverter(['convert', '--to', format, '--ow', '--nd', ...(KINDLE_EBOOK_FORMATS.has(format) ? ['--ebook'] : []), sourcePath, outputDir], book || { id: 'preview' }, configPath);
      const files = (await fs.promises.readdir(outputDir, { withFileTypes: true })).filter((i) => i.isFile()).map((i) => i.name);
      if (!files.length) throw new Error(`fb2cng did not produce a ${format} file`);
      return await fs.promises.readFile(path.join(outputDir, files[0]));
    } finally {
      await fs.promises.rm(sessionDir, { recursive: true, force: true });
    }
  } finally {
    releaseConverterSlot();
  }
}

function normalizeDownloadFormat(book, requestedFormat) {
  const sourceFormat = String(book?.ext || 'fb2').toLowerCase();
  const format = String(requestedFormat || sourceFormat).toLowerCase();
  const available = getAvailableDownloadFormats(book);
  if (!available.length) {
    const error = new Error('Download format is disabled by the administrator');
    error.code = 'DOWNLOAD_FORMAT_DISABLED';
    throw error;
  }
  const availableSet = new Set(available);
  if (availableSet.has(format)) return format;
  /* Fallback only to a format the admin still allows: the native source format when enabled,
     otherwise the first configured alternative (e.g. fb2 disabled → fb2zip/epub2). */
  return availableSet.has(sourceFormat) ? sourceFormat : available[0];
}

export { getFormatMimeType };
export {
  getAvailableDownloadFormats,
  FORMAT_LABELS,
  isDownloadFormatEnabled,
  getConfiguredDownloadFormats,
  setDisabledDownloadFormats,
  getDisabledDownloadFormats
} from './download-formats.js';

/** Every delivery path (download, batch ZIP, e-mail, Telegram) goes through the download limiter. */
export function resolveDownload(book, requestedFormat, options = {}) {
  return downloadLimiter.run(() => resolveDownloadNow(book, requestedFormat, options));
}

function canDirectStreamTarget(targetBook, targetExt, { skipFb2DeliveryProcessing = false } = {}) {
  if (targetExt === 'epub') return false;
  if (targetExt !== 'fb2') return true;
  if (savedEdits(targetBook)) return false;
  if (getFb2WebpMode() === 'png') return false;
  if (isOverwriteFb2InfoEnabled()) return false;
  if (!skipFb2DeliveryProcessing && bookNeedsFb2SidecarDelivery(targetBook)) return false;
  return true;
}

/**
 * Stream-capable download resolver for HTTP single-book downloads.
 * Acquires a `downloadLimiter` slot that stays held until the caller invokes `result.release()`
 * (on stream finish/close/error or after sending a buffered fallback). Direct unmodified files
 * (plain files and Store/Deflate ZIP entries) and cached converted files return `{ stream, size }`
 * without buffering the book in RAM; converted/patched/7z/PPMd/nested/EPUB cases fall back cleanly.
 */
export async function resolveDownloadStream(book, requestedFormat, options = {}) {
  const release = await downloadLimiter.acquire();
  try {
    const skipFb2DeliveryProcessing = options?.skipFb2DeliveryProcessing === true;
    const style = options?.filenameStyle || null;
    const sourceFormat = String(book?.ext || 'fb2').toLowerCase();
    const format = normalizeDownloadFormat(book, requestedFormat);
    const extraFile = format !== sourceFormat ? getBookExtraFile(book, format) : null;

    let streamTarget = null;
    let streamExt = null;
    if (extraFile) {
      const extraBook = { ...book, ext: extraFile.ext, fileName: extraFile.fileName, size: extraFile.size };
      if (canDirectStreamTarget(extraBook, extraFile.ext, { skipFb2DeliveryProcessing: false })) {
        streamTarget = extraBook;
        streamExt = extraFile.ext;
      }
    } else if (format === sourceFormat && sourceFormat !== 'fb2') {
      if (canDirectStreamTarget(book, sourceFormat, { skipFb2DeliveryProcessing })) {
        streamTarget = book;
        streamExt = sourceFormat;
      }
    } else if (format === 'fb2') {
      if (canDirectStreamTarget(book, 'fb2', { skipFb2DeliveryProcessing })) {
        streamTarget = book;
        streamExt = 'fb2';
      }
    }

    if (streamTarget) {
      const opened = await openBookStream(streamTarget, { maxBytes: options?.maxBytes });
      if (opened) {
        return {
          format,
          ...getDownloadFileNames(book, streamExt, style),
          mimeType: getFormatMimeType(streamExt),
          stream: opened.stream,
          size: opened.size,
          streamed: true,
          release
        };
      }
    }

    const result = await resolveDownloadNow(book, requestedFormat, options);
    if (result.filePath) {
      const stat = await fs.promises.stat(result.filePath);
      const stream = fs.createReadStream(result.filePath);
      return {
        ...result,
        stream,
        size: stat.size,
        streamed: true,
        release
      };
    }
    return {
      ...result,
      streamed: false,
      release
    };
  } catch (err) {
    release();
    throw err;
  }
}

async function resolveDownloadNow(book, requestedFormat, options = {}) {
  const skipFb2DeliveryProcessing = options?.skipFb2DeliveryProcessing === true;
  // Optional file-name style override (e-mail delivery always uses EMAIL_FILENAME_STYLE).
  const style = options?.filenameStyle || null;
  const sourceFormat = String(book?.ext || 'fb2').toLowerCase();
  const format = normalizeDownloadFormat(book, requestedFormat);
  // Another stored file of the same book (Calibre: EPUB + AZW3 + PDF…) — served without format conversion.
  const extraFile = format !== sourceFormat ? getBookExtraFile(book, format) : null;
  if (extraFile) {
    const extraBook = { ...book, ext: extraFile.ext, fileName: extraFile.fileName, size: extraFile.size };
    const content = await deliveryContent(extraBook);
    return {
      format,
      ...getDownloadFileNames(book, extraFile.ext, style),
      mimeType: getFormatMimeType(extraFile.ext),
      content
    };
  }
  if (format === sourceFormat && sourceFormat !== 'fb2') {
    const content = await deliveryContent(book);
    return {
      format,
      ...getDownloadFileNames(book, sourceFormat, style),
      mimeType: getFormatMimeType(sourceFormat),
      content
    };
  }
  if (format === 'fb2' || format === FB2_ZIP_FORMAT) {
    const content = await deliveryContent(book, skipFb2DeliveryProcessing);
    const templateNames = getDownloadFileNames(book, format, style);
    const fb2InnerName = format === FB2_ZIP_FORMAT
      ? getDownloadFileNames(book, 'fb2', style).fileName
      : templateNames.fileName;
    return {
      format,
      ...templateNames,
      mimeType: getFormatMimeType(format),
      content: format === FB2_ZIP_FORMAT
        ? await zipSingleFile(content, fb2InnerName)
        : content
    };
  }
  if (!config.fb2cngPath) {
    const error = new Error('fb2cng path is not configured');
    error.code = 'FB2CNG_NOT_CONFIGURED';
    throw error;
  }
  const filePath = await convertFb2Book(book, format);
  return {
    format,
    ...getDownloadFileNames(book, format, style),
    mimeType: getFormatMimeType(format),
    filePath
  };
}
