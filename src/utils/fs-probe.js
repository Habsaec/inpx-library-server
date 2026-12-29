/**
 * Cached fs.existsSync / fs.statSync wrapper.
 *
 * Горячие пути (/cover, /download, indexer) делают множество синхронных проверок
 * путей, что на сетевых FS (SMB/NFS) блокирует event-loop на каждый запрос.
 *
 * Этот модуль кэширует результат с TTL. Кэш сбрасывается через invalidate(path)
 * после любых мутаций (удаление архива источника, загрузка нового файла и т. п.).
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_TTL_MS = 30_000;
const MAX_ENTRIES = 4000;

const _existsCache = new Map(); // key: abs path → { exists, ts, ttlMs }
const _statCache = new Map();   // key: abs path → { stat|null, ts, ttlMs }
const _existsInflight = new Map(); // key: abs path → Promise<boolean>
const _statInflight = new Map();   // key: abs path → Promise<fs.Stats|null>
let _cacheGeneration = 0;

function normalizeKey(p) {
  if (!p) return '';
  try { return path.resolve(String(p)); } catch { return String(p); }
}

function getCached(map, key, ttlMs) {
  const hit = map.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts >= Math.min(hit.ttlMs, ttlMs)) {
    map.delete(key);
    return null;
  }
  return hit;
}

function setCached(map, key, entry) {
  map.set(key, entry);
  if (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function existsSyncCached(p, ttlMs = DEFAULT_TTL_MS) {
  const key = normalizeKey(p);
  if (!key) return false;
  const hit = getCached(_existsCache, key, ttlMs);
  if (hit) return hit.exists;
  const exists = fs.existsSync(key);
  setCached(_existsCache, key, { exists, ts: Date.now(), ttlMs });
  return exists;
}

export function statSyncCached(p, ttlMs = DEFAULT_TTL_MS) {
  const key = normalizeKey(p);
  if (!key) return null;
  const hit = getCached(_statCache, key, ttlMs);
  if (hit) return hit.stat;
  let stat = null;
  try {
    stat = fs.statSync(key);
  } catch {
    stat = null;
  }
  setCached(_statCache, key, { stat, ts: Date.now(), ttlMs });
  return stat;
}

/** Async non-blocking cached existence probe with single-flight deduplication. */
export async function existsCached(p, ttlMs = DEFAULT_TTL_MS) {
  const key = normalizeKey(p);
  if (!key) return false;
  const hit = getCached(_existsCache, key, ttlMs);
  if (hit) return hit.exists;
  const pending = _existsInflight.get(key);
  if (pending) return pending;
  const gen = _cacheGeneration;
  const promise = fs.promises.access(key)
    .then(() => true, () => false)
    .then((exists) => {
      if (_existsInflight.get(key) === promise && _cacheGeneration === gen) {
        setCached(_existsCache, key, { exists, ts: Date.now(), ttlMs });
      }
      return exists;
    })
    .finally(() => {
      if (_existsInflight.get(key) === promise) _existsInflight.delete(key);
    });
  _existsInflight.set(key, promise);
  return promise;
}

/** Async non-blocking cached stat probe with single-flight deduplication. */
export async function statCached(p, ttlMs = DEFAULT_TTL_MS) {
  const key = normalizeKey(p);
  if (!key) return null;
  const hit = getCached(_statCache, key, ttlMs);
  if (hit) return hit.stat;
  const pending = _statInflight.get(key);
  if (pending) return pending;
  const gen = _cacheGeneration;
  const promise = fs.promises.stat(key)
    .catch(() => null)
    .then((stat) => {
      if (_statInflight.get(key) === promise && _cacheGeneration === gen) {
        setCached(_statCache, key, { stat, ts: Date.now(), ttlMs });
      }
      return stat;
    })
    .finally(() => {
      if (_statInflight.get(key) === promise) _statInflight.delete(key);
    });
  _statInflight.set(key, promise);
  return promise;
}

/** Сбросить кэшированный результат по одному пути (после удаления/создания файла). */
export function invalidateFsProbe(p) {
  const key = normalizeKey(p);
  if (!key) return;
  _existsCache.delete(key);
  _statCache.delete(key);
  _existsInflight.delete(key);
  _statInflight.delete(key);
}

/** Полный сброс (после индексации источника). */
export function clearFsProbeCache() {
  _cacheGeneration++;
  _existsCache.clear();
  _statCache.clear();
  _existsInflight.clear();
  _statInflight.clear();
}
