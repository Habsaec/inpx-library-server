import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { config } from '../config.js';
import { db, getSetting } from '../db.js';
import { getSharp } from './sharp-loader.js';
import { deleteCoverTones } from './cover-tones.js';
import { cacheRegistry, resolveClusterCacheBudget, resolveRamCacheBudget, workerSlots } from './cache-registry.js';
import { underMemoryPressure } from './resource-pressure.js';
import { registerLimiterRefresh, resolveDynamicConcurrency } from './heavy-task-limiter.js';

// --- Sharp concurrency limiter ---

const SHARP_QUEUE_TIMEOUT_MS = 15_000;
let _sharpActiveCount = 0;
const _sharpQueue = [];

export function getSharpConcurrencyLimit({ slots = workerSlots, pressured = underMemoryPressure() } = {}) {
  return resolveDynamicConcurrency('SHARP_CONCURRENCY_LIMIT', {
    slots,
    fallback: slots,
    min: 1,
    max: 6,
    pressured
  });
}

function drainSharpQueue() {
  const limit = getSharpConcurrencyLimit();
  while (_sharpActiveCount < limit && _sharpQueue.length > 0) {
    const next = _sharpQueue.shift();
    if (next.timer) clearTimeout(next.timer);
    _sharpActiveCount++;
    next.resolve();
  }
}

registerLimiterRefresh(drainSharpQueue);

export function acquireSharpSlot() {
  if (_sharpQueue.length === 0 && _sharpActiveCount < getSharpConcurrencyLimit()) {
    _sharpActiveCount++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const entry = { resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      const idx = _sharpQueue.indexOf(entry);
      if (idx !== -1) _sharpQueue.splice(idx, 1);
      reject(new Error('sharp queue timeout'));
    }, SHARP_QUEUE_TIMEOUT_MS);
    _sharpQueue.push(entry);
    drainSharpQueue();
  });
}

export function releaseSharpSlot() {
  _sharpActiveCount = Math.max(0, _sharpActiveCount - 1);
  drainSharpQueue();
}

export function getSharpLimiterStats() {
  return {
    active: _sharpActiveCount,
    queued: _sharpQueue.length,
    max: getSharpConcurrencyLimit()
  };
}

// --- Cover thumbnail caching ---

export const ALLOWED_BOOK_IMAGE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp'
]);

const COVER_THUMB_WIDTH = config.coverMaxWidth;
const COVER_THUMB_HEIGHT = config.coverMaxHeight;

export function getCoverWidth() {
  const db = Number(getSetting('cover_max_width'));
  return db > 0 ? db : COVER_THUMB_WIDTH;
}

export function getCoverHeight() {
  const db = Number(getSetting('cover_max_height'));
  return db > 0 ? db : COVER_THUMB_HEIGHT;
}

export function getCoverQuality() {
  const db = Number(getSetting('cover_quality'));
  return (db >= 1 && db <= 100) ? db : config.coverQuality;
}

const COVER_THUMB_CACHE_TTL_MS = 30 * 60_000;
const COVER_THUMB_DISK_TTL_MS = config.coverThumbDiskTtlDays * 24 * 60 * 60_000;
const COVER_THUMB_DISK_DIR = path.join(config.dataDir, 'cover-thumb-cache');
const COVER_THUMB_CACHE_MAX_ENTRIES = resolveClusterCacheBudget('COVER_THUMB_CACHE_MAX_ENTRIES', 4000, {
  envMin: 1,
  scaledMin: 256
});
const COVER_THUMB_CACHE_MAX_BYTES = resolveRamCacheBudget('COVER_THUMB_CACHE_MAX_BYTES', {
  pctOfWorkerRam: 0.025,
  minBytes: 8 * 1024 * 1024,
  maxBytes: 64 * 1024 * 1024,
  fallbackBytes: 32 * 1024 * 1024,
  envMin: 1024
});
const coverThumbCache = new Map();
let coverThumbCacheBytes = 0;
let coverThumbCacheHits = 0;
let coverThumbCacheMisses = 0;
let coverThumbCacheEvictions = 0;
let coverThumbDiskReady = false;
const _pendingCoverThumbInvalidations = new Map();
const _deferredCoverThumbWrites = new Map();
let _coverThumbDiskResetCount = 0;
let _coverThumbInvalidationVersion = 0;

