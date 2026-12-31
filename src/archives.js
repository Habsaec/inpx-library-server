import { SizedCache } from './services/sized-cache.js';
import { cacheRegistry, resolveRamCacheBudget } from './services/cache-registry.js';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import zlib from 'node:zlib';
import unzipper from 'unzipper';
import {
  isSevenZipPath,
  listSevenZipEntries,
  readSevenZipEntry,
  testSevenZipArchive,
} from './seven-zip.js';
import { config } from './config.js';
import { ARCHIVE_MAX_ENTRY_BYTES } from './constants.js';
import { isServerBusyError } from './services/heavy-task-limiter.js';
import { parseEnvTimeoutMs, promiseWithTimeout } from './utils/async-timeout.js';
import { statSyncCached, invalidateFsProbe, clearFsProbeCache } from './utils/fs-probe.js';

export const MAX_ARCHIVE_ENTRY_SIZE = ARCHIVE_MAX_ENTRY_BYTES;
export const ARCHIVE_ENTRY_TOO_LARGE = 'ARCHIVE_ENTRY_TOO_LARGE';
export const ARCHIVE_READ_TIMEOUT = 'ARCHIVE_READ_TIMEOUT';
const ZIP_OPEN_MS = parseEnvTimeoutMs('ARCHIVE_ZIP_OPEN_TIMEOUT_MS', 120_000);
const ZIP_DIRECTORY_CACHE_TTL_MS = 120_000;
const ZIP_DIRECTORY_CACHE_MAX = 24;
const ARCHIVE_FINGERPRINT_STAT_TTL_MS = 3_000;
const SEVEN_ZIP_LIST_CACHE_TTL_MS = parseEnvTimeoutMs('SEVEN_ZIP_LIST_CACHE_TTL_MS', 120_000);
const SEVEN_ZIP_LIST_CACHE_MAX = Math.max(
  16,
  Number.parseInt(String(process.env.SEVEN_ZIP_LIST_CACHE_MAX || ''), 10) || 48
);

/**
 * Методы сжатия ZIP, которые распаковывает unzipper (0 = Store, 8 = Deflate).
 * Остальные (PPMd = 98, LZMA = 14, bzip2 = 12, zstd = 93) — через 7z: например,
 * сжатые сборки Flibusta + Librusec (96 ГБ) упакованы PPMd.
 */
const UNZIPPER_METHODS = new Set([0, 8]);

export function zipEntryNeedsSevenZip(entry) {
  const method = Number(entry?.compressionMethod);
  return Number.isFinite(method) && !UNZIPPER_METHODS.has(method);
}

export function archiveEntryTooLargeError(maxBytes) {
  const error = new Error(
    `Book file too large: >${(maxBytes / (1024 * 1024)).toFixed(1)} MB (decompressed while reading)`
  );
  error.code = ARCHIVE_ENTRY_TOO_LARGE;
  return error;
}

/**
 * Wraps a readable stream with a real-time byte limit. Exceeding `maxBytes` destroys the
 * source stream (and any `extraStreams`, e.g. the backing ZIP fs.ReadStream) and emits
 * `ARCHIVE_ENTRY_TOO_LARGE`. Destroying the returned stream also tears down all sources.
 */
export function createByteLimitStream(sourceStream, maxBytes = MAX_ARCHIVE_ENTRY_SIZE, { extraStreams = [] } = {}) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : MAX_ARCHIVE_ENTRY_SIZE;
  let total = 0;
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const s of [sourceStream, ...extraStreams]) {
      if (s && typeof s.destroy === 'function' && !s.destroyed) {
        try { s.destroy(); } catch { /* ignore */ }
      }
    }
  };

  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > limit) {
        const err = archiveEntryTooLargeError(limit);
        cleanup();
        callback(err);
        return;
      }
      callback(null, chunk);
    },
    destroy(err, callback) {
      cleanup();
      callback(err);
    }
  });

  const onSourceError = (err) => {
    cleanup();
    if (!limiter.destroyed) limiter.destroy(err);
  };
  sourceStream.on('error', onSourceError);
  for (const s of extraStreams) {
    if (s && s !== sourceStream && typeof s.on === 'function') {
      s.on('error', onSourceError);
    }
  }
  limiter.on('close', cleanup);
  sourceStream.pipe(limiter);
  return limiter;
}

