import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import iconv from 'iconv-lite';
import { config } from './config.js';
import { initSync as initJxlSync, JxlImage } from 'jxl-oxide-wasm';
import {
  db,
  getSources,
  getMeta,
  setMeta,
  replaceFlibustaAuthorShardsForSource,
  replaceBookReviewPointersForSource,
  updateSourceFlibustaSidecar,
  upsertFlibustaAuthorPortrait,
  getFlibustaAuthorPortrait,
  getFlibustaAuthorShardRow,
  getBookReviewRecord,
  getSourceById,
  getBookRowsForReviewPointerBuild
} from './db.js';
import { readArchiveEntryBuffer, readFirstMatchingZipEntry, listArchiveFiles } from './archives.js';
import { decodeJxlInWorker, getJxlWorkerLimit } from './services/jxl-pool.js';
import { getSharp } from './services/sharp-loader.js';
import { acquireSharpSlot, releaseSharpSlot } from './services/cover.js';
import { SizedCache } from './services/sized-cache.js';
import { cacheRegistry, resolveClusterCacheBudget } from './services/cache-registry.js';
import { parseEnvTimeoutMs } from './utils/async-timeout.js';
import { statSyncCached, statCached, invalidateFsProbe, clearFsProbeCache } from './utils/fs-probe.js';
import { isSevenZipPath, readSevenZipEntry } from './seven-zip.js';
import { balanceHtmlFragment, stripFlibustaMediaPlaceholders, unwrapEscapedMarkup } from './html-sanitize.js';

const ANNOTATIONS_REL = path.join('etc', 'annotations.7z');
const AUTHOR_EXTRAS_TTL_MS = 300_000; // 5 минут: портрет/био из sidecar-архивов не меняются часто.
const AUTHOR_EXTRAS_CACHE_MAX_ENTRIES = resolveClusterCacheBudget('FLIBUSTA_AUTHOR_EXTRAS_CACHE_MAX_ENTRIES', 800, {
  envMin: 1,
  scaledMin: 100
});
const AUTHOR_EXTRAS_CACHE_MAX_BYTES = resolveClusterCacheBudget('FLIBUSTA_AUTHOR_EXTRAS_CACHE_MAX_BYTES', 64 * 1024 * 1024, {
  envMin: 1024,
  scaledMin: 8 * 1024 * 1024
});

/**
 * Ограниченный TTL/LRU-кэш результатов по авторам (портреты и биографии).
 * Раньше это были неограниченные Map: обход тысяч авторов навсегда оставлял в памяти
 * буферы портретов и HTML биографий (включая отрицательные ответы), а после
 * переиндексации старые записи ещё и не сбрасывались.
 */
function createAuthorExtrasCache({ sizeOf }) {
  const map = new Map();
  let bytes = 0;
  let hits = 0;
  let misses = 0;
  const drop = (key) => {
    const prev = map.get(key);
    if (!prev) return;
    map.delete(key);
    bytes = Math.max(0, bytes - (prev.bytes || 0));
  };
  return {
    get(key) {
      const item = map.get(key);
      if (!item) {
        misses++;
        return undefined;
      }
      if (Date.now() - item.ts >= AUTHOR_EXTRAS_TTL_MS) {
        drop(key);
        misses++;
        return undefined;
      }
      // LRU: accessed entry moves to the end of the Map.
      map.delete(key);
      map.set(key, item);
      hits++;
      return item.value;
    },
    set(key, value) {
      drop(key);
      const size = Math.max(0, Number(sizeOf(value)) || 0);
      map.set(key, { ts: Date.now(), value, bytes: size });
      bytes += size;
      while (map.size > AUTHOR_EXTRAS_CACHE_MAX_ENTRIES || bytes > AUTHOR_EXTRAS_CACHE_MAX_BYTES) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        drop(oldest);
      }
    },
    trim(factor = 0.5) {
      const f = Math.max(0, Math.min(1, Number.isFinite(Number(factor)) ? Number(factor) : 0.5));
      if (f <= 0) {
        const removed = map.size;
        map.clear();
        bytes = 0;
        return removed;
      }
      if (f >= 1) return 0;
      const targetEntries = Math.floor(map.size * f);
      const targetBytes = Math.floor(bytes * f);
      let removed = 0;
      while (map.size > targetEntries || bytes > targetBytes) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        drop(oldest);
        removed++;
      }
      return removed;
    },
    clear() {
      map.clear();
      bytes = 0;
    },
    stats() {
      return { entries: map.size, bytes, hits, misses };
    }
  };
}

const _authorPortraitCache = createAuthorExtrasCache({
  sizeOf: (value) => value?.data?.length || 0
});
const _authorBioCache = createAuthorExtrasCache({
  sizeOf: (value) => Buffer.byteLength(String(value || ''), 'utf8')
});

/** Диагностика размеров кэшей портретов/биографий (для тестов и health-отладки). */
export function getFlibustaAuthorExtrasCacheStats() {
  return {
    portrait: _authorPortraitCache.stats(),
    bio: _authorBioCache.stats(),
    maxEntries: AUTHOR_EXTRAS_CACHE_MAX_ENTRIES,
    maxBytes: AUTHOR_EXTRAS_CACHE_MAX_BYTES
  };
}
/** Как FLibrary: `GetAdditionalFolder()` + `/reviews` (см. AuthorReviewModel.cpp); у типичной выкладки Флибусты additional = `etc`. */
const REVIEWS_DIR = path.join('etc', 'reviews');
const AUTHORS_DIR = path.join('etc', 'authors');
const AUTHOR_PICTURES_DIR = path.join('etc', 'authors', 'pictures');
const SIDECAR_COVER_CACHE_TTL_MS = parseEnvTimeoutMs('SIDECAR_COVER_CACHE_TTL_MS', 15 * 60_000);
const SIDECAR_COVER_NEGATIVE_TTL_MS = parseEnvTimeoutMs('SIDECAR_COVER_NEGATIVE_TTL_MS', 2 * 60_000);
const SIDECAR_COVER_CACHE_MAX_ENTRIES = resolveClusterCacheBudget('SIDECAR_COVER_CACHE_MAX_ENTRIES', 2000, {
  envMin: 32,
  scaledMin: 128
});
const SIDECAR_COVER_CACHE_MAX_BYTES = resolveClusterCacheBudget('SIDECAR_COVER_CACHE_MAX_BYTES', 256 * 1024 * 1024, {
  envMin: 8 * 1024 * 1024,
  scaledMin: 16 * 1024 * 1024
});
const sidecarCoverCache = new Map();
const sidecarCoverNegativeCache = new Map();
const SIDECAR_COVER_NEGATIVE_MAX = 400;
let sidecarCoverCacheBytes = 0;

function trimSidecarCoverCache(factor = 0.5) {
  const f = Math.max(0, Math.min(1, Number.isFinite(Number(factor)) ? Number(factor) : 0.5));
  if (f <= 0) {
    const removed = sidecarCoverCache.size + sidecarCoverNegativeCache.size;
    sidecarCoverCache.clear();
    sidecarCoverNegativeCache.clear();
    sidecarCoverCacheBytes = 0;
    return removed;
  }
  if (f >= 1) return 0;
  const targetEntries = Math.floor(sidecarCoverCache.size * f);
  const targetBytes = Math.floor(sidecarCoverCacheBytes * f);
  let removed = 0;
  while (sidecarCoverCache.size > targetEntries || sidecarCoverCacheBytes > targetBytes) {
    const oldest = sidecarCoverCache.keys().next().value;
    if (oldest == null) break;
    deleteSidecarCoverCacheEntry(oldest);
    removed++;
  }
  const targetNeg = Math.floor(sidecarCoverNegativeCache.size * f);
  while (sidecarCoverNegativeCache.size > targetNeg) {
    const oldest = sidecarCoverNegativeCache.keys().next().value;
    if (oldest == null) break;
    sidecarCoverNegativeCache.delete(oldest);
    removed++;
  }
  return removed;
}

cacheRegistry.register('flibustaAuthorExtras', {
  tags: ['catalog', 'covers'],
  clear: () => {
    _authorPortraitCache.clear();
    _authorBioCache.clear();
  },
  trim: (factor = 0.5) => _authorPortraitCache.trim(factor) + _authorBioCache.trim(factor),
  stats: () => {
    const portrait = _authorPortraitCache.stats();
    const bio = _authorBioCache.stats();
    return {
      entries: portrait.entries + bio.entries,
      bytes: portrait.bytes + bio.bytes,
      maxEntries: AUTHOR_EXTRAS_CACHE_MAX_ENTRIES * 2,
      maxBytes: AUTHOR_EXTRAS_CACHE_MAX_BYTES * 2,
      hits: portrait.hits + bio.hits,
      misses: portrait.misses + bio.misses,
      portrait,
      bio
    };
  }
});

cacheRegistry.register('flibustaSidecarCover', {
  tags: ['catalog', 'covers'],
  clear: () => {
    sidecarCoverCache.clear();
    sidecarCoverNegativeCache.clear();
    sidecarCoverCacheBytes = 0;
  },
  trim: (factor = 0.5) => trimSidecarCoverCache(factor),
  stats: () => ({
    entries: sidecarCoverCache.size,
    bytes: sidecarCoverCacheBytes,
    maxEntries: SIDECAR_COVER_CACHE_MAX_ENTRIES,
    maxBytes: SIDECAR_COVER_CACHE_MAX_BYTES,
    negativeEntries: sidecarCoverNegativeCache.size,
    hits: _coverCacheHits,
    misses: _coverCacheMisses
  })
});
let _coverCacheHits = 0;
let _coverCacheMisses = 0;
const require = createRequire(import.meta.url);
let jxlDecoderInitState = 0; // 0 unknown, 1 ready, -1 failed

/**
 * Имя записи в covers/*.zip|7z и префикс {id}/ в images (lib_id из INPX).
 * При мульти-источниках books.id = «sourceId:raw», в архивах ключ без префикса.
 */
export function sidecarArchiveEntryKey(book) {
  const lib = String(book?.libId || '').trim();
  if (lib) return lib;
  const id = String(book?.id || '').trim();
  const m = id.match(/^(\d+):(.+)$/);
  return m ? m[2] : id;
}

function isTransientSidecarError(err) {
  const m = String(err?.message || err || '');
  return /timeout|таймаут|очередь 7z|queue|переполнен|EAGAIN|EBUSY|sharp queue/i.test(m);
}

function deleteSidecarCoverCacheEntry(cacheKey) {
  const prev = sidecarCoverCache.get(cacheKey);
  if (!prev) return;
  sidecarCoverCache.delete(cacheKey);
  sidecarCoverCacheBytes = Math.max(0, sidecarCoverCacheBytes - (prev.bytes || 0));
}