export function getCoverRevision(bookId) {
  return db.prepare('SELECT revision FROM book_cover_overrides WHERE book_id = ?').pluck().get(bookId) || 0;
}

export function coverCacheId(bookId, revision = getCoverRevision(bookId)) {
  return revision ? 'override:' + revision + ':' + bookId : bookId;
}

export function getCoverOverride(bookId) {
  return db.prepare('SELECT data FROM book_cover_overrides WHERE book_id = ?').pluck().get(bookId);
}

export async function prepareBookCover(file, sharp) {
  if (!file?.size || file.size > 5 * 1024 * 1024) return null;
  const data = Buffer.from(await file.arrayBuffer());
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(detectImageMimeFromBuffer(data))) return null;
  await acquireSharpSlot();
  try {
    return await sharp(data, { limitInputPixels: 24_000_000, failOn: 'error' })
      .rotate().resize({ width: 1600, height: 2400, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 }).toBuffer();
  } finally {
    releaseSharpSlot();
  }
}

export function detectImageMimeFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf[0] === 0xff && buf[1] === 0x0a) return 'image/jxl';
  if (
    buf.length >= 12 &&
    buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x00 && buf[3] === 0x0c &&
    buf[4] === 0x4a && buf[5] === 0x4c && buf[6] === 0x4c && buf[7] === 0x20 &&
    buf[8] === 0x0d && buf[9] === 0x0a && buf[10] === 0x87 && buf[11] === 0x0a
  ) {
    return 'image/jxl';
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf.length >= 12 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return null;
}

export async function normalizeBookImageForClient(img) {
  const sourceType = detectImageMimeFromBuffer(img?.data) || String(img?.contentType || '').toLowerCase();
  if (ALLOWED_BOOK_IMAGE_TYPES.has(sourceType)) {
    return { contentType: sourceType, data: img.data };
  }
  const sharp = await getSharp();
  if (!sharp) {
    /* Обработка отключена (нет sharp/libvips) — отдаём как есть, если это изображение */
    if (sourceType && sourceType.startsWith('image/')) {
      return { contentType: sourceType, data: img.data };
    }
    return null;
  }
  let gotSlot = false;
  try {
    await acquireSharpSlot();
    gotSlot = true;
    const converted = await sharp(img.data, { failOn: 'none' })
      .webp({ quality: getCoverQuality(), effort: 4 })
      .toBuffer();
    return { contentType: 'image/webp', data: converted };
  } catch {
    if (sourceType && sourceType.startsWith('image/')) {
      return { contentType: sourceType, data: img.data };
    }
    return null;
  } finally {
    if (gotSlot) releaseSharpSlot();
  }
}

export function getCachedCoverThumb(bookId) {
  const key = String(bookId || '').trim();
  if (!key) return null;
  const item = coverThumbCache.get(key);
  if (!item) {
    coverThumbCacheMisses++;
    return null;
  }
  if (Date.now() - item.ts > COVER_THUMB_CACHE_TTL_MS) {
    coverThumbCache.delete(key);
    coverThumbCacheBytes = Math.max(0, coverThumbCacheBytes - (item.bytes || 0));
    coverThumbCacheEvictions++;
    coverThumbCacheMisses++;
    return null;
  }
  coverThumbCacheHits++;
  // LRU promotion: move to end of insertion order
  coverThumbCache.delete(key);
  coverThumbCache.set(key, item);
  return item;
}

/** Drop every in-process thumbnail; disk cache and DB rows are handled separately. */
export function clearCoverThumbMemoryCache() {
  coverThumbCache.clear();
  coverThumbCacheBytes = 0;
}