function archiveReadTimeoutError(label, timeoutMs) {
  const error = new Error(`${label}: таймаут ${Math.round(timeoutMs / 1000)} с`);
  error.code = ARCHIVE_READ_TIMEOUT;
  return error;
}

/** Errors that must not be reclassified as a missing archive entry. */
export function isTransientArchiveError(error) {
  if (!error) return false;
  if (isServerBusyError(error)) return true;
  if (error.code === ARCHIVE_ENTRY_TOO_LARGE || error.code === ARCHIVE_READ_TIMEOUT) return true;
  const message = String(error.message || '');
  return /\b(?:timed out|timeout after)\b/i.test(message)
    || /таймаут(?:\s+(?:извлечения|команды|распаковки)|\s+\d+)/i.test(message)
    || /too large\s*[:(>]/i.test(message)
    || /queue is full|waited too long/i.test(message);
}

/**
 * Decompress one ZIP entry with a real byte limit. The central-directory `uncompressedSize`
 * can lie, so the limit is enforced on every streamed chunk instead of trusting the header.
 */
export async function readZipEntryBuffer(
  entry,
  { maxBytes = MAX_ARCHIVE_ENTRY_SIZE, timeoutMs, label = 'zip entry' } = {}
) {
  if (!entry || typeof entry.stream !== 'function') {
    throw new Error('Invalid ZIP entry');
  }
  const declared = Number(entry.uncompressedSize) || 0;
  if (declared > maxBytes) throw archiveEntryTooLargeError(maxBytes);
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : Math.min(600_000, 60_000 + Math.floor(declared / 25_000));
  const stream = entry.stream();
  const chunks = [];
  let total = 0;
  let settled = false;
  let timer = null;
  return await new Promise((resolve, reject) => {
    const finish = (error, buffer) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { stream.destroy(); } catch { /* ignore */ }
      if (error) reject(error);
      else resolve(buffer);
    };
    if (limitMs > 0) {
      timer = setTimeout(() => finish(archiveReadTimeoutError(label, limitMs)), limitMs);
    }
    stream.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        finish(archiveEntryTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => finish(null, Buffer.concat(chunks, total)));
    stream.on('error', (error) => finish(error));
  });
}

