/**
 * Lightweight zero-dependency registry for in-memory caches and cluster RAM budget scaling.
 *
 * Leaf module (uses only startup resource limits) so any service, middleware, route or constant module
 * can register its cache without introducing circular dependencies.
 */
import { cpuSlots, memoryMB } from './resources.js';

/**
 * Resolve the effective number of cluster workers for cache budget scaling.
 * - Single process (CLUSTER_WORKERS unset / <= 1) returns 1.
 * - Cluster workers prefer INPX_CLUSTER_WORKERS (exact count spawned by server-entry.js),
 *   falling back to CLUSTER_WORKERS clamped by cpuCount (matching server-entry.js).
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {number} [cpuCount]
 * @returns {number}
 */
export function resolveClusterWorkerCount(
  env = process.env,
  cpuCount = cpuSlots
) {
  const cpus = Math.max(1, Number.isFinite(Number(cpuCount)) && Number(cpuCount) > 0 ? Math.trunc(Number(cpuCount)) : 4);
  const explicit = Number.parseInt(String(env?.INPX_CLUSTER_WORKERS ?? '').trim(), 10);
  if (Number.isFinite(explicit) && explicit > 0) {
    return Math.min(explicit, cpus);
  }
  const requested = Number.parseInt(String(env?.CLUSTER_WORKERS ?? '').trim(), 10);
  if (!Number.isFinite(requested) || requested <= 1) return 1;
  return Math.max(1, Math.min(requested, cpus));
}

/**
 * Resolve a per-worker in-memory cache budget.
 * - Explicit positive integer env override wins unchanged (clamped only by `envMin`).
 * - Otherwise, when running with multiple cluster workers (`workerCount > 1`), scales
 *   `defaultValue` proportionally by `1 / workerCount` with floor `scaledMin`.
 *
 * @param {string} envName
 * @param {number} defaultValue
 * @param {{ env?: Record<string, string | undefined>, envMin?: number, scaledMin?: number, workerCount?: number }} [opts]
 * @returns {number}
 */
export function resolveClusterCacheBudget(envName, defaultValue, {
  env = process.env,
  envMin = 1,
  scaledMin = envMin,
  workerCount = resolveClusterWorkerCount(env)
} = {}) {
  const raw = envName ? env?.[envName] : undefined;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number.parseInt(String(raw).trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(envMin, parsed);
    }
  }
  const workers = Math.max(1, Math.trunc(Number(workerCount) || 1));
  if (workers <= 1) return defaultValue;
  const floor = Math.min(defaultValue, Math.max(envMin, scaledMin));
  return Math.max(floor, Math.floor(defaultValue / workers));
}

function normalizeTags(tags) {
  const out = new Set();
  if (!tags) return out;
  const list = typeof tags === 'string' ? [tags] : tags;
  for (const tag of list) {
    const normalized = String(tag || '').trim();
    if (normalized) out.add(normalized);
  }
  return out;
}

/**
 * Create an isolated CacheRegistry instance.
 */