/** Shed oldest in-process thumbnails down to `factor` of current entries and byte budget. */
export function trimCoverThumbMemoryCache(factor = 0.25) {
  const f = Number(factor);
  if (!Number.isFinite(f) || f >= 1) return 0;
  if (f <= 0) {
    const evicted = coverThumbCache.size;
    clearCoverThumbMemoryCache();
    coverThumbCacheEvictions += evicted;
    return evicted;
  }
  const targetEntries = Math.floor(coverThumbCache.size * f);
  const targetBytes = Math.floor(COVER_THUMB_CACHE_MAX_BYTES * f);
  let evicted = 0;
  while (coverThumbCache.size > 0 && (coverThumbCache.size > targetEntries || coverThumbCacheBytes > targetBytes)) {
    const oldest = coverThumbCache.keys().next().value;
    if (oldest === undefined) break;
    const oldestItem = coverThumbCache.get(oldest);
    coverThumbCache.delete(oldest);
    coverThumbCacheBytes = Math.max(0, coverThumbCacheBytes - (oldestItem?.bytes || 0));
    evicted++;
  }
  coverThumbCacheEvictions += evicted;
  return evicted;
}

function bufferHash(data) {
  return crypto.createHash('sha1').update(data).digest('base64url').slice(0, 16);
}

function thumbEtag(size, hash) {
  return 'W/"' + size.toString(16) + '-' + hash + '"';
}

export function computeBufferEtag(data) {
  return data?.length ? thumbEtag(data.length, bufferHash(data)) : '';
}

// A fixed-size footer keeps legacy raw image files readable. Conditional requests
// need only this footer, even on a cold process with an empty memory cache.
const THUMB_MAGIC = Buffer.from('INPXtag1');
const THUMB_FOOTER_BYTES = THUMB_MAGIC.length + 16;

function thumbFooterEtag(footer, size) {
  if (size <= THUMB_FOOTER_BYTES || !footer.subarray(0, THUMB_MAGIC.length).equals(THUMB_MAGIC)) return '';
  const hash = footer.toString('latin1', THUMB_MAGIC.length);
  if (!/^[a-zA-Z0-9_-]{16}$/.test(hash)) return '';
  return thumbEtag(size - THUMB_FOOTER_BYTES, hash);
}

export function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue || !etag) return false;
  const raw = String(headerValue).trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const stripWeak = (tag) => tag.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  for (const part of raw.split(',')) {
    if (stripWeak(part) === target) return true;
  }
  return false;
}

export function setCachedCoverThumb(bookId, contentType, data, etag = '') {
  const key = String(bookId || '').trim();
  if (!key || !data?.length) return;
  const previous = coverThumbCache.get(key);
  if (previous) {
    coverThumbCache.delete(key);
    coverThumbCacheBytes = Math.max(0, coverThumbCacheBytes - (previous.bytes || 0));
  }
  const bytes = Number(data.byteLength ?? data.length) || 0;
  /* A single oversized cover (e.g. the original returned when sharp failed) must not empty
     the cache or blow the budget: skip it, the disk cache still holds it. */
  if (!bytes || bytes > COVER_THUMB_CACHE_MAX_BYTES) return;
  const resolvedEtag = etag || computeBufferEtag(data);
  coverThumbCache.set(key, { contentType, data, etag: resolvedEtag, ts: Date.now(), bytes });
  coverThumbCacheBytes += bytes;
  while (coverThumbCache.size > COVER_THUMB_CACHE_MAX_ENTRIES || coverThumbCacheBytes > COVER_THUMB_CACHE_MAX_BYTES) {
    const oldest = coverThumbCache.keys().next().value;
    if (oldest === undefined) break;
    const oldestItem = coverThumbCache.get(oldest);
    coverThumbCache.delete(oldest);
    coverThumbCacheBytes = Math.max(0, coverThumbCacheBytes - (oldestItem?.bytes || 0));
    coverThumbCacheEvictions++;
  }
}