async function readZipEntryThroughSevenZipBuffer(buffer, entryPath) {
  await fs.promises.mkdir(config.conversionTempDir, { recursive: true });
  const tmpDir = await fs.promises.mkdtemp(path.join(config.conversionTempDir, 'inpx-zip-'));
  const tempPath = path.join(tmpDir, 'archive.zip');
  try {
    await fs.promises.writeFile(tempPath, buffer);
    return await readSevenZipEntry(tempPath, entryPath, config.sevenZipPath);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Read an entry from a ZIP held in memory (nested book archive, FBZ). Entries using ZIP
 * compression methods unsupported by unzipper (BZIP2/LZMA/PPMd/Zstd) use the 7z fallback.
 */
export async function readZipEntryFromBuffer(
  buffer,
  entryPath,
  { maxBytes = MAX_ARCHIVE_ENTRY_SIZE, timeoutMs } = {}
) {
  const directory = await promiseWithTimeout(
    unzipper.Open.buffer(buffer),
    ZIP_OPEN_MS,
    'zip open buffer'
  );
  const normalized = normalizeEntryKey(entryPath);
  const entry = findEntryInZipFiles(directory.files, normalized);
  if (!entry) {
    const error = new Error(`Book file not found in archive: ${normalized}`);
    error.code = ARCHIVE_ENTRY_NOT_FOUND;
    throw error;
  }
  const declared = Number(entry.uncompressedSize) || 0;
  if (declared > maxBytes) throw archiveEntryTooLargeError(maxBytes);
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : Math.min(600_000, 60_000 + Math.floor(declared / 25_000));
  if (zipEntryNeedsSevenZip(entry)) {
    return promiseWithTimeout(
      readZipEntryThroughSevenZipBuffer(buffer, normalizeEntryKey(entry.path)),
      limitMs,
      `7z nested archive ${normalized}`
    );
  }
  return readZipEntryBuffer(entry, {
    maxBytes,
    timeoutMs: limitMs,
    label: `zip entry ${normalized}`,
  });
}

const listingBudget = resolveRamCacheBudget('ARCHIVE_LISTING_CACHE_MAX_BYTES', {
  pctOfWorkerRam: 0.016,
  minBytes: 4 * 1024 * 1024,
  maxBytes: 64 * 1024 * 1024,
  fallbackBytes: 16 * 1024 * 1024,
  envMin: 1024 * 1024
});
const zipDirectoryCache = new SizedCache(listingBudget);
const zipDirectoryInflight = new Map();
const sevenZipListCache = new SizedCache(Math.floor(listingBudget / 2));
const sevenZipListInflight = new Map();

cacheRegistry.register('archiveListings', {
  clear: clearArchiveReadCaches,
  trim: (factor) => zipDirectoryCache.trim(factor) + sevenZipListCache.trim(factor),
  stats: () => ({
    entries: zipDirectoryCache.size + sevenZipListCache.size,
    bytes: zipDirectoryCache.bytes + sevenZipListCache.bytes,
    maxBytes: zipDirectoryCache.maxBytes + sevenZipListCache.maxBytes,
    hits: zipDirectoryCache.hits + sevenZipListCache.hits,
    misses: zipDirectoryCache.misses + sevenZipListCache.misses,
    evictions: zipDirectoryCache.evictions + sevenZipListCache.evictions
  })
});

// Keep the most recently used directory per format if small enough. Pending reads
// retain their own references and still share the same in-flight lookup.
export function trimIdleArchiveListings() {
  for (const cache of [zipDirectoryCache, sevenZipListCache]) {
    while (cache.size > 1 || cache.bytes > 8 * 1024 * 1024) {
      cache.delete(cache.keys().next().value);
    }
  }
}

export function clearArchiveReadCaches() {
  zipDirectoryCache.clear();
  zipDirectoryInflight.clear();
  sevenZipListCache.clear();
  sevenZipListInflight.clear();
  clearFsProbeCache();
}

export function invalidateArchiveReadCache(archivePath) {
  const key = path.resolve(String(archivePath || ''));
  if (!key) return;
  zipDirectoryCache.delete(key);
  zipDirectoryInflight.delete(key);
  sevenZipListCache.delete(key);
  sevenZipListInflight.delete(key);
  invalidateFsProbe(key);
}

function normalizeEntryKey(p) {
  return String(p || '').replace(/\\/g, '/');
}

function findEntryInZipFiles(files, normalizedFileName) {
  const n = normalizeEntryKey(normalizedFileName).toLowerCase();
  return files.find(
    (item) => {
      if (item?.type === 'Directory') return false;
      // ZIP spec requires '/', but archives made on Windows often carry '\' names.
      const entryPath = normalizeEntryKey(item?.path).toLowerCase();
      return entryPath === n || entryPath.endsWith(`/${n}`);
    }
  );
}

function buildZipEntryLookup(files = []) {
  const map = new Map();
  for (const item of files) {
    if (!item || item.type === 'Directory') continue;
    const key = String(item.path || '').replace(/\\/g, '/').toLowerCase();
    if (key && !map.has(key)) map.set(key, item);
    const idx = key.lastIndexOf('/');
    const tail = idx >= 0 ? key.slice(idx + 1) : key;
    if (tail && !map.has(tail)) map.set(tail, item);
  }
  return map;
}

// Estimate retained objects plus UTF-16 paths and lookup keys. An oversized
// listing still serves all current readers but cannot evict the entire hot set.
function storeListing(cache, key, payload, files, maxEntries) {
  const zip = cache === zipDirectoryCache;
  let bytes = 512;
  for (const file of files) {
    bytes += (zip ? 1536 : 256) + 6 * (file.path?.length || 0);
    if (bytes > cache.maxBytes) return;
  }
  cache.set(key, payload, maxEntries, bytes);
}

function archiveFileFingerprint(archivePath, { freshStat = false } = {}) {
  if (freshStat) invalidateFsProbe(archivePath);
  const st = statSyncCached(archivePath, ARCHIVE_FINGERPRINT_STAT_TTL_MS);
  if (!st) return '';
  return `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
}

async function getZipDirectoryCached(archivePath, { freshStat = false } = {}) {
  const key = path.resolve(String(archivePath || ''));
  const now = Date.now();
  const cached = zipDirectoryCache.get(key);
  const fingerprint = archiveFileFingerprint(archivePath, { freshStat });
  if (cached && cached.expiresAt > now && cached.fingerprint === fingerprint) {
    // lightweight LRU bump
    zipDirectoryCache.touch(key);
    return cached;
  }
  if (cached) zipDirectoryCache.delete(key);

  const inflight = zipDirectoryInflight.get(key);
  if (inflight?.fingerprint === fingerprint) return inflight.promise;
  const job = { fingerprint };

  const openPromise = (async () => {
    const directory = await promiseWithTimeout(
      unzipper.Open.file(archivePath),
      ZIP_OPEN_MS,
      `zip open ${path.basename(archivePath)}`
    );
    const payload = {
      directory,
      entryLookup: buildZipEntryLookup(directory.files),
      expiresAt: Date.now() + ZIP_DIRECTORY_CACHE_TTL_MS,
      fingerprint
    };
    if (zipDirectoryInflight.get(key) === job) {
      storeListing(zipDirectoryCache, key, payload, directory.files, ZIP_DIRECTORY_CACHE_MAX);
    }
    return payload;
  })();
  job.promise = openPromise;
  zipDirectoryInflight.set(key, job);
  try {
    return await openPromise;
  } finally {
    if (zipDirectoryInflight.get(key) === job) zipDirectoryInflight.delete(key);
  }
}

function findEntryInSevenList(entries, normalizedFileName) {
  const n = normalizedFileName.toLowerCase();
  return entries.find(
    (e) =>
      e.path.toLowerCase() === n || e.path.toLowerCase().endsWith(`/${n}`)
  );
}

/**
 * Один вызов `7z l` на архив: при переборе имён в readFlibustaCover иначе каждый промах
 * заново листит весь .7z (очень медленно на больших covers/*.7z).
 */
async function getSevenZipEntriesCached(archivePath, { freshStat = false } = {}) {
  const key = path.resolve(String(archivePath || ''));
  const now = Date.now();
  const cached = sevenZipListCache.get(key);
  const fingerprint = archiveFileFingerprint(archivePath, { freshStat });
  if (cached && cached.expiresAt > now && cached.fingerprint === fingerprint) {
    sevenZipListCache.touch(key);
    return cached.entries;
  }
  if (cached) sevenZipListCache.delete(key);

  const inflight = sevenZipListInflight.get(key);
  if (inflight?.fingerprint === fingerprint) return inflight.promise;
  const job = { fingerprint };

  const openPromise = (async () => {
    const entries = await listSevenZipEntries(archivePath, config.sevenZipPath);
    if (!Array.isArray(entries)) {
      throw new Error(`7z list returned non-array for ${path.basename(archivePath)}`);
    }
    if (sevenZipListInflight.get(key) === job) {
      storeListing(sevenZipListCache, key, {
        entries, expiresAt: Date.now() + SEVEN_ZIP_LIST_CACHE_TTL_MS, fingerprint
      }, entries, SEVEN_ZIP_LIST_CACHE_MAX);
    }
    return entries;
  })();
  job.promise = openPromise;
  sevenZipListInflight.set(key, job);
  try {
    return await openPromise;
  } finally {
    if (sevenZipListInflight.get(key) === job) sevenZipListInflight.delete(key);
  }
}

/** Список файлов в ZIP или 7z (для индексации папок). */
export async function listArchiveFiles(archivePath) {
  if (isSevenZipPath(archivePath)) {
    return getSevenZipEntriesCached(archivePath, { freshStat: true });
  }
  const { directory } = await getZipDirectoryCached(archivePath, { freshStat: true });
  return directory.files
    .filter((f) => f.type !== 'Directory')
    .map((f) => ({
      path: normalizeEntryKey(f.path),
      uncompressedSize: f.uncompressedSize || 0,
    }));
}

async function readResolvedZipEntry(archivePath, entry, labelName, maxBytes) {
  if (entry.uncompressedSize > maxBytes) throw archiveEntryTooLargeError(maxBytes);
  const uc = Number(entry.uncompressedSize) || 0;
  const bufMs = Math.min(600_000, 60_000 + Math.floor(uc / 25_000));
  if (zipEntryNeedsSevenZip(entry)) {
    return promiseWithTimeout(
      readSevenZipEntry(archivePath, normalizeEntryKey(entry.path), config.sevenZipPath),
      bufMs,
      `7z zip entry ${labelName}`
    );
  }
  return readZipEntryBuffer(entry, {
    maxBytes,
    timeoutMs: bufMs,
    label: `zip entry ${labelName}`,
  });
}

/**
 * Multi-candidate O(1) lookup inside a ZIP archive: resolves the cached ZIP directory ONCE
 * and checks `entryLookup` across all candidates in order, returning `{ entryName, buffer }`
 * on the first match or `null` if none exist.
 */
export async function readFirstMatchingZipEntry(archivePath, candidates, options = {}) {
  if (!archivePath || !Array.isArray(candidates) || !candidates.length) return null;
  if (isSevenZipPath(archivePath)) return null;
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_ARCHIVE_ENTRY_SIZE;
  const { directory, entryLookup } = await getZipDirectoryCached(archivePath);
  for (const candidate of candidates) {
    const normalized = normalizeEntryKey(candidate);
    if (!normalized) continue;
    const directHit = entryLookup.get(normalized.toLowerCase());
    const entry = directHit || (normalized.includes('/') ? findEntryInZipFiles(directory.files, normalized) : undefined);
    if (!entry) continue;
    try {
      const buffer = await readResolvedZipEntry(archivePath, entry, normalized, maxBytes);
      return { entryName: normalizeEntryKey(entry.path), buffer };
    } catch (error) {
      // Only a corrupt deflate stream is local to this candidate. Propagate I/O and budget errors.
      if (!options.skipCorrupt || !['Z_DATA_ERROR', 'Z_BUF_ERROR'].includes(error.code)) throw error;
    }
  }
  return null;
}

/** The archive holds no entry with that name (a caller may still look for a nested archive). */
export const ARCHIVE_ENTRY_NOT_FOUND = 'ARCHIVE_ENTRY_NOT_FOUND';

/**
 * Прочитать один файл из ZIP или 7z (как readBookBuffer).
 * `listFallback: false` — не запускать `7z l` на промахе. Нужно для обложек/портретов:
 * листинг covers/*.7z на десятки тысяч файлов блокирует event loop и срывает
 * Android-клиент (таймаут 8–20 с → «сервер отвалился»).
 */
export async function readArchiveEntryBuffer(archivePath, entryPath, options = {}) {
  const listFallback = options.listFallback !== false;
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_ARCHIVE_ENTRY_SIZE;
  const normalized = normalizeEntryKey(entryPath);
  if (isSevenZipPath(archivePath)) {
    try {
      return await readSevenZipEntry(archivePath, normalized, config.sevenZipPath);
    } catch (first) {
      if (!listFallback) throw first;
      const entries = await getSevenZipEntriesCached(archivePath);
      const hit = findEntryInSevenList(entries, normalized);
      if (!hit) {
        if (isTransientArchiveError(first)) throw first;
        const error = new Error(`Book file not found in archive: ${normalized}`);
        error.code = ARCHIVE_ENTRY_NOT_FOUND;
        error.cause = first;
        throw error;
      }
      if (hit.uncompressedSize > MAX_ARCHIVE_ENTRY_SIZE) {
        throw archiveEntryTooLargeError(MAX_ARCHIVE_ENTRY_SIZE);
      }
      const uc = Number(hit.uncompressedSize) || 0;
      const retryMs = Math.min(600_000, 60_000 + Math.floor(uc / 25_000));
      return promiseWithTimeout(
        readSevenZipEntry(archivePath, hit.path, config.sevenZipPath),
        retryMs,
        `7z retry ${path.basename(archivePath)}/${hit.path}`
      );
    }
  }

  const { directory, entryLookup } = await getZipDirectoryCached(archivePath);
  const directHit = entryLookup.get(normalized.toLowerCase());
  // entryLookup already indexes every entry by both full normalized path and basename,
  // so bare filenames (no '/') that miss entryLookup cannot match in directory.files.
  const entry = directHit || (normalized.includes('/') ? findEntryInZipFiles(directory.files, normalized) : undefined);
  if (!entry) {
    const error = new Error(`Book file not found in archive: ${normalized}`);
    error.code = ARCHIVE_ENTRY_NOT_FOUND;
    throw error;
  }
  return readResolvedZipEntry(archivePath, entry, normalized, maxBytes);
}

async function readZipEntryDataOffset(archivePath, localHeaderOffset) {
  const fh = await fs.promises.open(archivePath, 'r');
  try {
    const hdr = Buffer.alloc(30);
    const { bytesRead } = await fh.read(hdr, 0, 30, localHeaderOffset);
    if (bytesRead < 30 || hdr.readUInt32LE(0) !== 0x04034b50) return -1;
    const nameLen = hdr.readUInt16LE(26);
    const extraLen = hdr.readUInt16LE(28);
    return localHeaderOffset + 30 + nameLen + extraLen;
  } finally {
    await fh.close();
  }
}

/**
 * Open a direct stream for a Store/Deflate ZIP entry without buffering the whole file in RAM.
 * Returns `{ stream, size }` where `stream` enforces `maxBytes` on the fly and destroys both
 * the inflate stream and the underlying `fs.ReadStream` on abort/close/error.
 * Returns `null` when the archive is `.7z` or the entry uses a compression method requiring 7z
 * (e.g. PPMd/LZMA/BZIP2/Zstd) so the caller can fall back to the buffered path.
 */
export async function openArchiveEntryStream(archivePath, entryPath, options = {}) {
  if (isSevenZipPath(archivePath)) return null;
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_ARCHIVE_ENTRY_SIZE;
  const normalized = normalizeEntryKey(entryPath);
  const { directory, entryLookup } = await getZipDirectoryCached(archivePath);
  const directHit = entryLookup.get(normalized.toLowerCase());
  const entry = directHit || (normalized.includes('/') ? findEntryInZipFiles(directory.files, normalized) : undefined);
  if (!entry) {
    const error = new Error(`Book file not found in archive: ${normalized}`);
    error.code = ARCHIVE_ENTRY_NOT_FOUND;
    throw error;
  }
  if (zipEntryNeedsSevenZip(entry)) return null;
  const declared = Number(entry.uncompressedSize) || 0;
  if (declared > maxBytes) throw archiveEntryTooLargeError(maxBytes);

  const method = Number(entry.compressionMethod) || 0;
  const encrypted = Boolean((Number(entry.flags) || 0) & 0x01);
  const compressedSize = Number(entry.compressedSize) || 0;
  const headerOffset = Number(entry.offsetToLocalFileHeader);

  if (!encrypted && compressedSize > 0 && Number.isFinite(headerOffset) && headerOffset >= 0) {
    const dataOffset = await readZipEntryDataOffset(archivePath, headerOffset);
    if (dataOffset >= 0) {
      const fileStream = fs.createReadStream(archivePath, {
        start: dataOffset,
        end: dataOffset + compressedSize - 1
      });
      if (method === 8) {
        const inflater = zlib.createInflateRaw();
        fileStream.pipe(inflater);
        const stream = createByteLimitStream(inflater, maxBytes, { extraStreams: [fileStream] });
        return { stream, size: declared > 0 ? declared : null };
      }
      const stream = createByteLimitStream(fileStream, maxBytes);
      return { stream, size: declared > 0 ? declared : null };
    }
  }

  const entryStream = entry.stream();
  const stream = createByteLimitStream(entryStream, maxBytes);
  return {
    stream,
    size: declared > 0 ? declared : null
  };
}

/**
 * Validate archive integrity. Returns { ok: true } or { ok: false, error: string }.
 * For ZIP: tries to open and list entries.
 * For 7z: runs `7z t`.
 */
export async function validateArchiveIntegrity(archivePath) {
  try {
    if (isSevenZipPath(archivePath)) {
      return await testSevenZipArchive(archivePath, config.sevenZipPath);
    }
    // ZIP: try to open and verify directory listing
    await promiseWithTimeout(
      unzipper.Open.file(archivePath),
      ZIP_OPEN_MS,
      `zip integrity ${path.basename(archivePath)}`
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}