function getSidecarCoverCache(cacheKey) {
  const now = Date.now();
  const neg = sidecarCoverNegativeCache.get(cacheKey);
  if (neg) {
    if (now - neg.at > SIDECAR_COVER_NEGATIVE_TTL_MS) {
      sidecarCoverNegativeCache.delete(cacheKey);
    } else {
      _coverCacheHits++;
      _logCoverCacheMetrics();
      return null;
    }
  }
  const item = sidecarCoverCache.get(cacheKey);
  if (!item) {
    _coverCacheMisses++;
    _logCoverCacheMetrics();
    return undefined;
  }
  if (SIDECAR_COVER_CACHE_TTL_MS > 0 && now - item.at > SIDECAR_COVER_CACHE_TTL_MS) {
    deleteSidecarCoverCacheEntry(cacheKey);
    _coverCacheMisses++;
    _logCoverCacheMetrics();
    return undefined;
  }
  sidecarCoverCache.delete(cacheKey);
  sidecarCoverCache.set(cacheKey, item);
  _coverCacheHits++;
  _logCoverCacheMetrics();
  return item.value;
}

function _logCoverCacheMetrics() {
  const total = _coverCacheHits + _coverCacheMisses;
  if (total > 0 && total % 1000 === 0) {
    const ratio = total > 0 ? (_coverCacheHits / total * 100).toFixed(1) : '0.0';
    console.log(`[sidecar-cache] hits=${_coverCacheHits} misses=${_coverCacheMisses} ratio=${ratio}% entries=${sidecarCoverCache.size} neg=${sidecarCoverNegativeCache.size} bytes=${(sidecarCoverCacheBytes / (1024 * 1024)).toFixed(1)}MB`);
  }
}

function setSidecarCoverCache(cacheKey, value) {
  sidecarCoverNegativeCache.delete(cacheKey);
  if (value == null) {
    sidecarCoverNegativeCache.set(cacheKey, { at: Date.now() });
    while (sidecarCoverNegativeCache.size > SIDECAR_COVER_NEGATIVE_MAX) {
      const oldest = sidecarCoverNegativeCache.keys().next().value;
      if (oldest == null) break;
      sidecarCoverNegativeCache.delete(oldest);
    }
    return;
  }
  deleteSidecarCoverCacheEntry(cacheKey);
  const bytes = value?.data?.length || 0;
  sidecarCoverCache.set(cacheKey, {
    at: Date.now(),
    bytes,
    value
  });
  sidecarCoverCacheBytes += bytes;
  while (
    sidecarCoverCache.size > SIDECAR_COVER_CACHE_MAX_ENTRIES ||
    sidecarCoverCacheBytes > SIDECAR_COVER_CACHE_MAX_BYTES
  ) {
    const oldest = sidecarCoverCache.keys().next().value;
    if (oldest == null) break;
    deleteSidecarCoverCacheEntry(oldest);
  }
}

function clearSidecarCoverCache() {
  sidecarCoverCache.clear();
  sidecarCoverNegativeCache.clear();
  sidecarCoverCacheBytes = 0;
  _coverCacheHits = 0;
  _coverCacheMisses = 0;
}

function isPathInsideRoot(root, absPath) {
  const r = path.resolve(root);
  const a = path.resolve(absPath);
  return a === r || a.startsWith(r + path.sep);
}

/**
 * Кэш {basename(нижнего регистра без расширения) → absPath} для рекурсивного фолбэка
 * resolveLibraryArchiveFile, когда INPX содержит только basename архива, а реальный
 * файл лежит в подпапке (например `D:\Lib\lib.rus.ec\fb2-….zip` при INPX в `D:\Lib\`).
 */
const archiveBasenameIndexCache = new Map();
const archiveBasenameIndexInflight = new Map();
let archiveBasenameIndexGen = 0;
const ARCHIVE_BASENAME_INDEX_TTL_MS = 5 * 60_000;
const ARCHIVE_BASENAME_INDEX_MAX_DEPTH = 6;
const ARCHIVE_BASENAME_INDEX_MAX_FILES = 200_000;
/** Подкаталоги, заведомо не содержащие книжных архивов (Flibusta-sidecar и системные). */
const ARCHIVE_BASENAME_INDEX_SKIP_DIRS = new Set([
  'covers', 'images', 'etc', '.unwanted',
  'node_modules', '.git', 'data', 'runtime', 'tmp', 'cover-thumb-cache'
]);

async function buildArchiveBasenameIndex(root) {
  const index = new Map();
  const stack = [{ dir: root, depth: 0 }];
  let scanned = 0;
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (scanned >= ARCHIVE_BASENAME_INDEX_MAX_FILES) return index;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (depth >= ARCHIVE_BASENAME_INDEX_MAX_DEPTH) continue;
        if (name.startsWith('.')) continue;
        if (ARCHIVE_BASENAME_INDEX_SKIP_DIRS.has(name.toLowerCase())) continue;
        stack.push({ dir: path.join(dir, name), depth: depth + 1 });
      } else if (entry.isFile()) {
        scanned++;
        if (!/\.(zip|7z)$/i.test(name)) continue;
        const key = name.toLowerCase();
        if (!index.has(key)) {
          index.set(key, path.join(dir, name));
        }
      }
    }
  }
  return index;
}

function buildArchiveBasenameIndexSync(root) {
  const index = new Map();
  const stack = [{ dir: root, depth: 0 }];
  let scanned = 0;
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (scanned >= ARCHIVE_BASENAME_INDEX_MAX_FILES) return index;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (depth >= ARCHIVE_BASENAME_INDEX_MAX_DEPTH) continue;
        if (name.startsWith('.')) continue;
        if (ARCHIVE_BASENAME_INDEX_SKIP_DIRS.has(name.toLowerCase())) continue;
        stack.push({ dir: path.join(dir, name), depth: depth + 1 });
      } else if (entry.isFile()) {
        scanned++;
        if (!/\.(zip|7z)$/i.test(name)) continue;
        const key = name.toLowerCase();
        if (!index.has(key)) {
          index.set(key, path.join(dir, name));
        }
      }
    }
  }
  return index;
}

function storeArchiveBasenameIndex(key, index) {
  archiveBasenameIndexCache.set(key, { index, expiresAt: Date.now() + ARCHIVE_BASENAME_INDEX_TTL_MS });
  if (archiveBasenameIndexCache.size > 32) {
    const oldest = archiveBasenameIndexCache.keys().next().value;
    if (oldest !== undefined && oldest !== key) archiveBasenameIndexCache.delete(oldest);
  }
}

async function getArchiveBasenameIndexAsync(root) {
  const key = root.toLowerCase();
  const now = Date.now();
  const cached = archiveBasenameIndexCache.get(key);
  if (cached && cached.expiresAt > now) return cached.index;
  const pending = archiveBasenameIndexInflight.get(key);
  if (pending) return pending;
  const gen = archiveBasenameIndexGen;
  const promise = buildArchiveBasenameIndex(root)
    .catch(() => new Map())
    .then((index) => {
      if (archiveBasenameIndexInflight.get(key) === promise && archiveBasenameIndexGen === gen) {
        storeArchiveBasenameIndex(key, index);
      }
      return index;
    })
    .finally(() => {
      if (archiveBasenameIndexInflight.get(key) === promise) {
        archiveBasenameIndexInflight.delete(key);
      }
    });
  archiveBasenameIndexInflight.set(key, promise);
  return promise;
}

function getArchiveBasenameIndex(root) {
  const key = root.toLowerCase();
  const now = Date.now();
  const cached = archiveBasenameIndexCache.get(key);
  if (cached && cached.expiresAt > now) return cached.index;
  let index;
  try {
    index = buildArchiveBasenameIndexSync(root);
  } catch {
    index = new Map();
  }
  storeArchiveBasenameIndex(key, index);
  return index;
}

const SIDECAR_STAT_TTL_MS = 5_000;

/** Сбрасывается при reindex источника (см. resetInpxPreparedStatements / переиндексация). */
export function invalidateArchiveBasenameIndex(libraryRoot) {
  clearFsProbeCache();
  archiveBasenameIndexGen++;
  if (!libraryRoot) {
    archiveBasenameIndexCache.clear();
    archiveBasenameIndexInflight.clear();
    return;
  }
  const key = path.resolve(String(libraryRoot)).toLowerCase();
  archiveBasenameIndexCache.delete(key);
  archiveBasenameIndexInflight.delete(key);
}

function libraryArchiveVariants(raw) {
  const variants = [raw];
  const base = path.posix.basename(raw);
  if (base && base !== raw) variants.push(base);
  const parts = raw.split('/').filter(Boolean);
  if (parts.length >= 2) {
    variants.push(parts.slice(1).join('/'));
    if (parts.length === 2 && /^[a-z]$/i.test(parts[0])) {
      variants.push(parts[1]);
    }
  }
  return { variants, base };
}

/**
 * Non-blocking async variant of resolveLibraryArchiveFile for request paths.
 * Uses cached async stat probes and single-flight async basename index walks.
 */
export async function resolveLibraryArchiveFileAsync(libraryRoot, archiveName, { fresh = false } = {}) {
  const root = path.resolve(String(libraryRoot || '').trim());
  const raw = String(archiveName || '').replace(/\\/g, '/').trim();
  if (!raw || raw.includes('..')) return null;
  const { variants, base } = libraryArchiveVariants(raw);
  const seen = new Set();
  for (const rel of variants) {
    if (!rel || rel.includes('..')) continue;
    const key = rel.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const abs = path.normalize(path.join(root, ...rel.split('/')));
    if (!isPathInsideRoot(root, abs)) continue;
    if (fresh) invalidateFsProbe(abs);
    if ((await statCached(abs, SIDECAR_STAT_TTL_MS))?.isFile()) return abs;
  }
  if (base && !base.includes('..')) {
    const index = await getArchiveBasenameIndexAsync(root);
    const hit = index.get(base.toLowerCase());
    if (hit && isPathInsideRoot(root, hit)) {
      if (fresh) invalidateFsProbe(hit);
      if ((await statCached(hit, SIDECAR_STAT_TTL_MS))?.isFile()) return hit;
    }
  }
  return null;
}

/** Async relative path from libraryRoot to the resolved archive file (for sidecar). */
export async function resolveLibraryArchiveRelPathAsync(libraryRoot, archiveName) {
  const root = path.resolve(String(libraryRoot || '').trim());
  const abs = await resolveLibraryArchiveFileAsync(libraryRoot, archiveName);
  if (abs) {
    const rel = path.relative(root, abs);
    if (rel && !rel.startsWith('..')) return rel.replace(/\\/g, '/');
  }
  return String(archiveName || '').replace(/\\/g, '/').trim();
}