/** In-memory thumbnail diagnostics (bounded by entries and bytes; disk cache has its own GC). */
export function getCoverThumbMemoryCacheStats() {
  return {
    entries: coverThumbCache.size,
    bytes: coverThumbCacheBytes,
    maxEntries: COVER_THUMB_CACHE_MAX_ENTRIES,
    maxBytes: COVER_THUMB_CACHE_MAX_BYTES
  };
}

function ensureCoverThumbDiskDir() {
  if (coverThumbDiskReady) return;
  fs.mkdirSync(COVER_THUMB_DISK_DIR, { recursive: true });
  coverThumbDiskReady = true;
}

/** Hierarchical path: cover-thumb-cache/ab/abcdef....webp */
function coverThumbDiskPath(bookId) {
  const key = String(bookId || '').trim();
  const hash = crypto.createHash('sha1').update(key).digest('hex');
  const subDir = hash.slice(0, 2);
  return path.join(COVER_THUMB_DISK_DIR, subDir, `${hash}.webp`);
}

const thumbReads = new Map();

export function coverThumbGeneration() {
  return _coverThumbInvalidationVersion;
}

export async function getDiskCachedCoverThumb(bookId, { ifNoneMatch = '' } = {}) {
  const key = String(bookId || '').trim();
  if (!key) return null;
  const version = _coverThumbInvalidationVersion;
  if (isCoverThumbInvalidationPending(key)) return null;
  // Conditional reads may need just the footer. Never share their 304 with a full read.
  const readKey = JSON.stringify([version, key, ifNoneMatch]);
  let job = thumbReads.get(readKey);
  if (!job) {
    job = readDiskThumb(key, version, ifNoneMatch);
    thumbReads.set(readKey, job);
  }
  try {
    const result = await job;
    return version === _coverThumbInvalidationVersion ? result : null;
  } finally {
    if (thumbReads.get(readKey) === job) thumbReads.delete(readKey);
  }
}

