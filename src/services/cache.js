/**
 * In-memory page data cache with TTL and LRU-like eviction.
 */
import { PAGE_CACHE_MAX, PAGE_CACHE_TTL_MS } from '../constants.js';
import { cacheRegistry } from './cache-registry.js';
import { invalidateRecommendationsCache } from './recommendations.js';
import { invalidateFollowingBadge, invalidateBrowseTotalMemoForUser } from '../inpx.js';
import { invalidateRecentTotalsForUser } from '../inpx-library-views.js';

const pageDataCache = new Map();
const refreshing = new Set();

/**
 * Get or compute a cached value.
 * @param {string} key
 * @param {() => any} compute
 * @param {number} [ttlMs]
 * @returns {any}
 */
const _asyncInflight = new Map();

/** Like getCachedPageData, for async computations (query worker): one computation per key at a time. */
export async function getCachedPageDataAsync(key, computeAsync, ttlMs = PAGE_CACHE_TTL_MS) {
  const cached = pageDataCache.get(key);
  if (cached && Date.now() - cached.createdAt < ttlMs) return cached.value;
  let job = _asyncInflight.get(key);
  if (!job) {
    job = Promise.resolve()
      .then(computeAsync)
      .then((value) => {
        if (pageDataCache.size >= PAGE_CACHE_MAX) {
          const oldest = pageDataCache.keys().next().value;
          if (oldest !== undefined) pageDataCache.delete(oldest);
        }
        pageDataCache.set(key, { value, createdAt: Date.now() });
        return value;
      })
      .finally(() => _asyncInflight.delete(key));
    _asyncInflight.set(key, job);
  }
  return job;
}

/**
 * Stale-while-revalidate for async (query-worker) computations: a fresh or stale value is returned at once (a stale
 * one also refreshes in the background); only a cold miss waits for the computation, without blocking the loop.
 */
export async function getStaleOrScheduleAsync(key, computeAsync, ttlMs = PAGE_CACHE_TTL_MS) {
  const cached = pageDataCache.get(key);
  if (cached && Date.now() - cached.createdAt < ttlMs) return cached.value;
  if (cached) {
    void getCachedPageDataAsync(key, computeAsync, 0).catch(() => {});
    return cached.value;
  }
  return getCachedPageDataAsync(key, computeAsync, ttlMs);
}

export function getCachedPageData(key, compute, ttlMs = PAGE_CACHE_TTL_MS) {
  const now = Date.now();
  const cached = pageDataCache.get(key);
  if (cached && now - cached.createdAt < ttlMs) {
    // True LRU behavior: promote on access.
    pageDataCache.delete(key);
    pageDataCache.set(key, cached);
    return cached.value;
  }
  if (cached) {
    pageDataCache.delete(key);
  }
  if (pageDataCache.size >= PAGE_CACHE_MAX) {
    const oldest = pageDataCache.keys().next().value;
    if (oldest !== undefined) pageDataCache.delete(oldest);
  }
  const value = compute();
  pageDataCache.set(key, { value, createdAt: now });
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
  if (cached && now - cached.createdAt < ttlMs) {
    // Fresh hit
    pageDataCache.delete(key);
    pageDataCache.set(key, cached);
    return cached.value;
  }
  if (cached) {
    // Stale hit — return stale data instantly, refresh in background
    scheduleRefresh(key, compute);
    return cached.value;
  }
  // Cold miss — compute synchronously to avoid empty page
  try {
    if (pageDataCache.size >= PAGE_CACHE_MAX) {
      const oldest = pageDataCache.keys().next().value;
      if (oldest !== undefined) pageDataCache.delete(oldest);
    }
    const value = compute();
    pageDataCache.set(key, { value, createdAt: now });
    return value;
  } catch (err) {
    console.error(`[cache] sync compute failed for ${key}:`, err?.message || err);
    return fallback;
  }
}

function scheduleRefresh(key, compute) {
  if (refreshing.has(key)) return;
  refreshing.add(key);
  setImmediate(() => {
    try {
      const value = compute();
      if (pageDataCache.size >= PAGE_CACHE_MAX) {
        const oldest = pageDataCache.keys().next().value;
        if (oldest !== undefined && oldest !== key) pageDataCache.delete(oldest);
      }
      pageDataCache.set(key, { value, createdAt: Date.now() });
    } catch (error) {
      console.error(`[cache] background refresh failed for ${key}:`, error?.message || error);
    } finally {
      refreshing.delete(key);
    }
  });
}

export function clearPageDataCache() {
  pageDataCache.clear();
}

/** Сброс кэша главной для одного пользователя (история / продолжить чтение). */
export function invalidateHomeUserSnapshot(username) {
  const u = String(username || '').trim();
  if (!u) return;
  pageDataCache.delete(`home:userSnap:${u}`);
  pageDataCache.delete(`home:readIds:${u}`);
}

/**
 * Сброс кэша страницы /favorites для юзера (все view × sort комбинации).
 * Использует префикс `favorites:${username}:`.
 */
export function invalidateFavoritesPage(username) {
  const u = String(username || '').trim();
  if (!u) return;
  const prefix = `favorites:${u}:`;
  for (const key of pageDataCache.keys()) {
    if (key.startsWith(prefix)) pageDataCache.delete(key);
  }
}

/** Сброс кэша страницы /library/continue для одного пользователя (прогресс без смены статуса «Прочитано»). */
export function invalidateContinueReadingCache(username) {
  const u = String(username || '').trim();
  if (!u) return;
  const prefix = `library:continue:${u}:`;
  for (const key of pageDataCache.keys()) {
    if (key.startsWith(prefix)) pageDataCache.delete(key);
  }
}

/**
 * Сброс кэша страниц /library/continue и /library/read для юзера.
 */
export function invalidateUserLibraryViewCaches(username) {
  const u = String(username || '').trim();
  if (!u) return;
  const hideReadTag = `:r:${u}`;
  for (const key of pageDataCache.keys()) {
    const hideReadKey = (key.startsWith('library:recent:') || key.startsWith('catalog:v5:') || key.startsWith('api:catalog:v4:'))
      && (key.endsWith(hideReadTag) || key.includes(`${hideReadTag}:`));
    if (hideReadKey || key.startsWith(`library:continue:${u}:`) || key.startsWith(`library:read:${u}:`) || key.startsWith(`library:want:${u}:`) || key.startsWith(`library:following:${u}:`) || key.startsWith(`library:rated:${u}:`)) {
      pageDataCache.delete(key);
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
  invalidateUser: invalidateUserPageCaches,
  stats: () => ({ entries: pageDataCache.size, maxEntries: PAGE_CACHE_MAX })
});