/**
 * INPX нередко содержит путь вида `f/архив.7z`, а на зеркале fb2.flibusta файл лежит в корне как `f.fb2-….7z` / `fb2-….7z`.
 * Без подстановки реального пути covers/images ищутся рядом с несуществующим каталогом `…/f/`.
 *
 * Дополнительно: если ни один прямой вариант не сработал, делаем рекурсивный поиск по basename
 * (архивы могут лежать в подпапке, например `lib.rus.ec/` рядом с .inpx).
 */
export function resolveLibraryArchiveFile(libraryRoot, archiveName, { fresh = false } = {}) {
  const root = path.resolve(String(libraryRoot || '').trim());
  const raw = String(archiveName || '').replace(/\\/g, '/').trim();
  if (!raw || raw.includes('..')) return null;
  const variants = [];
  variants.push(raw);
  const base = path.posix.basename(raw);
  if (base && base !== raw) variants.push(base);
  const parts = raw.split('/').filter(Boolean);
  if (parts.length >= 2) {
    variants.push(parts.slice(1).join('/'));
    if (parts.length === 2 && /^[a-z]$/i.test(parts[0])) {
      variants.push(parts[1]);
    }
  }
  const seen = new Set();
  for (const rel of variants) {
    if (!rel || rel.includes('..')) continue;
    const key = rel.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const abs = path.normalize(path.join(root, ...rel.split('/')));
    if (!isPathInsideRoot(root, abs)) continue;
    if (fresh) invalidateFsProbe(abs);
    if (statSyncCached(abs, SIDECAR_STAT_TTL_MS)?.isFile()) return abs;
  }
  // Фолбэк: рекурсивный поиск по basename — раскладка вида
  // `<root>/<inpx>` + `<root>/<subdir>/<archive>.zip`.
  if (base && !base.includes('..')) {
    const index = getArchiveBasenameIndex(root);
    const hit = index.get(base.toLowerCase());
    if (hit && isPathInsideRoot(root, hit)) {
      if (fresh) invalidateFsProbe(hit);
      if (statSyncCached(hit, SIDECAR_STAT_TTL_MS)?.isFile()) return hit;
    }
  }
  return null;
}

/** Относительный путь от libraryRoot к реальному файлу архива (для sidecar). */
export function resolveLibraryArchiveRelPath(libraryRoot, archiveName) {
  const root = path.resolve(String(libraryRoot || '').trim());
  const abs = resolveLibraryArchiveFile(libraryRoot, archiveName);
  if (abs) {
    const rel = path.relative(root, abs);
    if (rel && !rel.startsWith('..')) return rel.replace(/\\/g, '/');
  }
  return String(archiveName || '').replace(/\\/g, '/').trim();
}

function hasAnyZip7zInDir(absDir) {
  if (!absDir) return false;
  try {
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return false;
    return fs.readdirSync(absDir).some((f) => /\.(zip|7z)$/i.test(f));
  } catch {
    return false;
  }
}