async function readDiskThumb(key, version, ifNoneMatch) {
  let file;
  try {
    // Keep stat, validator and image on one snapshot across atomic replacements.
    file = await fs.promises.open(coverThumbDiskPath(key), 'r');
    const stat = await file.stat();
    const stale = () => version !== _coverThumbInvalidationVersion || isCoverThumbInvalidationPending(key);
    if (stale() || Date.now() - stat.mtimeMs > COVER_THUMB_DISK_TTL_MS) return null;
    if (ifNoneMatch && stat.size > THUMB_FOOTER_BYTES) {
      const footer = Buffer.alloc(THUMB_FOOTER_BYTES);
      const { bytesRead } = await file.read(footer, 0, footer.length, stat.size - footer.length);
      if (stale()) return null;
      const etag = bytesRead === footer.length && thumbFooterEtag(footer, stat.size);
      if (etag && matchesIfNoneMatch(ifNoneMatch, etag)) return { notModified: true, etag };
    }
    const raw = await file.readFile();
    if (stale() || !raw.length) return null;
    const tag = thumbFooterEtag(raw.subarray(-THUMB_FOOTER_BYTES), raw.length);
    const data = tag ? raw.subarray(0, -THUMB_FOOTER_BYTES) : raw;
    const etag = tag || computeBufferEtag(data);
    if (matchesIfNoneMatch(ifNoneMatch, etag)) return { notModified: true, etag };
    return { contentType: detectImageMimeFromBuffer(data) || 'image/webp', data, etag };
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}

const _createdThumbDirs = new Set();
const thumbWrites = new Map();

export async function cacheGeneratedCoverThumb(key, contentType, data, hd, version = coverThumbGeneration()) {
  if (version !== _coverThumbInvalidationVersion) return computeBufferEtag(data);
  const etag = await setDiskCachedCoverThumb(key, contentType, data) || computeBufferEtag(data);
  if (!hd && version === _coverThumbInvalidationVersion && !isCoverThumbInvalidationPending(key)) {
    setCachedCoverThumb(key, contentType, data, etag);
  }
  return etag;
}

export async function setDiskCachedCoverThumb(bookId, contentType, data) {
  const key = String(bookId || '').trim();
  if (!key || !data?.length) return;
  if (isCoverThumbInvalidationPending(key)) {
    deferCoverThumbWrite(key, contentType, data);
    return;
  }
  const version = _coverThumbInvalidationVersion;
  const hash = bufferHash(data);
  const previous = thumbWrites.get(key);
  const job = (async () => {
    if (previous) await previous;
    const diskPath = coverThumbDiskPath(key);
    const dir = path.dirname(diskPath);
    const temp = diskPath + '.' + crypto.randomUUID() + '.tmp';
    try {
      if (!_createdThumbDirs.has(dir)) {
        await fs.promises.mkdir(dir, { recursive: true });
        if (version !== _coverThumbInvalidationVersion) return;
        _createdThumbDirs.add(dir);
      }
      const footer = Buffer.concat([THUMB_MAGIC, Buffer.from(hash, 'ascii')]);
      await fs.promises.writeFile(temp, [data, footer], { flag: 'wx' });
      if (version !== _coverThumbInvalidationVersion || isCoverThumbInvalidationPending(key)) {
        await fs.promises.unlink(temp);
        return;
      }
      await fs.promises.rename(temp, diskPath);
    } catch {
      await fs.promises.unlink(temp).catch(() => {});
    }
  })();
  thumbWrites.set(key, job);
  try {
    await job;
    return thumbEtag(data.length, hash);
  } finally {
    if (thumbWrites.get(key) === job) thumbWrites.delete(key);
  }
}

/** Cache key of the double-size thumb (`cover-thumb?hd=1`, E-Ink / high-DPI clients). */
export function coverThumbCacheKey(bookId, hd = false) {
  const key = String(bookId || '').trim();
  if (!key) return '';
  /* Width/height/quality are user settings; include them so old thumbnails never mask a change. */
  return `${key}${hd ? '#hd' : ''}#${coverThumbVariant()}`;
}

function coverThumbVariant() {
  return `v${getCoverWidth()}x${getCoverHeight()}q${getCoverQuality()}`;
}

function coverThumbBaseKey(k) {
  let base = k;
  if (base.endsWith('#tg')) base = base.slice(0, -3);
  else {
    const versioned = /^(.*?)(?:#hd)?#v\d+x\d+q\d+$/.exec(base);
    if (versioned) base = versioned[1];
    else if (base.endsWith('#hd')) base = base.slice(0, -3);
  }
  return base;
}

function coverThumbKeyBelongsTo(k, idSet) {
  return idSet.has(coverThumbBaseKey(k));
}

function isCoverThumbInvalidationPending(key) {
  return _coverThumbDiskResetCount > 0 || _pendingCoverThumbInvalidations.has(coverThumbBaseKey(key));
}

function markCoverThumbInvalidation(ids) {
  for (const id of ids) {
    _pendingCoverThumbInvalidations.set(id, (_pendingCoverThumbInvalidations.get(id) || 0) + 1);
  }
}

function releaseCoverThumbInvalidation(ids) {
  for (const id of ids) {
    const remaining = (_pendingCoverThumbInvalidations.get(id) || 0) - 1;
    if (remaining > 0) _pendingCoverThumbInvalidations.set(id, remaining);
    else _pendingCoverThumbInvalidations.delete(id);
  }
  flushDeferredCoverThumbWrites();
}

let deferredThumbBytes = 0;

function dropDeferredThumb(key) {
  deferredThumbBytes -= _deferredCoverThumbWrites.get(key)?.data.length || 0;
  _deferredCoverThumbWrites.delete(key);
}

function deferCoverThumbWrite(key, contentType, data) {
  dropDeferredThumb(key);
  if (data.length > COVER_THUMB_CACHE_MAX_BYTES) return;
  deferredThumbBytes += data.length;
  _deferredCoverThumbWrites.set(key, { contentType, data });
  while (_deferredCoverThumbWrites.size > 1000 || deferredThumbBytes > COVER_THUMB_CACHE_MAX_BYTES) {
    const oldest = _deferredCoverThumbWrites.keys().next().value;
    if (oldest === undefined) break;
    dropDeferredThumb(oldest);
  }
}

function flushDeferredCoverThumbWrites() {
  if (_coverThumbDiskResetCount > 0) return;
  for (const [key, item] of [..._deferredCoverThumbWrites]) {
    if (isCoverThumbInvalidationPending(key)) continue;
    dropDeferredThumb(key);
    setDiskCachedCoverThumb(key, item.contentType, item.data);
  }
}

/** Telegram sends full-size normalized covers, not resized thumbnails — keep its cache separate. */
export function coverTelegramCacheKey(bookId) {
  const key = String(bookId || '').trim();
  return key ? `${key}#tg` : '';
}

export function invalidateCoverThumbCaches(bookId) {
  return invalidateCoverThumbCachesMany([bookId]);
}

const ASYNC_UNLINK_CHUNK_SIZE = 64;

async function removeDiskThumb(key) {
  const write = thumbWrites.get(key);
  if (write) await write;
  await fs.promises.unlink(coverThumbDiskPath(key)).catch(() => {});
}

async function unlinkCoverThumbKeysAsync(keys) {
  for (let i = 0; i < keys.length; i += ASYNC_UNLINK_CHUNK_SIZE) {
    const chunk = keys.slice(i, i + ASYNC_UNLINK_CHUNK_SIZE);
    await Promise.all(chunk.map(removeDiskThumb));
    if (i + ASYNC_UNLINK_CHUNK_SIZE < keys.length) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

function purgeDeferredCoverThumbWrites(idSet) {
  for (const k of _deferredCoverThumbWrites.keys()) {
    if (coverThumbKeyBelongsTo(k, idSet)) dropDeferredThumb(k);
  }
}

/** Bulk version for full-source reindex: one tone DELETE batch, one memory sweep, cached settings once. */
export function invalidateCoverThumbCachesMany(bookIds, { clearGlobalDiskDir = true } = {}) {
  const ids = [...new Set((bookIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (!ids.length) return Promise.resolve();
  _coverThumbInvalidationVersion += 1;
  deleteCoverTones(ids);
  const idSet = new Set(ids);
  /* A full source reindex can pass 100k+ ids. Per-key unlink promises would create 5*N fs
     operations and hundreds of MB of pending promises; swap the derived disk cache directory
     out of the way and remove it asynchronously so the event loop is never stalled. */
  if (ids.length > 1000 && clearGlobalDiskDir) {
    _deferredCoverThumbWrites.clear();
    deferredThumbBytes = 0;
    for (const k of [...coverThumbCache.keys()]) {
      if (!coverThumbKeyBelongsTo(k, idSet)) continue;
      const cached = coverThumbCache.get(k);
      if (cached) coverThumbCacheBytes = Math.max(0, coverThumbCacheBytes - (cached.bytes || 0));
      coverThumbCache.delete(k);
    }
    resetCoverThumbDiskDirState();
    const staleDir = `${COVER_THUMB_DISK_DIR}.stale-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.renameSync(COVER_THUMB_DISK_DIR, staleDir);
      return fs.promises.rm(staleDir, { recursive: true, force: true }).catch(() => {});
    } catch (err) {
      if (err?.code === 'ENOENT') return Promise.resolve();
      _coverThumbDiskResetCount += 1;
      return fs.promises.rm(COVER_THUMB_DISK_DIR, { recursive: true, force: true })
        .catch(() => {})
        .finally(() => {
          _coverThumbDiskResetCount -= 1;
          flushDeferredCoverThumbWrites();
        });
    }
  }
  if (ids.length > 1000) {
    /* Incremental INPX re-read of a large .inp: remove only this archive's thumbnails instead of
       wiping the shared disk cache for other sources. Memory sweep is synchronous; disk unlinks
       run in bounded async chunks yielding between batches so the event loop stays responsive. */
    const variant = coverThumbVariant();
    const keys = [];
    const seenKeys = new Set();
    const addKey = (key) => {
      if (!key || seenKeys.has(key)) return;
      seenKeys.add(key);
      keys.push(key);
    };
    for (const k of [...coverThumbCache.keys()]) {
      if (!coverThumbKeyBelongsTo(k, idSet)) continue;
      addKey(k);
      const cached = coverThumbCache.get(k);
      if (cached) coverThumbCacheBytes = Math.max(0, coverThumbCacheBytes - (cached.bytes || 0));
      coverThumbCache.delete(k);
    }
    for (const id of ids) {
      addKey(id);
      addKey(`${id}#hd`);
      addKey(`${id}#${variant}`);
      addKey(`${id}#hd#${variant}`);
      addKey(coverTelegramCacheKey(id));
    }
    purgeDeferredCoverThumbWrites(idSet);
    markCoverThumbInvalidation(ids);
    return unlinkCoverThumbKeysAsync(keys)
      .catch(() => {})
      .finally(() => releaseCoverThumbInvalidation(ids));
  }
  const variant = coverThumbVariant();
  const keys = new Set();
  for (const key of ids) {
    keys.add(key);
    keys.add(`${key}#hd`);
    keys.add(`${key}#${variant}`);
    keys.add(`${key}#hd#${variant}`);
    keys.add(coverTelegramCacheKey(key));
  }
  for (const k of [...coverThumbCache.keys()]) {
    if (keys.has(k)) continue;
    if (coverThumbKeyBelongsTo(k, idSet)) keys.add(k);
  }
  let diskDirReady = false;
  purgeDeferredCoverThumbWrites(idSet);
  markCoverThumbInvalidation(ids);
  const removals = [];
  for (const k of keys) {
    const cached = coverThumbCache.get(k);
    if (cached) coverThumbCacheBytes = Math.max(0, coverThumbCacheBytes - (cached.bytes || 0));
    coverThumbCache.delete(k);
    try {
      if (!diskDirReady) {
        ensureCoverThumbDiskDir();
        diskDirReady = true;
      }
      removals.push(removeDiskThumb(k));
    } catch {
      /* ignore */
    }
  }
  return Promise.all(removals).finally(() => releaseCoverThumbInvalidation(ids));
}

/** Drop every persisted cover thumbnail (used after changing cover size/quality settings). */
export async function clearCoverThumbDiskCache() {
  _coverThumbInvalidationVersion += 1;
  _coverThumbDiskResetCount += 1;
  _deferredCoverThumbWrites.clear();
  deferredThumbBytes = 0;
  resetCoverThumbDiskDirState();
  try {
    await fs.promises.rm(COVER_THUMB_DISK_DIR, { recursive: true, force: true });
  } catch { /* ignore */ }
  finally {
    _coverThumbDiskResetCount -= 1;
    flushDeferredCoverThumbWrites();
  }
}

/** Peer workers did not delete the directory themselves; forget cached mkdir state after a shared wipe. */
export function resetCoverThumbDiskDirState() {
  _createdThumbDirs.clear();
  coverThumbDiskReady = false;
}

cacheRegistry.register('coverThumbCache', {
  tags: ['catalog', 'covers', 'settings'],
  clear: () => {
    clearCoverThumbMemoryCache();
    resetCoverThumbDiskDirState();
  },
  trim: trimCoverThumbMemoryCache,
  stats: () => ({
    ...getCoverThumbMemoryCacheStats(),
    hits: coverThumbCacheHits,
    misses: coverThumbCacheMisses,
    evictions: coverThumbCacheEvictions
  })
});
