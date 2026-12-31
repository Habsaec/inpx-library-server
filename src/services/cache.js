import { underMemoryPressure } from './resource-pressure.js';
import { SizedCache } from './sized-cache.js';
import { currentQueryContext, withQueryContext } from './query-pool.js';
/**
 * In-memory page data cache with TTL and LRU-like eviction.
 */
import { PAGE_CACHE_MAX, PAGE_CACHE_TTL_MS } from '../constants.js';
import { cacheRegistry, resolveRamCacheBudget, workerMemoryMB } from './cache-registry.js';
import { invalidateRecommendationsCache } from './recommendations.js';
import { invalidateFollowingBadge, invalidateBrowseTotalMemoForUser } from '../inpx.js';
import { invalidateRecentTotalsForUser } from '../inpx-library-views.js';

const pageBytes = resolveRamCacheBudget('PAGE_CACHE_MAX_BYTES', {
  pctOfWorkerRam: 0.03,
  minBytes: 4 * 1024 * 1024,
  maxBytes: 96 * 1024 * 1024,
  fallbackBytes: 32 * 1024 * 1024,
  envMin: 64 * 1024
});
const pageDataCache = new SizedCache(pageBytes);
let pageLimit = PAGE_CACHE_MAX;

export function adjustPageCacheBudget(rss = process.memoryUsage.rss(), available = process.availableMemory?.() ?? Infinity) {
  const ratio = rss / (workerMemoryMB * 1024 * 1024);
  const free = available / (workerMemoryMB * 1024 * 1024);
  if (ratio >= 0.75 || free <= 0.1) pageLimit = Math.min(PAGE_CACHE_MAX, Math.max(1, Math.floor(PAGE_CACHE_MAX / 4)));
  else if (ratio <= 0.6 && free >= 0.2) pageLimit = PAGE_CACHE_MAX;
  pageDataCache.maxBytes = pageLimit === PAGE_CACHE_MAX ? pageBytes : pageBytes / 4;
  while (pageDataCache.size > pageLimit || pageDataCache.bytes > pageDataCache.maxBytes) {
    pageDataCache.delete(pageDataCache.keys().next().value);
    counters.evictions++;
  }
  return pageLimit;
}
setInterval(() => adjustPageCacheBudget(undefined, underMemoryPressure() ? 0 : undefined), 10_000).unref();
const refreshing = new Map();
const counters = { hits: 0, misses: 0, resets: 0, evictions: 0, favorites: 0, library: 0, home: 0, reading: 0 };

function storePage(key, entry) {
  counters.evictions += pageDataCache.set(key, entry, pageLimit);
}

function freshPage(key, cached, ttlMs) {
  if (!cached || !(Date.now() - cached.createdAt < ttlMs)) return false;
  counters.hits++;
  pageDataCache.touch(key);
  return true;
}

const _asyncInflight = new Map();

/** Like getCachedPageData, for async computations (query worker): one computation per key at a time. */
export async function getCachedPageDataAsync(key, computeAsync, ttlMs = PAGE_CACHE_TTL_MS) {
  const cached = pageDataCache.get(key);
  if (freshPage(key, cached, ttlMs)) return cached.value;
  counters.misses++;
  const scope = currentQueryContext();
  let job = _asyncInflight.get(key);
  if (!job) {
    job = { controller: new AbortController(), readers: 0 };
    job.promise = Promise.resolve()
      .then(() => withQueryContext({ ...scope, signal: job.controller.signal }, computeAsync))
      .then((value) => {
        if (_asyncInflight.get(key) !== job) return value;
        storePage(key, { value, createdAt: Date.now() });
        return value;
      })
      .finally(() => {
        if (_asyncInflight.get(key) === job) _asyncInflight.delete(key);
      });
    _asyncInflight.set(key, job);
  }
  // Shared page computations survive until the last waiting HTTP client disconnects.
  job.readers++;
  const release = () => {
    if (--job.readers === 0 && _asyncInflight.get(key) === job) {
      _asyncInflight.delete(key);
      job.controller.abort();
    }
  };
  if (scope?.signal?.aborted) release();
  else scope?.signal?.addEventListener('abort', release, { once: true });
  try {
    return await job.promise;
  } finally {
    scope?.signal?.removeEventListener('abort', release);
    if (!scope?.signal?.aborted) release();
  }
}

/**
 * Stale-while-revalidate for async (query-worker) computations: a fresh or stale value is returned at once (a stale
 * one also refreshes in the background); only a cold miss waits for the computation, without blocking the loop.
 */
export async function getStaleOrScheduleAsync(key, computeAsync, ttlMs = PAGE_CACHE_TTL_MS) {
  const cached = pageDataCache.get(key);
  if (freshPage(key, cached, ttlMs)) return cached.value;
  if (cached) {
    void getCachedPageDataAsync(key, computeAsync, 0).catch(() => {});
    return cached.value;
  }
  return getCachedPageDataAsync(key, computeAsync, ttlMs);
}

export function getCachedPageData(key, compute, ttlMs = PAGE_CACHE_TTL_MS) {
  const now = Date.now();
  const cached = pageDataCache.get(key);
  if (freshPage(key, cached, ttlMs)) return cached.value;
  counters.misses++;
  const value = compute();
  storePage(key, { value, createdAt: now });
  return value;
}