/** Подпапки вида `f/covers/` у зеркала lib.rus.ec (heimdallr/books: dirname(книжный.zip)/covers/). */
function hasZip7zInChildCoversOrImages(libraryRoot, subdir) {
  const root = path.resolve(String(libraryRoot || '').trim());
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return false;
  try {
    for (const name of fs.readdirSync(root)) {
      const child = path.join(root, name);
      let st;
      try {
        st = fs.statSync(child);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      if (hasAnyZip7zInDir(path.join(child, subdir))) return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** В каталоге `covers/` есть хотя бы один .zip/.7z с обложками (корень или f/covers, …). */
export function hasCoversArchives(libraryRoot) {
  const root = String(libraryRoot || '').trim();
  if (!root || !fs.existsSync(root)) return false;
  if (hasAnyZip7zInDir(path.join(root, 'covers'))) return true;
  return hasZip7zInChildCoversOrImages(libraryRoot, 'covers');
}

/** В каталоге `images/` есть хотя бы один архив (корень или f/images, …). */
export function hasImagesArchives(libraryRoot) {
  const root = String(libraryRoot || '').trim();
  if (!root || !fs.existsSync(root)) return false;
  if (hasAnyZip7zInDir(path.join(root, 'images'))) return true;
  return hasZip7zInChildCoversOrImages(libraryRoot, 'images');
}

/**
 * Классическая полная раскладка FLibrary: и covers, и images (оба с архивами).
 * Раньше из‑за требования «оба сразу» флаг sidecar оставался выключенным, если не торчала папка images —
 * тогда не работали даже обложки из covers/.
 */
export function hasCoverImageSidecar(libraryRoot) {
  return hasCoversArchives(libraryRoot) && hasImagesArchives(libraryRoot);
}

function hasAuthorPicturesArchives(libraryRoot) {
  const root = String(libraryRoot || '').trim();
  if (!root || !fs.existsSync(root)) return false;
  return hasAnyZip7zInDir(path.join(root, AUTHOR_PICTURES_DIR));
}

function hasAnnotationsArchiveFile(libraryRoot) {
  const root = String(libraryRoot || '').trim();
  if (!root || !fs.existsSync(root)) return false;
  try {
    const p = path.join(root, ANNOTATIONS_REL);
    return fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** `etc/reviews` с шардами .zip/.7z (не additional.zip — только агрегат рейтингов). */
export function hasReviewSidecar(libraryRoot) {
  const root = String(libraryRoot || '').trim();
  if (!root || !fs.existsSync(root)) return false;
  const revDir = path.join(root, REVIEWS_DIR);
  if (!fs.existsSync(revDir) || !fs.statSync(revDir).isDirectory()) return false;
  try {
    return fs.readdirSync(revDir).some(
      (f) => /\.(zip|7z)$/i.test(f) && f.toLowerCase() !== 'additional.zip'
    );
  } catch {
    return false;
  }
}

/** `etc/authors` с шардами биографий. */
export function hasAuthorSidecar(libraryRoot) {
  const root = String(libraryRoot || '').trim();
  if (!root || !fs.existsSync(root)) return false;
  const authDir = path.join(root, AUTHORS_DIR);
  if (!fs.existsSync(authDir) || !fs.statSync(authDir).isDirectory()) return false;
  try {
    return fs.readdirSync(authDir).some((f) => /\.(zip|7z)$/i.test(f));
  } catch {
    return false;
  }
}

/**
 * Раскладка Flibusta/FLibrary: достаточно любого распознанного слоя (covers **или** images, авторы, портреты, аннотации…).
 * Результат кэшируется по пути: иначе при каждом getBookById (effectiveSourceFlibustaForBook) повторялся
 * полный обход диска — регрессия относительно 1.5.4 на больших зеркалах.
 */
const flibustaLayoutDetectCache = new Map();

/** Сброс кэша детекта (например после смены путей на диске вне админки). */
export function clearFlibustaLayoutCache() {
  flibustaLayoutDetectCache.clear();
  clearFsProbeCache();
}

export function detectFlibustaSidecarLayout(libraryRoot) {
  const root = path.resolve(String(libraryRoot || '').trim());
  if (!root) return false;
  if (flibustaLayoutDetectCache.has(root)) {
    return flibustaLayoutDetectCache.get(root);
  }
  const detected =
    hasCoversArchives(root) ||
    hasImagesArchives(root) ||
    hasReviewSidecar(root) ||
    hasAuthorSidecar(root) ||
    hasAuthorPicturesArchives(root) ||
    hasAnnotationsArchiveFile(root);
  flibustaLayoutDetectCache.set(root, detected);
  return detected;
}

/** Выкладки отличаются: в INPX `f.fb2-….7z`, файл обложек — `fb2-….zip` или наоборот. */
function sidecarArchiveStemVariants(stem) {
  const out = new Set([stem]);
  if (/^f\.fb2-/i.test(stem)) out.add(stem.replace(/^f\./i, ''));
  if (/^fb2-/i.test(stem) && !/^f\.fb2-/i.test(stem)) out.add(`f.${stem}`);
  return [...out];
}

function candidateAnnotationSevenZipInternals(archiveFileName) {
  const base = path.basename(String(archiveFileName || '').replace(/\\/g, '/'));
  if (!base || base.includes('..')) return [];
  const out = new Set([base]);
  const stem = base.replace(/\.(zip|7z)$/i, '');
  for (const s of sidecarArchiveStemVariants(stem)) {
    out.add(`${s}.zip`);
    out.add(`${s}.7z`);
  }
  return [...out];
}

function annotationXmlFolderNameCandidates(archiveName) {
  const base = path.basename(String(archiveName || '').replace(/\\/g, '/'));
  const out = new Set([base]);
  const stem = base.replace(/\.(zip|7z)$/i, '');
  out.add(stem);
  for (const s of sidecarArchiveStemVariants(stem)) {
    out.add(s);
    out.add(`${s}.zip`);
    out.add(`${s}.7z`);
  }
  return [...out];
}

/** Имена записи обложки во FLibrary-архиве: id, id.jpg, … */
function coverEntryKeyCandidates(libId) {
  const id = String(libId ?? '').trim();
  if (!id) return [];
  const out = [id];
  if (!/\.(jpe?g|png|gif|webp)$/i.test(id)) {
    for (const ext of ['.jpg', '.jpeg', '.png', '.gif', '.webp']) {
      out.push(`${id}${ext}`);
    }
  }
  return out;
}

/**
 * Как FLibrary (books-fnd util/ImageRestore.cpp → ParseCover): внутри covers/{stem(книжного.zip)}.zip
 * ищется файл с именем QFileInfo(fb2).completeBaseName(), т.е. то же поле file_name из INPX (без .fb2).
 * lib_id обычно совпадает, но не всегда — перебираем оба ключа.
 */
export function coverPrimaryKeysForBook(book) {
  const fromLib = String(sidecarArchiveEntryKey(book) || '').trim();
  const fromFile = String(book?.fileName || '').replace(/\\/g, '/').trim();
  const fromFileBase = fromFile ? path.posix.basename(fromFile) : '';
  const fromFileStem = fromFileBase ? fromFileBase.replace(/\.[^/.]+$/, '') : '';
  const out = [];
  const seen = new Set();
  for (const k of [fromLib, fromFile, fromFileBase, fromFileStem]) {
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function normalizeCoverPrimaryKeys(libIdOrKeys) {
  if (Array.isArray(libIdOrKeys)) {
    return libIdOrKeys.map((k) => String(k ?? '').trim()).filter(Boolean);
  }
  const s = String(libIdOrKeys ?? '').trim();
  return s ? [s] : [];
}

function flattenCoverEntryCandidates(primaryKeys) {
  const out = [];
  const seen = new Set();
  for (const pk of normalizeCoverPrimaryKeys(primaryKeys)) {
    for (const c of coverEntryKeyCandidates(pk)) {
      const low = c.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(c);
    }
  }
  return out;
}

/**
 * Ищет covers|images для книжного архива из INPX.
 * 1) Как FLibrary/heimdallr (`util/ImageRestore.cpp`): `{dirname(путь к книжному.zip)}/{subdir}/{stem}.zip`
 *    при архиве `f/f.fb2-….zip` → `f/covers/f.fb2-….zip`, не `covers/` в корне библиотеки.
 * 2) Зеркала со старой плоскокой раскладкой: `{libraryRoot}/{subdir}/…`.
 */
function sidecarArchivePathCandidates(libraryRoot, subdir, archiveFileName) {
  const root = path.resolve(String(libraryRoot || '').trim());
  const norm = String(archiveFileName || '').replace(/\\/g, '/');
  if (!norm || norm.includes('..')) return [];
  const base = path.posix.basename(norm);
  if (!base) return [];
  const stem = base.replace(/\.(zip|7z)$/i, '');
  if (!stem) return [];

  const candidates = [];
  const stemVariants = sidecarArchiveStemVariants(stem);
  const exts = ['.zip', '.7z'];

  const segments = norm.split('/').filter(Boolean);
  if (segments.length) {
    const absBookArchive = path.normalize(path.join(root, ...segments));
    const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
    const underRoot = absBookArchive === root || absBookArchive.startsWith(rootWithSep);
    if (underRoot) {
      const archiveDir = path.dirname(absBookArchive);
      for (const s of stemVariants) {
        for (const ext of exts) {
          candidates.push(path.join(archiveDir, subdir, `${s}${ext}`));
        }
      }
    }
  }

  const dir = path.join(root, subdir);
  const parent = path.posix.dirname(norm);
  const nestedParts = parent && parent !== '.' ? parent.split('/').filter(Boolean) : [];
  for (const s of stemVariants) {
    for (const ext of exts) {
      const file = `${s}${ext}`;
      candidates.push(path.join(dir, file));
      if (nestedParts.length) {
        candidates.push(path.join(dir, ...nestedParts, file));
      }
    }
  }

  const seen = new Set();
  const unique = [];
  for (const p of candidates) {
    const low = p.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    unique.push(p);
  }
  return unique;
}

export function resolveSidecarArchivePath(libraryRoot, subdir, archiveFileName) {
  for (const p of sidecarArchivePathCandidates(libraryRoot, subdir, archiveFileName)) {
    if (statSyncCached(p, SIDECAR_STAT_TTL_MS)?.isFile()) return p;
  }
  return null;
}

export async function resolveSidecarArchivePathAsync(libraryRoot, subdir, archiveFileName) {
  for (const p of sidecarArchivePathCandidates(libraryRoot, subdir, archiveFileName)) {
    if ((await statCached(p, SIDECAR_STAT_TTL_MS))?.isFile()) return p;
  }
  return null;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeAttr(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Допускаем ограниченный HTML из sidecar (аннотации / био Флибусты; там часто div, span, списки). */
export function sanitizeRichAnnotationHtml(html) {
  let s = stripFlibustaMediaPlaceholders(unwrapEscapedMarkup(html));
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<\/?(?:iframe|object|embed|style|link|meta|svg|math|form|input|textarea|button|select|details|dialog|template|base|noscript|plaintext|xmp)\b[\s\S]*?>/gi, '');
  s = s.replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/javascript\s*:/gi, '');
  s = s.replace(/data\s*:\s*text\/html/gi, '');
  s = s.replace(/vbscript\s*:/gi, '');
  const allowed = new Set([
    'p',
    'br',
    'b',
    'strong',
    'i',
    'em',
    'u',
    'a',
    'div',
    'span',
    'ul',
    'ol',
    'li',
    'h1',
    'h2',
    'h3',
    'h4',
    'blockquote',
    'hr'
  ]);
  const cleaned = s.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (full, tag, attrs) => {
    const t = String(tag).toLowerCase();
    if (!allowed.has(t)) return '';
    if (t === 'br') return '<br>';
    const closing = full.startsWith('</');
    if (closing) return `</${t}>`;
    if (t === 'a') {
      const m = attrs.match(/\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const raw = m ? (m[2] ?? m[3] ?? m[4] ?? '').trim() : '';
      if (!/^https?:\/\//i.test(raw)) return '';
      return `<a href="${escapeAttr(raw)}" rel="noopener noreferrer">`;
    }
    return `<${t}>`;
  });
  return balanceHtmlFragment(stripFlibustaMediaPlaceholders(cleaned));
}

function sniffImageMime(buf) {
  if (!buf || buf.length < 4) return 'application/octet-stream';
  if (buf[0] === 0xff && buf[1] === 0x0a) return 'image/jxl';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'image/webp';
  return 'application/octet-stream';
}

function ensureJxlDecoderReady() {
  if (jxlDecoderInitState === 1) return true;
  if (jxlDecoderInitState === -1) return false;
  try {
    const pkgJson = require.resolve('jxl-oxide-wasm/package.json');
    const wasmPath = path.join(path.dirname(pkgJson), 'jxl_oxide_wasm_bg.wasm');
    const wasmBytes = fs.readFileSync(wasmPath);
    initJxlSync({ module: wasmBytes });
    jxlDecoderInitState = 1;
    return true;
  } catch {
    jxlDecoderInitState = -1;
    return false;
  }
}

function decodeJxlToPngBuffer(bytes) {
  if (!bytes?.length) return null;
  if (!ensureJxlDecoderReady()) return null;
  let frame = null;
  let image = null;
  try {
    image = new JxlImage();
    image.feedBytes(bytes);
    if (!image.tryInit()) return null;
    frame = image.render();
    const png = frame?.encodeToPng?.();
    if (!png?.length) return null;
    return Buffer.from(png);
  } catch {
    return null;
  } finally {
    try { frame?.free?.(); } catch {}
    try { image?.free?.(); } catch {}
  }
}

/**
 * jxl-oxide-wasm умеет только PNG: кадр 8 МБ JXL превращается в 150 МБ PNG (FB2 с иллюстрациями
 * раздувался до сотен МБ). Без прозрачности пережимаем в JPEG через sharp (в 5–10 раз меньше);
 * с альфой, без sharp (COVER_PROCESSING=0 / старый CPU) или если JPEG не меньше — остаётся PNG.
 */
async function compactPngForFb2(png) {
  const sharp = await getSharp();
  if (!sharp) return null;
  let gotSlot = false;
  try {
    await acquireSharpSlot();
    gotSlot = true;
    const meta = await sharp(png, { failOn: 'none' }).metadata();
    if (meta.hasAlpha) return null;
    const jpeg = await sharp(png, { failOn: 'none' }).jpeg({ quality: 85 }).toBuffer();
    return jpeg.length && jpeg.length < png.length ? jpeg : null;
  } catch {
    return null;
  } finally {
    if (gotSlot) releaseSharpSlot();
  }
}

async function normalizeSidecarImageBuffer(buf) {
  if (!buf?.length) return null;
  let contentType = sniffImageMime(buf);
  let data = buf;
  if (contentType === 'image/jxl') {
    // Основной путь: воркер (libjxl → JPEG/PNG), не блокирует сервер. Откат — jxl-oxide в главном потоке.
    const viaWorker = await decodeJxlInWorker(buf);
    if (viaWorker) return viaWorker;
    const png = decodeJxlToPngBuffer(buf);
    if (png?.length) {
      data = png;
      contentType = 'image/png';
      const jpeg = await compactPngForFb2(png);
      if (jpeg) {
        data = jpeg;
        contentType = 'image/jpeg';
      }
    }
  }
  return { contentType, data };
}

function parseAnnotationFromShardXml(xml, archiveName, fileBase) {
  const folderRe = new RegExp(
    `<folder\\s+[^>]*name\\s*=\\s*["']${escapeRegExp(archiveName)}["'][^>]*>([\\s\\S]*?)</folder>`,
    'i'
  );
  const fm = xml.match(folderRe);
  if (!fm) return '';
  const inner = fm[1];
  const fileRe = new RegExp(
    `<file\\s+[^>]*name\\s*=\\s*["']${escapeRegExp(fileBase)}\\.fb2["'][^>]*>([\\s\\S]*?)</file>`,
    'i'
  );
  const m = inner.match(fileRe);
  return m ? String(m[1] || '').trim() : '';
}

/**
 * Аннотация из etc/annotations.7z (внутри — XML UTF-8 с «папками» по имени книжного архива).
 *
 * `resolved` — доказательство чтения: true только когда архив на диске и шард этого книжного
 * архива реально извлечён. Тогда и «аннотации нет» — окончательный ответ. Нет etc/annotations.7z
 * (например, у выкладки только covers/) или шард не прочитался — resolved: false, и вызывающий
 * обязан не помечать аннотацию прочитанной: Flibusta-строки берут её только отсюда, из книги — никогда.
 */
export async function readFlibustaAnnotation(libraryRoot, archiveName, fileName) {
  const root = path.resolve(libraryRoot);
  const annPath = path.join(root, ANNOTATIONS_REL);
  const annStat = await fs.promises.stat(annPath).catch(() => null);
  if (!annStat?.isFile()) return { annotation: '', resolved: false };
  const resolved = await resolveLibraryArchiveRelPathAsync(root, archiveName);
  const keySet = new Set([
    ...candidateAnnotationSevenZipInternals(archiveName),
    ...candidateAnnotationSevenZipInternals(resolved)
  ]);
  const keys = [...keySet];
  let xml = '';
  for (const internalRaw of keys) {
    const internal = String(internalRaw || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!internal || internal.includes('..')) continue;
    /* Use shard cache — raw 7z extract on every /book/:id was multi-second on NAS. */
    xml = await loadAnnotationShardXml(annPath, internal, annStat);
    if (xml) break;
  }
  if (!xml) return { annotation: '', resolved: false };
  const fileBase = String(fileName || '').replace(/\.fb2$/i, '');
  const folderNameSet = new Set([
    ...annotationXmlFolderNameCandidates(archiveName),
    ...annotationXmlFolderNameCandidates(resolved)
  ]);
  for (const folderName of folderNameSet) {
    const raw = parseAnnotationFromShardXml(xml, folderName, fileBase);
    if (raw) return { annotation: sanitizeRichAnnotationHtml(raw), resolved: true };
  }
  return { annotation: '', resolved: true };
}

/**
 * Кэш XML-шардов из etc/annotations.7z: один шард = один книжный архив,
 * содержит аннотации десятков/сотен книг. Без кэша при каждом OPDS-листинге
 * пришлось бы заново спавнить 7z для каждой книги — катастрофично на больших зеркалах.
 */
const SIDECAR_ANNOTATION_SHARD_TTL_MS = parseEnvTimeoutMs(
  'SIDECAR_ANNOTATION_SHARD_TTL_MS',
  5 * 60_000
);
const SIDECAR_ANNOTATION_SHARD_MAX_ENTRIES = Math.max(
  4,
  Number.parseInt(String(process.env.SIDECAR_ANNOTATION_SHARD_MAX_ENTRIES || ''), 10) || 32
);
const annotationShardCache = new SizedCache(
  resolveClusterCacheBudget('SIDECAR_ANNOTATION_SHARD_MAX_BYTES', 32 * 1024 * 1024, { min: 1024 * 1024 })
);
cacheRegistry.register('flibustaAnnotationShards', {
  tags: ['catalog'],
  clear: () => annotationShardCache.clear(),
  trim: factor => annotationShardCache.trim(factor),
  stats: () => annotationShardCache.stats()
});

async function loadAnnotationShardXml(annPath, internalKey, stat) {
  const cacheKey = [annPath, stat.size, stat.mtimeMs, stat.ctimeMs, internalKey].join('|');
  const now = Date.now();
  const cached = annotationShardCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    /* LRU: переставляем в конец Map. */
    annotationShardCache.touch(cacheKey);
    return cached.xml;
  }
  if (cached) annotationShardCache.delete(cacheKey);
  let xml = '';
  try {
    const buf = await readSevenZipEntry(annPath, internalKey, config.sevenZipPath);
    xml = buf.toString('utf8');
  } catch {
    return '';
  }
  annotationShardCache.set(cacheKey, {
    xml,
    expiresAt: Date.now() + SIDECAR_ANNOTATION_SHARD_TTL_MS
  }, SIDECAR_ANNOTATION_SHARD_MAX_ENTRIES, xml.length * 2 + cacheKey.length * 2 + 128);
  return xml;
}

let _stmtGetStoredAnnotationLite;
function getStoredAnnotationFast(bookId) {
  if (!bookId) return '';
  try {
    if (!_stmtGetStoredAnnotationLite) {
      _stmtGetStoredAnnotationLite = db.prepare(
        `SELECT annotation FROM book_details_cache WHERE book_id = ?`
      );
    }
    const row = _stmtGetStoredAnnotationLite.get(bookId);
    return unwrapEscapedMarkup(row?.annotation || '');
  } catch {
    return '';
  }
}

/**
 * Пакетно подтягивает аннотации из etc/annotations.7z для книг с включённым flibusta sidecar.
 * Используется в OPDS-листингах (без этого описания видны только в web UI, где их догружает
 * getOrExtractBookDetails). Группирует книги по архиву — XML-шард извлекается один раз
 * на архив (с TTL-кэшем), затем для каждой книги парсится её аннотация.
 * Мутирует book.annotation у переданных объектов; ничего не возвращает.
 */
export async function attachFlibustaAnnotationsFromShards(books) {
  if (!Array.isArray(books) || !books.length) return;
  /** @type {Map<string, { annPath: string, root: string, archiveName: string, books: any[] }>} */
  const groups = new Map();
  /** Кэш «sourceId -> sidecar root» в рамках одного вызова: getSourceById делает SQL-запрос,
   *  а на странице OPDS обычно 1–2 источника — повторно дёргать БД на каждую книгу не нужно. */
  const rootBySourceId = new Map();
  for (const book of books) {
    if (!book || book.annotation) continue;
    if (!book.archiveName) continue;
    if (Number(book.sourceFlibusta) !== 1) continue;
    const stored = getStoredAnnotationFast(book.id);
    if (stored) {
      book.annotation = stored;
      continue;
    }
    const sid = book.sourceId;
    let root;
    if (rootBySourceId.has(sid)) {
      root = rootBySourceId.get(sid);
    } else {
      root = getSidecarRootForBook(book);
      rootBySourceId.set(sid, root);
    }
    if (!root) continue;
    const annPath = path.join(root, ANNOTATIONS_REL);
    const groupKey = `${root}\n${book.archiveName}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { annPath, root, archiveName: book.archiveName, books: [] };
      groups.set(groupKey, group);
    }
    group.books.push(book);
  }
  if (!groups.size) return;
  const entries = [...groups.values()];
  const concurrency = Math.min(entries.length, 4);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < entries.length) {
        const idx = cursor++;
        const group = entries[idx];
        try {
          const annStat = await fs.promises.stat(group.annPath).catch(() => null);
          if (!annStat?.isFile()) continue;
          const resolved = await resolveLibraryArchiveRelPathAsync(group.root, group.archiveName);
          const internals = [
            ...new Set([
              ...candidateAnnotationSevenZipInternals(group.archiveName),
              ...candidateAnnotationSevenZipInternals(resolved)
            ])
          ].filter((s) => s && !s.includes('..'));
          let xml = '';
          for (const internal of internals) {
            xml = await loadAnnotationShardXml(group.annPath, internal, annStat);
            if (xml) break;
          }
          if (!xml) continue;
          const folderCandidates = [
            ...new Set([
              ...annotationXmlFolderNameCandidates(group.archiveName),
              ...annotationXmlFolderNameCandidates(resolved)
            ])
          ];
          for (const book of group.books) {
            const fileBase = String(book.fileName || '').replace(/\.fb2$/i, '');
            if (!fileBase) continue;
            for (const folderName of folderCandidates) {
              const raw = parseAnnotationFromShardXml(xml, folderName, fileBase);
              if (raw) {
                book.annotation = sanitizeRichAnnotationHtml(raw);
                break;
              }
            }
          }
        } catch {
          /* OPDS-листинг не должен падать из-за единичных ошибок sidecar */
        }
      }
    })
  );
}

/**
 * Обложка строго из covers/*.zip|.7z (как FLibrary ParseCover, без подмены иллюстрацией).
 * Третий аргумент: lib_id (строка), массив ключей или объект book (см. coverPrimaryKeysForBook — как FLibrary ImageRestore).
 */
export async function readFlibustaCover(libraryRoot, archiveName, libIdOrKeys) {
  const root = path.resolve(libraryRoot);
  const norm = await resolveLibraryArchiveRelPathAsync(root, archiveName);
  if (!norm.trim() || norm.includes('..')) return null;
  const base = path.basename(norm);
  if (!base) return null;
  const primaryKeys =
    libIdOrKeys && typeof libIdOrKeys === 'object' && !Array.isArray(libIdOrKeys) && libIdOrKeys.archiveName
      ? coverPrimaryKeysForBook(libIdOrKeys)
      : normalizeCoverPrimaryKeys(libIdOrKeys);
  const entriesTry = flattenCoverEntryCandidates(primaryKeys);
  const cacheKey = `${root}\n${norm}\n${primaryKeys.join('|')}`;
  const cached = getSidecarCoverCache(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const acceptBuffer = async (buf) => {
    let data = buf;
    let contentType = sniffImageMime(buf);
    if (contentType === 'image/jxl') {
      // libjxl runs in a worker so a cold cover cannot stall the HTTP event loop.
      const viaWorker = await decodeJxlInWorker(buf);
      if (viaWorker?.data?.length) {
        data = viaWorker.data;
        contentType = viaWorker.contentType;
      } else {
        // Compatibility fallback for disabled/unavailable worker pools.
        const png = decodeJxlToPngBuffer(buf);
        if (!png?.length) return null;
        data = png;
        contentType = 'image/png';
      }
    }
    if (!data?.length || contentType === 'application/octet-stream') return null;
    const out = { contentType, data };
    setSidecarCoverCache(cacheKey, out);
    return out;
  };

  const coverArchivePath = await resolveSidecarArchivePathAsync(root, 'covers', norm);
  if (coverArchivePath && entriesTry.length) {
    let transient = false;
    if (!isSevenZipPath(coverArchivePath)) {
      let remaining = entriesTry;
      while (remaining.length) {
        try {
          const hit = await readFirstMatchingZipEntry(coverArchivePath, remaining, { skipCorrupt: true });
          if (!hit) break;
          const out = await acceptBuffer(hit.buffer);
          if (out) return out;
          const hitLow = hit.entryName.toLowerCase();
          const hitIdx = remaining.findIndex((c) => {
            const low = String(c || '').replace(/\\/g, '/').toLowerCase();
            return hitLow === low || hitLow.endsWith(`/${low}`);
          });
          remaining = hitIdx >= 0 ? remaining.slice(hitIdx + 1) : [];
        } catch {
          // Archive access and resource failures must not become negative cache hits.
          return null;
        }
      }
    } else {
      for (const entryName of entriesTry) {
        try {
          const buf = await readArchiveEntryBuffer(coverArchivePath, entryName, { listFallback: false });
          const out = await acceptBuffer(buf);
          if (out) return out;
        } catch (err) {
          if (isTransientSidecarError(err)) transient = true;
        }
      }
    }
    if (transient) return null;
  }
  setSidecarCoverCache(cacheKey, null);
  return null;
}

function normalizeZipPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

async function resolveImagesArchivePathAsync(libraryRoot, archiveName) {
  const root = path.resolve(libraryRoot);
  const norm = await resolveLibraryArchiveRelPathAsync(root, archiveName);
  if (!norm.trim() || norm.includes('..')) return null;
  return resolveSidecarArchivePathAsync(root, 'images', norm);
}

async function listFlibustaIllustrationsInArchive(archivePath, libId) {
  if (!archivePath) return [];
  const id = String(libId || '').trim();
  if (!id) return [];
  const prefixA = `${id}/`;
  let files = [];
  try {
    files = await listArchiveFiles(archivePath);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const norm = normalizeZipPath(f.path);
    if (norm.startsWith(prefixA)) {
      const rest = norm.slice(prefixA.length);
      if (!rest || rest.includes('/')) continue;
      const dotIdx = rest.lastIndexOf('.');
      const stem = dotIdx > 0 ? rest.slice(0, dotIdx) : rest;
      if (!/^\d+$/.test(stem)) continue;
      const idx = Number(stem);
      if (Number.isFinite(idx)) {
        out.push({ index: idx, pathInZip: norm });
      }
    }
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

/**
 * Список иллюстраций: пути внутри images/{archive}.zip|.7z вида {libId}/0, {libId}/1, …
 */
export async function listFlibustaIllustrations(libraryRoot, archiveName, libId) {
  const archivePath = await resolveImagesArchivePathAsync(libraryRoot, archiveName);
  return listFlibustaIllustrationsInArchive(archivePath, libId);
}

/**
 * Первый непустой список иллюстраций по ключам из {@link coverPrimaryKeysForBook} (как FLibrary: префикс папки = fb2 base / lib id).
 */
export async function listFlibustaIllustrationsForBook(libraryRoot, book) {
  const archivePath = await resolveImagesArchivePathAsync(libraryRoot, book.archiveName);
  if (!archivePath) return [];
  const keys = coverPrimaryKeysForBook(book);
  for (const k of keys) {
    const list = await listFlibustaIllustrationsInArchive(archivePath, k);
    if (list.length) return list;
  }
  return [];
}

/**
 * Чтение иллюстрации с перебором ключей (индекс относится к первой подошедшей папке в архиве).
 */
export async function readFlibustaIllustrationForBook(libraryRoot, book, index) {
  const idx = Number(index);
  if (!Number.isFinite(idx)) return null;
  const archivePath = await resolveImagesArchivePathAsync(libraryRoot, book.archiveName);
  if (!archivePath) return null;
  for (const k of coverPrimaryKeysForBook(book)) {
    const list = await listFlibustaIllustrationsInArchive(archivePath, k);
    const item = list.find((x) => x.index === idx);
    if (!item) continue;
    try {
      const buf = await readArchiveEntryBuffer(archivePath, item.pathInZip, { listFallback: false });
      const img = await normalizeSidecarImageBuffer(buf);
      if (img?.data?.length) return img;
    } catch {
      /* try next key */
    }
  }
  return null;
}

export async function readFlibustaIllustration(libraryRoot, archiveName, libId, index) {
  const archivePath = await resolveImagesArchivePathAsync(libraryRoot, archiveName);
  if (!archivePath) return null;
  const list = await listFlibustaIllustrationsInArchive(archivePath, libId);
  const item = list.find((x) => x.index === Number(index));
  if (!item) return null;
  try {
    const buf = await readArchiveEntryBuffer(archivePath, item.pathInZip, { listFallback: false });
    return await normalizeSidecarImageBuffer(buf);
  } catch {
    return null;
  }
}

function escapeXmlIdAttr(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

function collectFictionImageRefIds(xml) {
  const ids = [];
  const re = /<image\b[^>]*>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const tag = m[0];
    const hm =
      tag.match(/\bl:href\s*=\s*(["'])([^"']*)\1/i) ||
      tag.match(/\bxlink:href\s*=\s*(["'])([^"']*)\1/i) ||
      tag.match(/\bhref\s*=\s*(["'])([^"']*)\1/i);
    if (!hm) continue;
    const ref = String(hm[2] || '').trim();
    if (!ref.startsWith('#')) continue;
    const id = ref.slice(1).trim();
    if (id) ids.push(id);
  }
  return ids;
}

function orderedUniqueStrings(ids) {
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function binaryPayloadSufficient(xml, binaryId) {
  const re = new RegExp(
    `<binary\\b[^>]*\\bid\\s*=\\s*(["'])${escapeRegExp(binaryId)}\\1[^>]*>([\\s\\S]*?)<\\/binary>`,
    'i'
  );
  const m = xml.match(re);
  if (!m) return false;
  const inner = m[2].replace(/\s/g, '');
  if (inner.length < 48) return false;
  try {
    const buf = Buffer.from(inner, 'base64');
    return buf.length >= 16;
  } catch {
    return false;
  }
}

function binaryBlockRegExp(binaryId) {
  return new RegExp(
    `(<binary\\b[^>]*\\bid\\s*=\\s*(["'])${escapeRegExp(binaryId)}\\2[^>]*>)([\\s\\S]*?)(<\\/binary>)`,
    'i'
  );
}

function hasBinaryBlock(xml, binaryId) {
  return binaryBlockRegExp(binaryId).test(xml);
}

function binaryBlockXml(binaryId, contentType, dataBuffer) {
  const ct = String(contentType || 'image/jpeg').trim() || 'image/jpeg';
  return `<binary id="${escapeXmlIdAttr(binaryId)}" content-type="${escapeXmlIdAttr(ct)}">${dataBuffer.toString('base64')}</binary>\n`;
}

function injectOrReplaceBinaryBlock(xml, binaryId, contentType, dataBuffer) {
  const re = binaryBlockRegExp(binaryId);
  if (re.test(xml)) {
    return xml.replace(re, `$1${dataBuffer.toString('base64')}$4`);
  }
  const insert = binaryBlockXml(binaryId, contentType, dataBuffer);
  return xml.replace(/<\/FictionBook\s*>/i, (close) => insert + close);
}

function ensureXmlUtf8EncodingDeclaration(xml) {
  if (!/<\?xml/i.test(xml)) {
    return `<?xml version="1.0" encoding="utf-8"?>\n${xml}`;
  }
  return xml.replace(/<\?xml\b[^?]*\?>/i, (decl) => {
    if (/encoding\s*=/i.test(decl)) {
      return decl.replace(/encoding\s*=\s*["'][^"']*["']/i, 'encoding="utf-8"');
    }
    return decl.replace(/\?>/, ' encoding="utf-8"?>');
  });
}

/** Подпись sidecar-архивов книги (размер + mtime covers/images) для ключа кэша собранного FB2. */
export async function fb2SidecarMergeSignature(libraryRoot, book) {
  const root = path.resolve(String(libraryRoot || '').trim());
  const rel = book?.archiveName ? await resolveLibraryArchiveRelPathAsync(root, book.archiveName) : '';
  const parts = [];
  for (const subdir of ['images', 'covers']) {
    try {
      const sidecarPath = await resolveSidecarArchivePathAsync(root, subdir, rel);
      const stat = sidecarPath ? await fs.promises.stat(sidecarPath) : null;
      if (stat) parts.push(`${subdir}:${stat.size}:${Math.floor(stat.mtimeMs)}`);
      else parts.push(`${subdir}:-`);
    } catch {
      parts.push(`${subdir}:-`);
    }
  }
  return parts;
}

/**
 * Встраивает обложку из covers/*.zip и иллюстрации из images/*.zip в FB2 (как при сборке в FLibrary).
 * Порядок: сначала обложка по &lt;coverpage&gt;, затем по порядку уникальных l:href у &lt;image&gt; — файлы .../0, .../1 из sidecar.
 */
export async function mergeSidecarBinariesIntoFb2Xml(xml, book, libraryRoot) {
  let out = String(xml || '');
  if (!out.trim()) return out;
  const root = String(libraryRoot || '').trim();
  if (!root || !book.archiveName) return out;

  const primaryKeys = coverPrimaryKeysForBook(book);
  if (!primaryKeys.length) return out;

  const coverPage = out.match(/<coverpage[^>]*>([\s\S]*?)<\/coverpage>/i);
  if (coverPage) {
    const im = coverPage[1].match(
      /<image\b[^>]*\b(?:l:href|xlink:href|href)\s*=\s*(['"])([^'"]+)\1/i
    );
    if (im) {
      const cid = String(im[2] || '').trim().replace(/^#/, '');
      if (cid && !binaryPayloadSufficient(out, cid)) {
        const cov = await readFlibustaCover(root, book.archiveName, book);
        if (cov?.data?.length) {
          out = injectOrReplaceBinaryBlock(out, cid, cov.contentType, cov.data);
        }
      }
    }
  }

  const refIds = orderedUniqueStrings(collectFictionImageRefIds(out));
  let illList = [];
  for (const k of primaryKeys) {
    illList = await listFlibustaIllustrations(root, book.archiveName, k);
    if (illList.length) break;
  }
  const archRel = await resolveLibraryArchiveRelPathAsync(path.resolve(root), book.archiveName);
  const imagesArchivePath = await resolveSidecarArchivePathAsync(path.resolve(root), 'images', archRel);
  // Вставка картинки не влияет на другие id, поэтому «нужна ли картинка» считаем один раз по исходному xml.
  const neededIds = refIds.filter((bid) => !binaryPayloadSufficient(out, bid));

  // Картинки читаются и перекодируются с опережением (окно), результат потребляется строго по порядку:
  // i-я нужная ссылка получает первую успешно прочитанную иллюстрацию, битые пропускаются, как раньше.
  const loads = new Map();
  const load = (i) => {
    if (!loads.has(i)) {
      loads.set(i, (async () => {
        try {
          const buf = await readArchiveEntryBuffer(imagesArchivePath, illList[i].pathInZip);
          const normalized = await normalizeSidecarImageBuffer(buf);
          return normalized?.data?.length ? normalized : null;
        } catch {
          return null;
        }
      })());
    }
    return loads.get(i);
  };
  const lookahead = Math.max(4, getJxlWorkerLimit() * 2);
  const items = [];
  let illPos = 0;
  for (const bid of neededIds) {
    while (illPos < illList.length && imagesArchivePath) {
      const idx = illPos++;
      const want = Math.min(illList.length, idx + Math.min(lookahead, neededIds.length - items.length));
      for (let j = idx; j < want; j++) load(j);
      const normalized = await load(idx);
      loads.delete(idx);
      if (!normalized) continue;
      items.push({ id: bid, ...normalized });
      break;
    }
  }
  if (items.length) {
    const existing = items.filter((it) => hasBinaryBlock(out, it.id));
    const fresh = items.filter((it) => !existing.includes(it));
    for (const it of existing) out = injectOrReplaceBinaryBlock(out, it.id, it.contentType, it.data);
    if (fresh.length) {
      // Одна вставка перед </FictionBook> вместо regexp по растущему xml на каждую картинку.
      const tail = fresh.map((it) => binaryBlockXml(it.id, it.contentType, it.data)).join('');
      out = out.replace(/<\/FictionBook\s*>/i, (close) => tail + close);
    }
  }

  return ensureXmlUtf8EncodingDeclaration(out);
}

export function md5Hex(s) {
  return crypto.createHash('md5').update(String(s), 'utf8').digest('hex');
}

function isMd5Key32(s) {
  return /^[a-f0-9]{32}$/i.test(String(s || '').trim());
}

/** Варианты ключа автора как у зеркал lib.rus.ec (MD5 UTF-8 / lower / windows-1251). */
export function flibustaAuthorKeyCandidates(authorName) {
  const raw = String(authorName || '').trim();
  if (!raw) return [];
  const out = [];
  const push = (h) => {
    if (h && !out.includes(h)) out.push(h);
  };
  /**
   * Точное совпадение с FLibrary `AuthorAnnotationController::Find`:
   * `split(' ', SkipEmptyParts).join(' ').toLower().simplified()` → MD5 UTF-8.
   * Важно: разделитель только ASCII U+0020 (не \t и не общий \s).
   */
  const qtNormalized = raw
    .split(' ')
    .filter((p) => p.length > 0)
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  push(md5Hex(qtNormalized));
  /** heimdallr/books — более мягкий вариант (любые пробельные символы) */
  const flibraryKey = raw
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  push(md5Hex(flibraryKey));
  const commaParts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (commaParts.length) {
    const commaSpaced = commaParts.join(' ');
    push(md5Hex(commaSpaced));
    push(md5Hex(commaSpaced.toLowerCase()));
    if (commaParts.length >= 2) {
      const reversedComma = [...commaParts.slice(1), commaParts[0]].join(' ');
      push(md5Hex(reversedComma));
      push(md5Hex(reversedComma.toLowerCase()));
    }
    try {
      push(crypto.createHash('md5').update(iconv.encode(commaSpaced, 'windows-1251')).digest('hex'));
    } catch {
      /* ignore */
    }
  }
  push(md5Hex(raw));
  push(md5Hex(raw.toLowerCase()));
  const collapsed = raw.replace(/\s+/g, ' ');
  if (collapsed !== raw) push(md5Hex(collapsed));
  const words = raw.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    push(md5Hex([...words].reverse().join(' ')));
  }
  try {
    push(crypto.createHash('md5').update(iconv.encode(raw, 'windows-1251')).digest('hex'));
  } catch {
    /* ignore */
  }
  return out;
}

/**
 * Портрет по имени автора: MD5-кандидаты + только запись из индекса sidecar (без обхода архивов).
 */
export async function readFlibustaAuthorPortraitForAuthorName(authorName, libraryRoot) {
  const cacheKey = `${authorName}|${libraryRoot}`;
  const cached = _authorPortraitCache.get(cacheKey);
  if (cached !== undefined) return cached;
  for (const key of flibustaAuthorKeyCandidates(authorName)) {
    const pic = await readFlibustaAuthorPortraitBuffer(String(key).toLowerCase(), libraryRoot);
    if (pic?.data?.length) {
      _authorPortraitCache.set(cacheKey, pic);
      return pic;
    }
  }
  _authorPortraitCache.set(cacheKey, null);
  return null;
}

export function syncAllSourcesFlibustaFlag() {
  flibustaLayoutDetectCache.clear();
  for (const s of getSources()) {
    if (!s.path) continue;
    if (s.type === 'inpx' || s.type === 'metabib') {
      const root = path.dirname(path.resolve(String(s.path)));
      updateSourceFlibustaSidecar(s.id, detectFlibustaSidecarLayout(root));
    } else if (s.type === 'folder') {
      const root = path.resolve(String(s.path));
      updateSourceFlibustaSidecar(s.id, detectFlibustaSidecarLayout(root));
    }
  }
}

/** Корень библиотеки с sidecar для книги (INPX или folder при flibusta_sidecar). */
export function getSidecarRootForBook(book) {
  if (!book?.sourceId) return null;
  const src = getSourceById(book.sourceId);
  if (!src?.path || !Number(src.flibustaSidecar)) return null;
  if (src.type === 'inpx' || src.type === 'metabib') return path.dirname(path.resolve(String(src.path)));
  if (src.type === 'folder') return path.resolve(String(src.path));
  return null;
}

export async function readFlibustaAuthorPortraitBuffer(authorKey, libraryRoot) {
  const root = String(libraryRoot || '').trim();
  if (!root) return null;
  const key = String(authorKey || '').toLowerCase().trim();
  if (!isMd5Key32(key)) return null;

  const row = getFlibustaAuthorPortrait(key);
  if (!row?.zip_name || !row?.entry_path) return null;
  const zipPath = path.join(root, AUTHOR_PICTURES_DIR, row.zip_name);
  if (!fs.existsSync(zipPath)) return null;
  try {
    const buf = await readArchiveEntryBuffer(zipPath, row.entry_path.replace(/\\/g, '/'), { listFallback: false });
    if (buf?.length) return await normalizeSidecarImageBuffer(buf);
  } catch {
    /* нет в архиве или битый zip — после индексации путь должен совпадать */
  }
  return null;
}

function parseReviewEntryName(name) {
  const n = String(name || '').replace(/\\/g, '/');
  const hash = n.indexOf('#');
  if (hash < 0) return null;
  const archivePart = n.slice(0, hash).trim();
  const filePart = n.slice(hash + 1).trim();
  if (!archivePart || !filePart || !filePart.toLowerCase().endsWith('.fb2')) return null;
  const fileName = filePart.replace(/\.fb2$/i, '');
  return { archiveName: archivePart, fileName };
}

function createSidecarYield() {
  let n = 0;
  return async () => {
    n += 1;
    if (n % 24 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
}

function runSidecarReport(onProgress, msg) {
  if (typeof onProgress === 'function') {
    try {
      onProgress(msg);
    } catch {
      /* ignore */
    }
  }
  if (msg) console.log(`[sidecar] ${msg}`);
}

/**
 * Прединдекс указателей на отзывы: только листинг шардов etc/reviews, без чтения JSON.
 */
export async function buildBookReviewPointersForSource(libraryRoot, sourceId, onProgress) {
  const root = path.resolve(String(libraryRoot || '').trim());
  const revDir = path.join(root, REVIEWS_DIR);
  if (!fs.existsSync(revDir)) {
    await replaceBookReviewPointersForSource(sourceId, []);
    runSidecarReport(onProgress, 'Sidecar: etc/reviews отсутствует — указатели отзывов очищены');
    return;
  }
  const shards = fs
    .readdirSync(revDir)
    .filter((f) => /\.(zip|7z)$/i.test(f) && f.toLowerCase() !== 'additional.zip');
  shards.sort();
  const map = new Map();
  for (let si = 0; si < shards.length; si++) {
    const shard = shards[si];
    if (si % 2 === 1) {
      await new Promise((r) => setImmediate(r));
    }
    runSidecarReport(onProgress, `Sidecar: отзывы — листинг шарда ${si + 1}/${shards.length}: ${shard}`);
    const ap = path.join(revDir, shard);
    let entries = [];
    try {
      entries = await listArchiveFiles(ap);
    } catch {
      continue;
    }
    let tick = 0;
    for (const e of entries) {
      tick += 1;
      if (tick % 400 === 0) {
        await new Promise((r) => setImmediate(r));
      }
      const parsed = parseReviewEntryName(e.path);
      if (!parsed) continue;
      const k = `${normSidecarArchiveKey(parsed.archiveName)}#${normSidecarArchiveKey(parsed.fileName)}`;
      if (map.has(k)) continue;
      map.set(k, {
        reviewShard: shard,
        entryKey: String(e.path || '').replace(/\\/g, '/')
      });
    }
  }
  const books = getBookRowsForReviewPointerBuild(sourceId);
  const out = [];
  const MATCH_YIELD_EVERY = 12_000;
  for (let bi = 0; bi < books.length; bi++) {
    const b = books[bi];
    if (bi > 0 && bi % MATCH_YIELD_EVERY === 0) {
      runSidecarReport(
        onProgress,
        `Sidecar: отзывы — сопоставление с каталогом ${bi}/${books.length}…`
      );
      await new Promise((r) => setImmediate(r));
    }
    const k = `${normSidecarArchiveKey(b.archiveName)}#${normReviewFileStem(b.fileName)}`;
    const hit = map.get(k);
    if (hit) {
      out.push({ bookId: b.id, reviewShard: hit.reviewShard, entryKey: hit.entryKey });
    }
  }
  await replaceBookReviewPointersForSource(sourceId, out);
  runSidecarReport(
    onProgress,
    `Sidecar: указатели отзывов — ${out.length} книг (кандидатов с архивом/файлом: ${books.length})`
  );
}

/**
 * После индексации INPX/folder: пометить источник, при полной переиндексации — указатели отзывов и справочник авторов.
 * При rebuildAuxiliary=true (полная переиндексация) sidecar всегда пересобирается целиком — без пропусков по fingerprint.
 * onProgress — строка для UI (indexState.currentArchive) и логов.
 */
export async function refreshFlibustaSidecarForSource(
  sourceId,
  libraryRoot,
  { rebuildAuxiliary = true, onProgress = null } = {}
) {
  clearSidecarCoverCache();
  clearFsProbeCache();
  _authorPortraitCache.clear();
  _authorBioCache.clear();
  const root = path.resolve(libraryRoot);
  const has = detectFlibustaSidecarLayout(root);
  updateSourceFlibustaSidecar(sourceId, has);

  if (!has) {
    runSidecarReport(
      onProgress,
      'Sidecar: нет доп. контента (covers и/или images, etc/reviews, etc/authors, etc/authors/pictures, etc/annotations.7z) — не подключается'
    );
    try {
      setMeta(`flibusta_sidecar_fp_${sourceId}`, '');
    } catch {
      /* optional */
    }
    return;
  }
  const fingerprint = buildSidecarFingerprint(root);
  const fpMetaKey = `flibusta_sidecar_fp_${sourceId}`;
  if (!rebuildAuxiliary) {
    runSidecarReport(
      onProgress,
      'Sidecar: инкремент — полная пересборка указателей отзывов отложена (нужна полная переиндексация)'
    );
    const authorCnt =
      db.prepare('SELECT COUNT(*) AS c FROM flibusta_author_shard WHERE source_id = ?').get(sourceId)?.c ?? 0;
    if (hasAuthorSidecar(root) && authorCnt === 0) {
      runSidecarReport(
        onProgress,
        'Sidecar: справочник биографий пуст — обход etc/authors (инкремент после добавления папки)'
      );
      await buildAuthorSidecarIndex(root, sourceId, onProgress);
    }
    return;
  }

  if (hasReviewSidecar(root)) {
    await buildBookReviewPointersForSource(root, sourceId, onProgress);
  } else {
    await replaceBookReviewPointersForSource(sourceId, []);
    runSidecarReport(onProgress, 'Sidecar: etc/reviews без шардов — указатели отзывов очищены');
  }

  if (hasAuthorSidecar(root)) {
    await buildAuthorSidecarIndex(root, sourceId, onProgress);
    runSidecarReport(onProgress, 'Sidecar: справочник авторов/портретов обновлён');
  } else {
    await replaceFlibustaAuthorShardsForSource(sourceId, []);
    runSidecarReport(onProgress, 'Sidecar: etc/authors отсутствует — указатели биографий очищены');
  }
  try {
    setMeta(fpMetaKey, fingerprint);
  } catch {
    /* optional */
  }
}

function buildSidecarFingerprint(rootPath) {
  const root = path.resolve(String(rootPath || '').trim());
  if (!root || !fs.existsSync(root)) return '';
  const pack = [];
  const fileSig = (abs, relName) => {
    try {
      if (!fs.existsSync(abs)) return;
      const st = fs.statSync(abs);
      if (!st.isFile()) return;
      pack.push(`${relName}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch {
      /* ignore */
    }
  };
  const listArchiveSigs = (absDir, relPrefix) => {
    try {
      if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return;
      const rows = fs
        .readdirSync(absDir)
        .filter((f) => /\.(zip|7z)$/i.test(f))
        .sort((a, b) => a.localeCompare(b));
      for (const name of rows) {
        fileSig(path.join(absDir, name), `${relPrefix}/${name}`);
      }
    } catch {
      /* ignore */
    }
  };
  listArchiveSigs(path.join(root, REVIEWS_DIR), REVIEWS_DIR.replace(/\\/g, '/'));
  listArchiveSigs(path.join(root, AUTHORS_DIR), AUTHORS_DIR.replace(/\\/g, '/'));
  listArchiveSigs(path.join(root, AUTHOR_PICTURES_DIR), AUTHOR_PICTURES_DIR.replace(/\\/g, '/'));
  fileSig(path.join(root, ANNOTATIONS_REL), ANNOTATIONS_REL.replace(/\\/g, '/'));
  if (!pack.length) return '';
  return crypto.createHash('sha1').update(pack.join('|')).digest('hex');
}

function escapeHtmlPlain(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Раскладка FLibrary: JSON-массив объектов с полями time / name / text (и варианты). */
function flibraryReviewsJsonToHtml(doc) {
  const arr = Array.isArray(doc) ? doc : [];
  if (!arr.length) return '';
  const blocks = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name ?? item.reviewer ?? item.Reviewer ?? '').trim();
    const text = String(item.text ?? item.body ?? item.Text ?? '').trim();
    const time = String(item.time ?? item.date ?? item.Time ?? '').trim();
    const bodyHtml = text ? sanitizeRichAnnotationHtml(text) : '';
    blocks.push(
      `<div class="flib-review-item"><p class="flib-review-meta"><strong>${escapeHtmlPlain(name)}</strong>${time ? ` <span class="muted">${escapeHtmlPlain(time)}</span>` : ''}</p>${bodyHtml ? `<div class="flib-review-text">${bodyHtml}</div>` : ''}</div>`
    );
  }
  return blocks.length ? `<div class="flib-reviews">${blocks.join('')}</div>` : '';
}

function reviewArchiveRawToHtml(raw) {
  const t = String(raw || '').trim();
  if (!t) return '';
  if (t.startsWith('[') || t.startsWith('{')) {
    try {
      const doc = JSON.parse(t);
      const html = flibraryReviewsJsonToHtml(Array.isArray(doc) ? doc : []);
      if (html) return html;
    } catch {
      /* не JSON */
    }
  }
  return sanitizeRichAnnotationHtml(t);
}

function normSidecarArchiveKey(s) {
  return String(s || '')
    .replace(/\\/g, '/')
    .trim()
    .toLowerCase();
}

/** Stem файла как в записи `архив#имя.fb2` внутри шарда отзывов. */
function normReviewFileStem(s) {
  return normSidecarArchiveKey(String(s || '').replace(/\.fb2$/i, ''));
}

async function readReviewFromShard(root, reviewShard, entryKey) {
  const ap = path.join(root, REVIEWS_DIR, String(reviewShard));
  if (!fs.existsSync(ap)) return '';
  try {
    const buf = await readArchiveEntryBuffer(ap, String(entryKey).replace(/\\/g, '/'));
    return reviewArchiveRawToHtml(buf.toString('utf8'));
  } catch {
    return '';
  }
}

/**
 * Отзыв: legacy body в БД и/или указатель (shard + entry), заполняемые при индексации sidecar.
 */
export async function readFlibustaBookReviewHtml(book, libraryRoot) {
  const rec = getBookReviewRecord(book?.id);
  if (rec?.body && String(rec.body).trim()) {
    return reviewArchiveRawToHtml(String(rec.body));
  }
  const root = path.resolve(String(libraryRoot || '').trim());
  if (rec?.review_shard && rec?.entry_key) {
    const html = await readReviewFromShard(root, rec.review_shard, rec.entry_key);
    if (html) return html;
  }
  return '';
}

/**
 * Биография автора из etc/authors/{shard}.7z по индексу (список имён при полной индексации).
 */
function getFlibustaAuthorShardRowPreferGlobal(authorKeyLower, sourceId) {
  if (sourceId != null && sourceId !== '') {
    const scoped = getFlibustaAuthorShardRow(authorKeyLower, sourceId);
    if (scoped?.shard_name && scoped.entry_path) return scoped;
  }
  return db
    .prepare(
      `SELECT shard_name, entry_path FROM flibusta_author_shard WHERE author_key = ? COLLATE NOCASE LIMIT 1`
    )
    .get(authorKeyLower);
}

export async function readFlibustaAuthorBioHtml(authorName, libraryRoot, sourceId) {
  const cacheKey = `${authorName}|${libraryRoot}|${sourceId ?? ''}`;
  const cached = _authorBioCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const root = path.resolve(String(libraryRoot || '').trim());
  if (!root) {
    _authorBioCache.set(cacheKey, '');
    return '';
  }
  for (const key of flibustaAuthorKeyCandidates(authorName)) {
    const k = key.toLowerCase();
    const row = getFlibustaAuthorShardRowPreferGlobal(k, sourceId);
    if (!row?.shard_name || !row.entry_path) continue;
    const ap = path.join(root, AUTHORS_DIR, row.shard_name);
    if (!fs.existsSync(ap)) continue;
    try {
      const buf = await readArchiveEntryBuffer(ap, String(row.entry_path).replace(/\\/g, '/'), { listFallback: false });
      let raw = buf.toString('utf8').trim();
      if (!raw.length && buf.length) {
        try {
          raw = iconv.decode(buf, 'windows-1251').trim();
        } catch {
          /* skip */
        }
      }
      const body = sanitizeRichAnnotationHtml(raw);
      if (body) {
        _authorBioCache.set(cacheKey, body);
        return body;
      }
    } catch {
      /* skip */
    }
  }
  _authorBioCache.set(cacheKey, '');
  return '';
}

function authorShardBioPathScore(p) {
  const pl = String(p || '').toLowerCase();
  if (/\.(html?|xhtml)$/.test(pl)) return 0;
  if (/\.(htm|xml|txt|fb2)$/i.test(pl)) return 1;
  return 2;
}

function pickAuthorShardEntryPath(paths) {
  if (!paths?.length) return null;
  return [...paths].sort((a, b) => {
    const d = authorShardBioPathScore(a) - authorShardBioPathScore(b);
    if (d !== 0) return d;
    return String(a).localeCompare(String(b));
  })[0];
}

async function buildAuthorSidecarIndex(libraryRoot, sourceId, onProgress) {
  const yieldTick = createSidecarYield();
  const authDir = path.join(libraryRoot, AUTHORS_DIR);
  if (!fs.existsSync(authDir)) {
    await replaceFlibustaAuthorShardsForSource(sourceId, []);
    runSidecarReport(onProgress, 'Sidecar: папка etc/authors отсутствует');
    return;
  }
  const byAuthor = new Map();
  const shards = fs.readdirSync(authDir).filter((x) => /\.(zip|7z)$/i.test(x));
  for (let si = 0; si < shards.length; si++) {
    const sh = shards[si];
    runSidecarReport(onProgress, `Sidecar: авторы — список ${si + 1}/${shards.length}: ${sh}`);
    await new Promise((resolve) => setImmediate(resolve));
    const ap = path.join(authDir, sh);
    let entries = [];
    try {
      entries = await listArchiveFiles(ap);
    } catch {
      continue;
    }
    let ei = 0;
    const pathsByKey = new Map();
    for (const e of entries) {
      await yieldTick();
      const norm = normalizeZipPath(e.path);
      const parts = norm.split('/').filter(Boolean);
      let authorKey = null;
      if (parts.length >= 2 && isMd5Key32(parts[0])) {
        authorKey = parts[0].toLowerCase();
      } else {
        const base = path.basename(norm);
        const stem = base.replace(/\.[^/.]+$/, '');
        if (isMd5Key32(stem)) authorKey = stem.toLowerCase();
      }
      if (!authorKey) continue;
      if (!pathsByKey.has(authorKey)) pathsByKey.set(authorKey, []);
      pathsByKey.get(authorKey).push(norm);
    }
    for (const [authorKey, paths] of pathsByKey) {
      if (byAuthor.has(authorKey)) continue;
      const entryPath = pickAuthorShardEntryPath(paths);
      if (!entryPath) continue;
      byAuthor.set(authorKey, { authorKey, shardName: sh, entryPath });
      ei += 1;
      if (ei % 800 === 0) {
        runSidecarReport(onProgress, `Sidecar: авторы ${sh}… ~${ei} ключей`);
      }
    }
  }
  runSidecarReport(
    onProgress,
    `Sidecar: запись указателей авторов в БД (~${byAuthor.size} строк, батчами)…`
  );
  await replaceFlibustaAuthorShardsForSource(sourceId, [...byAuthor.values()]);

  const picDir = path.join(libraryRoot, AUTHOR_PICTURES_DIR);
  if (!fs.existsSync(picDir)) {
    runSidecarReport(onProgress, 'Sidecar: портреты — папка etc/authors/pictures отсутствует');
    return;
  }
  const zips = fs.readdirSync(picDir).filter((x) => /\.(zip|7z)$/i.test(x));
  if (!zips.length) {
    runSidecarReport(onProgress, 'Sidecar: в etc/authors/pictures нет архивов — портреты не индексируются');
    return;
  }
  for (let pi = 0; pi < zips.length; pi++) {
    const z = zips[pi];
    runSidecarReport(
      onProgress,
      `Sidecar: портреты авторов ${pi + 1}/${zips.length} — ${z} (обход zip/7z)`
    );
    await new Promise((resolve) => setImmediate(resolve));
    const zp = path.join(picDir, z);
    let files = [];
    try {
      files = await listArchiveFiles(zp);
    } catch {
      continue;
    }
    let fi = 0;
    for (const file of files) {
      await yieldTick();
      const norm = normalizeZipPath(file.path);
      const slash = norm.indexOf('/');
      let key = null;
      if (slash >= 0) {
        key = norm.slice(0, slash).toLowerCase();
      } else {
        const stem = path.basename(norm).replace(/\.[^/.]+$/, '').toLowerCase();
        if (isMd5Key32(stem)) key = stem;
      }
      if (!key || !isMd5Key32(key)) continue;
      upsertFlibustaAuthorPortrait(key, z, norm);
      fi += 1;
      if (fi % 2000 === 0) {
        runSidecarReport(onProgress, `Sidecar: портреты ${z}… ~${fi} путей`);
      }
    }
  }
}

/**
 * Портрет и наличие био в sidecar (текст био — readFlibustaAuthorBioHtml при открытии).
 * @param {number|null} sourceId — источник INPX; без него ищется первая запись shard по ключу автора.
 */
export function resolveFlibustaAuthorExtras(authorName, sourceId = null) {
  for (const key of flibustaAuthorKeyCandidates(authorName)) {
    const k = key.toLowerCase();
    const pic = getFlibustaAuthorPortrait(k);
    const shardRow = getFlibustaAuthorShardRowPreferGlobal(k, sourceId);
    if (pic || shardRow) return { authorKey: k, bioHtml: '', portrait: pic };
  }
  return { authorKey: '', bioHtml: '', portrait: null };
}