export function createCacheRegistry() {
  /** @type {Map<string, { name: string, tags: Set<string>, clear: (ctx?: unknown) => void, invalidateUser: ((username: string) => void) | null, stats: (() => Record<string, unknown>) | null }>} */
  const entries = new Map();

  function register(name, { tags = [], clear, invalidateUser = null, stats = null } = {}) {
    const key = String(name || '').trim();
    if (!key) throw new TypeError('CacheRegistry.register requires a non-empty name');
    if (typeof clear !== 'function') {
      throw new TypeError(`CacheRegistry.register("${key}") requires a clear() function`);
    }
    const record = {
      name: key,
      tags: normalizeTags(tags),
      clear,
      invalidateUser: typeof invalidateUser === 'function' ? invalidateUser : null,
      stats: typeof stats === 'function' ? stats : null
    };
    entries.set(key, record);
    return () => {
      if (entries.get(key) === record) entries.delete(key);
    };
  }

  function unregister(name) {
    return entries.delete(String(name || '').trim());
  }

  function has(name) {
    return entries.has(String(name || '').trim());
  }

  function names() {
    return [...entries.keys()];
  }

  function invalidateByTags(tags, context) {
    const tagSet = normalizeTags(tags);
    if (!tagSet.size) return 0;
    let cleared = 0;
    for (const record of entries.values()) {
      let matched = false;
      for (const tag of tagSet) {
        if (record.tags.has(tag)) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      try {
        record.clear(context);
        cleared += 1;
      } catch (err) {
        console.warn(`[cache-registry] clear failed for "${record.name}":`, err?.message || err);
      }
    }
    return cleared;
  }

  function invalidateByTag(tag, context) {
    return invalidateByTags([tag], context);
  }

  function invalidateUser(username, { tags = null } = {}) {
    const user = String(username || '').trim();
    if (!user) return 0;
    const tagSet = tags ? normalizeTags(tags) : null;
    let invalidated = 0;
    for (const record of entries.values()) {
      if (!record.invalidateUser) continue;
      if (tagSet && tagSet.size > 0) {
        let matched = false;
        for (const tag of tagSet) {
          if (record.tags.has(tag)) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }
      try {
        record.invalidateUser(user);
        invalidated += 1;
      } catch (err) {
        console.warn(`[cache-registry] invalidateUser failed for "${record.name}":`, err?.message || err);
      }
    }
    return invalidated;
  }

  function clearAll(context) {
    let cleared = 0;
    for (const record of entries.values()) {
      try {
        record.clear(context);
        cleared += 1;
      } catch (err) {
        console.warn(`[cache-registry] clear failed for "${record.name}":`, err?.message || err);
      }
    }
    return cleared;
  }

  function getStats() {
    let totalEntries = 0;
    let totalBytes = 0;
    const caches = {};
    for (const record of entries.values()) {
      let raw = null;
      if (record.stats) {
        try {
          raw = record.stats();
        } catch (err) {
          console.warn(`[cache-registry] stats failed for "${record.name}":`, err?.message || err);
        }
      }
      const item = {
        tags: [...record.tags],
        entries: null,
        bytes: null
      };
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          item[k] = v;
        }
        if (Number.isFinite(Number(raw.entries))) {
          const count = Math.max(0, Number(raw.entries));
          item.entries = count;
          totalEntries += count;
        }
        if (Number.isFinite(Number(raw.bytes))) {
          const bytes = Math.max(0, Number(raw.bytes));
          item.bytes = bytes;
          totalBytes += bytes;
        }
      }
      caches[record.name] = item;
    }
    return {
      cacheCount: entries.size,
      totalEntries,
      totalBytes,
      clusterWorkers: resolveClusterWorkerCount(),
      caches
    };
  }

  return {
    register,
    unregister,
    has,
    names,
    invalidateByTag,
    invalidateByTags,
    invalidateUser,
    clearAll,
    getStats
  };
}

export const cacheRegistry = createCacheRegistry();

export function registerCache(name, options) {
  return cacheRegistry.register(name, options);
}

export function invalidateCacheTag(tag, context) {
  return cacheRegistry.invalidateByTag(tag, context);
}

export function invalidateCacheTags(tags, context) {
  return cacheRegistry.invalidateByTags(tags, context);
}

export function invalidateCacheUser(username, options) {
  return cacheRegistry.invalidateUser(username, options);
}

export function getCacheRegistryStats() {
  return cacheRegistry.getStats();
}

// Startup budgets are per HTTP process. Explicit limits on individual services still win.
export const workerMemoryMB = Math.floor(memoryMB / resolveClusterWorkerCount());
export const workerSlots = Math.max(1, Math.min(Math.floor(cpuSlots / resolveClusterWorkerCount()),
  Math.floor(workerMemoryMB / 512)));