/**
 * Stale-while-revalidate variant of getCachedPageData.
 * - Fresh hit (age < ttlMs)        → return value instantly.
 * - Stale hit (age >= ttlMs)       → return stale value instantly + rebuild in background.
 * - Cold miss (no cache at all)    → return `fallback` instantly + rebuild in background.
 *
 * The page renders immediately; data fills in on the next visit.
 *
 * @template T
 * @param {string} key
 * @param {() => T} compute
 * @param {number} ttlMs
 * @param {T} fallback
 * @returns {T}
 */
export function getStaleOrSchedule(key, compute, ttlMs = PAGE_CACHE_TTL_MS, fallback = null) {
  const now = Date.now();
  const cached = pageDataCache.get(key);
  if (freshPage(key, cached, ttlMs)) return cached.value;
  if (cached) {
    // Stale hit — return stale data instantly, refresh in background
    scheduleRefresh(key, compute);
    return cached.value;
  }
  counters.misses++;
  // Cold miss — compute synchronously to avoid empty page
  try {
    const value = compute();
    storePage(key, { value, createdAt: now });
    return value;
  } catch (err) {
    console.error(`[cache] sync compute failed for ${key}:`, err?.message || err);
    return fallback;
  }
}

function scheduleRefresh(key, compute) {
  if (refreshing.has(key)) return;
  const token = {};
  refreshing.set(key, token);
  setImmediate(() => {
    if (refreshing.get(key) !== token) return;
    try {
      const value = compute();
      storePage(key, { value, createdAt: Date.now() });
    } catch (error) {
      console.error(`[cache] background refresh failed for ${key}:`, error?.message || error);
    } finally {
      refreshing.delete(key);
    }
  });
}

export function clearPageDataCache() {
  counters.resets++;
  pageDataCache.clear();
  refreshing.clear();
  _asyncInflight.clear();
}

// Retain the most recently viewed pages for a quick return to the library.
export function trimIdlePages() {
  const keepBytes = 16 * 1024 * 1024;
  while (pageDataCache.bytes > keepBytes && pageDataCache.size) {
    pageDataCache.delete(pageDataCache.keys().next().value);
    counters.evictions++;
  }
}

export function trimPageDataCache(factor = 0.25) {
  const evicted = pageDataCache.trim(factor);
  counters.evictions += evicted;
  return evicted;
}

function invalidatePage(key) {
  if (pageDataCache.delete(key)) counters.evictions++;
  refreshing.delete(key);
  _asyncInflight.delete(key);
}

function pageKeys() {
  return new Set([...pageDataCache.keys(), ..._asyncInflight.keys(), ...refreshing.keys()]);
}

/** Сброс кэша главной для одного пользователя (история / продолжить чтение). */
export function invalidateHomeUserSnapshot(username) {
  counters.home++;
  const u = String(username || '').trim();
  if (!u) return;
  invalidatePage(`home:userSnap:${u}`);
  invalidatePage(`home:readIds:${u}`);
}

/**
 * Сброс кэша страницы /favorites для юзера (все view × sort комбинации).
 * Использует префикс `favorites:${username}:`.
 */
export function invalidateFavoritesPage(username) {
  counters.favorites++;
  const u = String(username || '').trim();
  if (!u) return;
  const prefix = `favorites:${u}:`;
  for (const key of pageKeys()) {
    if (key.startsWith(prefix)) invalidatePage(key);
  }
}

/** Сброс кэша страницы /library/continue для одного пользователя (прогресс без смены статуса «Прочитано»). */
export function invalidateContinueReadingCache(username) {
  counters.reading++;
  const u = String(username || '').trim();
  if (!u) return;
  const prefix = `library:continue:${u}:`;
  for (const key of pageKeys()) {
    if (key.startsWith(prefix)) invalidatePage(key);
  }
}

/**
 * Сброс кэша страниц /library/continue и /library/read для юзера.
 */
export function invalidateUserLibraryViewCaches(username) {
  counters.library++;
  const u = String(username || '').trim();
  if (!u) return;
  const hideReadTag = `:r:${u}`;
  for (const key of pageKeys()) {
    const hideReadKey = (key.startsWith('library:recent:') || key.startsWith('catalog:v5:') || key.startsWith('api:catalog:v4:'))
      && (key.endsWith(hideReadTag) || key.includes(`${hideReadTag}:`));
    if (hideReadKey || key.startsWith(`library:continue:${u}:`) || key.startsWith(`library:read:${u}:`) || key.startsWith(`library:want:${u}:`) || key.startsWith(`library:following:${u}:`) || key.startsWith(`library:rated:${u}:`)) {
      invalidatePage(key);
    }
  }
  /* Recent totals are memoized inside _recentCutoffMemo; evict only hide_read totals
     scoped to this user so other users and the cutoff bounds stay warm. */
  invalidateRecentTotalsForUser(u);
  invalidateBrowseTotalMemoForUser(u);
}

/**
 * Комбинированный сброс всех per-user кэшей страниц при действии юзера.
 * Зовётся из роутов bookmark / read / favorite toggle.
 */
export function invalidateUserPageCaches(username) {
  invalidateHomeUserSnapshot(username);
  invalidateFavoritesPage(username);
  invalidateUserLibraryViewCaches(username);
  invalidateRecommendationsCache(username);
  invalidateFollowingBadge(username);
}

cacheRegistry.register('pageDataCache', {
  tags: ['catalog', 'covers', 'settings', 'user'],
  clear: clearPageDataCache,
  trim: trimPageDataCache,
  invalidateUser: invalidateUserPageCaches,
  stats: () => ({ ...counters, entries: pageDataCache.size, bytes: pageDataCache.bytes, maxBytes: pageDataCache.maxBytes, maxEntries: pageLimit })
});
