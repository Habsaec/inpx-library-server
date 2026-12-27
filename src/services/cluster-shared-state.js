/**
 * Lightweight zero-dependency shared cluster state backed by SQLite leases.
 *
 * - Single-process mode (!cluster.isWorker or CLUSTER_WORKERS <= 1): operates purely
 *   in memory with zero SQLite overhead and zero schema work.
 * - Multi-worker cluster mode (CLUSTER_WORKERS > 1): backs cross-worker batch locks,
 *   operationsState snapshots, and online-user tracking in a self-contained
 *   `cluster_shared_state` table with auto-expiring TTLs so crashed workers never
 *   leave stale locks or stuck maintenance flags.
 */
import cluster from 'node:cluster';
import crypto from 'node:crypto';
import { db as defaultDb } from '../db.js';
import { resolveClusterWorkerCount } from './cache-registry.js';
import { ONLINE_THRESHOLD_MS } from '../constants.js';

export const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_OPS_STATE_TTL_MS = 30_000;
export const DEFAULT_OPS_STATE_READ_CACHE_MS = 500;
export const DEFAULT_ONLINE_PERSIST_INTERVAL_MS = 30_000;

const stmtCache = new WeakMap();
const opsStateControllers = new WeakMap();

export function createWorkerId() {
  return `${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Determine whether SQLite-backed cross-worker state should be active.
 * Single-process runs always return false (zero SQLite overhead).
 */
export function isClusterSharedStateEnabled({
  env = process.env,
  isWorker = cluster.isWorker,
  mode = 'auto'
} = {}) {
  if (mode === 'cluster') return true;
  if (mode === 'single') return false;
  return Boolean(isWorker) && resolveClusterWorkerCount(env) > 1;
}

function ensureClusterStateStmts(database) {
  let stmts = stmtCache.get(database);
  if (stmts) return stmts;
  database.exec(`
    CREATE TABLE IF NOT EXISTS cluster_shared_state (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      owner TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );
    CREATE INDEX IF NOT EXISTS idx_cluster_shared_state_ns_exp
      ON cluster_shared_state(namespace, expires_at);
  `);
  stmts = {
    hasLive: database.prepare(`
      SELECT 1 AS found FROM cluster_shared_state
      WHERE namespace = ? AND key = ? AND expires_at > ?
      LIMIT 1
    `),
    tryAcquire: database.prepare(`
      INSERT INTO cluster_shared_state (namespace, key, owner, payload, updated_at, expires_at)
      VALUES (?, ?, ?, '', ?, ?)
      ON CONFLICT(namespace, key) DO UPDATE SET
        owner = excluded.owner,
        updated_at = excluded.updated_at,
        expires_at = excluded.expires_at
      WHERE cluster_shared_state.expires_at <= excluded.updated_at
    `),
    upsert: database.prepare(`
      INSERT INTO cluster_shared_state (namespace, key, owner, payload, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(namespace, key) DO UPDATE SET
        owner = excluded.owner,
        payload = excluded.payload,
        updated_at = excluded.updated_at,
        expires_at = excluded.expires_at
    `),
    renewOwned: database.prepare(`
      UPDATE cluster_shared_state
      SET updated_at = ?, expires_at = ?
      WHERE namespace = ? AND key = ? AND owner = ?
    `),
    deleteOwned: database.prepare(`
      DELETE FROM cluster_shared_state
      WHERE namespace = ? AND key = ? AND owner = ?
    `),
    deleteAllOwnedInNs: database.prepare(`
      DELETE FROM cluster_shared_state
      WHERE namespace = ? AND owner = ?
    `),
    countLiveInNs: database.prepare(`
      SELECT COUNT(*) AS count FROM cluster_shared_state
      WHERE namespace = ? AND expires_at > ?
    `),
    listLiveInNs: database.prepare(`
      SELECT key, owner, payload, updated_at, expires_at
      FROM cluster_shared_state
      WHERE namespace = ? AND expires_at > ?
    `),
    pruneExpiredInNs: database.prepare(`
      DELETE FROM cluster_shared_state
      WHERE namespace = ? AND expires_at <= ?
    `)
  };
  stmtCache.set(database, stmts);
  return stmts;
}

/**
 * Set-compatible lock container (has / add / delete / tryAcquire / renew / clear).
 * Pure in-memory Set in single-process mode; atomic TTL lease table in cluster mode.
 */
export function createSharedLockSet(namespace, {
  db = defaultDb,
  mode = 'auto',
  env = process.env,
  isWorker = cluster.isWorker,
  workerId = createWorkerId(),
  ttlMs = DEFAULT_LOCK_TTL_MS,
  now = () => Date.now()
} = {}) {
  const ns = String(namespace || '').trim();
  if (!ns) throw new TypeError('createSharedLockSet requires a non-empty namespace');
  const shared = isClusterSharedStateEnabled({ env, isWorker, mode });
  const localSet = new Set();

  if (!shared) {
    const api = {
      isShared: false,
      has(key) {
        return localSet.has(String(key));
      },
      tryAcquire(key) {
        const k = String(key);
        if (localSet.has(k)) return false;
        localSet.add(k);
        return true;
      },
      add(key) {
        localSet.add(String(key));
        return api;
      },
      delete(key) {
        return localSet.delete(String(key));
      },
      renew(key) {
        return localSet.has(String(key));
      },
      pruneExpired() {
        return 0;
      },
      clear() {
        localSet.clear();
      },
      get size() {
        return localSet.size;
      }
    };
    return api;
  }

  const renewals = new Map();
  const api = {
    isShared: true,
    has(key) {
      const k = String(key);
      if (localSet.has(k)) return true;
      try {
        const stmts = ensureClusterStateStmts(db);
        return Boolean(stmts.hasLive.get(ns, k, now()));
      } catch {
        // Fail-closed in cluster mode: if SQLite cannot confirm the lock is free,
        // treat it as held so callers do not proceed concurrently.
        return true;
      }
    },
    tryAcquire(key, customTtlMs = ttlMs) {
      const k = String(key);
      if (localSet.has(k)) return false;
      const ts = now();
      const leaseMs = Math.max(1, Number(customTtlMs) || ttlMs);
      try {
        const stmts = ensureClusterStateStmts(db);
        const info = stmts.tryAcquire.run(ns, k, workerId, ts, ts + leaseMs);
        if (info.changes > 0) {
          localSet.add(k);
          const timer = setInterval(() => api.renew(k, leaseMs), Math.max(1, Math.floor(leaseMs / 3)));
          timer.unref();
          renewals.set(k, timer);
          return true;
        }
        return false;
      } catch {
        // Fail-closed in cluster mode: never grant a lock when SQLite cannot
        // atomically record the lease, and do not pollute localSet.
        return false;
      }
    },
    add(key, customTtlMs = ttlMs) {
      api.tryAcquire(key, customTtlMs);
      return api;
    },
    delete(key) {
      const k = String(key);
      clearInterval(renewals.get(k));
      renewals.delete(k);
      const hadLocal = localSet.delete(k);
      try {
        const stmts = ensureClusterStateStmts(db);
        const info = stmts.deleteOwned.run(ns, k, workerId);
        return hadLocal || info.changes > 0;
      } catch {
        return hadLocal;
      }
    },
    renew(key, customTtlMs = ttlMs) {
      const k = String(key);
      if (!localSet.has(k)) return false;
      const ts = now();
      const leaseMs = Math.max(1, Number(customTtlMs) || ttlMs);
      try {
        const stmts = ensureClusterStateStmts(db);
        return stmts.renewOwned.run(ts, ts + leaseMs, ns, k, workerId).changes > 0;
      } catch {
        return false;
      }
    },
    pruneExpired() {
      try {
        const stmts = ensureClusterStateStmts(db);
        return stmts.pruneExpiredInNs.run(ns, now()).changes;
      } catch {
        return 0;
      }
    },
    clear() {
      for (const timer of renewals.values()) clearInterval(timer);
      renewals.clear();
      localSet.clear();
      try {
        const stmts = ensureClusterStateStmts(db);
        stmts.deleteAllOwnedInNs.run(ns, workerId);
      } catch {
        // ignore
      }
    },
    get size() {
      try {
        const stmts = ensureClusterStateStmts(db);
        return Number(stmts.countLiveInNs.get(ns, now())?.count) || 0;
      } catch {
        return localSet.size;
      }
    }
  };
  return api;
}

/**
 * Helper compatible with createSharedLockSet, Set, and Map (for tests injecting plain Sets/Maps).
 */
export function acquireSharedLock(lockSet, key) {
  if (!lockSet) return true;
  if (typeof lockSet.tryAcquire === 'function') {
    return lockSet.tryAcquire(key);
  }
  if (lockSet.has(key)) return false;
  if (typeof lockSet.add === 'function') lockSet.add(key);
  else if (typeof lockSet.set === 'function') lockSet.set(key, true);
  return true;
}

function hasAnyRunningFlag(state) {
  for (const [k, v] of Object.entries(state)) {
    if (k.endsWith('Running') && v === true) return true;
  }
  return false;
}

/**
 * Shared operationsState object.
 * - Single-process mode: returns a plain shallow copy of initialState (zero overhead).
 * - Multi-worker mode: returns a Proxy that persists local mutations to SQLite with a
 *   self-expiring lease and merges live peer worker states on reads/spreads.
 */
export function createSharedOperationsState(initialState, {
  db = defaultDb,
  mode = 'auto',
  env = process.env,
  isWorker = cluster.isWorker,
  workerId = createWorkerId(),
  namespace = 'ops-state',
  ttlMs = DEFAULT_OPS_STATE_TTL_MS,
  readCacheMs = DEFAULT_OPS_STATE_READ_CACHE_MS,
  now = () => Date.now()
} = {}) {
  const shared = isClusterSharedStateEnabled({ env, isWorker, mode });
  const localState = { ...initialState };

  if (!shared) {
    opsStateControllers.set(localState, {
      isShared: false,
      heartbeat() {},
      release() {},
      invalidateCache() {}
    });
    return localState;
  }

  let localUpdatedAt = now();
  let cachedMerged = null;
  let cachedMergedAt = 0;
  let heartbeatTimer = null;

  function persistLocal() {
    const ts = now();
    localUpdatedAt = ts;
    cachedMerged = null;
    try {
      const stmts = ensureClusterStateStmts(db);
      stmts.upsert.run(namespace, workerId, workerId, JSON.stringify(localState), ts, ts + ttlMs);
    } catch {
      // keep localState authoritative on transient SQLITE_BUSY
    }
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function syncHeartbeat() {
    if (hasAnyRunningFlag(localState)) {
      if (!heartbeatTimer) {
        const intervalMs = Math.max(1000, Math.floor(ttlMs / 3));
        heartbeatTimer = setInterval(() => {
          if (!hasAnyRunningFlag(localState)) {
            stopHeartbeat();
            return;
          }
          persistLocal();
        }, intervalMs);
        if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
      }
    } else {
      stopHeartbeat();
    }
  }

  function mergeWithPeers(rows) {
    const merged = { ...localState };
    const fieldUpdatedAt = new Map();
    for (const k of Object.keys(localState)) {
      fieldUpdatedAt.set(k, localUpdatedAt);
    }
    for (const row of rows) {
      if (!row || row.key === workerId) continue;
      let peer;
      try {
        peer = JSON.parse(row.payload || '{}');
      } catch {
        continue;
      }
      if (!peer || typeof peer !== 'object') continue;
      const rowTs = Number(row.updated_at) || 0;
      for (const [k, v] of Object.entries(peer)) {
        if (typeof v === 'boolean') {
          merged[k] = Boolean(merged[k]) || v;
          continue;
        }
        if (k === 'dupCleanProgress') {
          if (v && (peer.dupCleanRunning && !localState.dupCleanRunning || !merged[k] || rowTs > (fieldUpdatedAt.get(k) || 0))) {
            merged[k] = v;
            fieldUpdatedAt.set(k, rowTs);
          }
          continue;
        }
        if (k === 'sourceDeleteProgress') {
          if (v && (peer.sourceDeleteRunning && !localState.sourceDeleteRunning || !merged[k] || rowTs > (fieldUpdatedAt.get(k) || 0))) {
            merged[k] = v;
            fieldUpdatedAt.set(k, rowTs);
          }
          continue;
        }
        if (k.endsWith('At')) {
          if (typeof v === 'string' && v && (!merged[k] || v > merged[k])) {
            merged[k] = v;
            fieldUpdatedAt.set(k, rowTs);
          }
          continue;
        }
        if (v !== null && v !== undefined && v !== '') {
          const cur = merged[k];
          if (cur === null || cur === undefined || cur === '' || rowTs > (fieldUpdatedAt.get(k) || 0)) {
            merged[k] = v;
            fieldUpdatedAt.set(k, rowTs);
          }
        }
      }
    }
    return merged;
  }

  function readMerged() {
    const ts = now();
    if (cachedMerged && readCacheMs > 0 && (ts - cachedMergedAt) < readCacheMs) {
      return cachedMerged;
    }
    try {
      const stmts = ensureClusterStateStmts(db);
      const rows = stmts.listLiveInNs.all(namespace, ts);
      cachedMerged = mergeWithPeers(rows);
      cachedMergedAt = ts;
      return cachedMerged;
    } catch {
      return localState;
    }
  }

  const proxy = new Proxy(localState, {
    get(_target, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(localState, prop, receiver);
      return readMerged()[prop];
    },
    set(_target, prop, value) {
      localState[prop] = value;
      persistLocal();
      syncHeartbeat();
      return true;
    },
    ownKeys() {
      return Reflect.ownKeys(readMerged());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const merged = readMerged();
      if (!Object.hasOwn(merged, prop)) return undefined;
      return {
        configurable: true,
        enumerable: true,
        writable: true,
        value: merged[prop]
      };
    },
    has(_target, prop) {
      return prop in readMerged();
    }
  });

  opsStateControllers.set(proxy, {
    isShared: true,
    heartbeat() {
      persistLocal();
    },
    invalidateCache() {
      cachedMerged = null;
    },
    release() {
      stopHeartbeat();
      cachedMerged = null;
      try {
        const stmts = ensureClusterStateStmts(db);
        stmts.deleteOwned.run(namespace, workerId, workerId);
      } catch {
        // ignore on shutdown
      }
    }
  });

  return proxy;
}

export function getOperationsStateController(opsState) {
  return opsStateControllers.get(opsState) || null;
}

export function releaseSharedOperationsState(opsState) {
  opsStateControllers.get(opsState)?.release();
}

/**
 * Online-user sliding window tracker.
 * - Single-process mode: pure in-memory Map, zero SQLite overhead.
 * - Multi-worker mode: throttled per-user SQLite lease upserts (default every 30s)
 *   so getOnlineUserCount() reflects active users across all cluster workers without
 *   writing SQLite on every HTTP request.
 */
export function createSharedOnlineTracker({
  db = defaultDb,
  mode = 'auto',
  env = process.env,
  isWorker = cluster.isWorker,
  workerId = createWorkerId(),
  namespace = 'online-user',
  thresholdMs = ONLINE_THRESHOLD_MS,
  persistIntervalMs = DEFAULT_ONLINE_PERSIST_INTERVAL_MS,
  now = () => Date.now()
} = {}) {
  const shared = isClusterSharedStateEnabled({ env, isWorker, mode });
  const onlineUsers = new Map();
  const persistedAt = new Map();

  function pruneLocal(ts) {
    for (const [u, t] of onlineUsers) {
      if (ts - t > thresholdMs) {
        onlineUsers.delete(u);
        persistedAt.delete(u);
      }
    }
  }

  if (!shared) {
    return {
      isShared: false,
      trackUser(username) {
        if (!username) return;
        onlineUsers.set(username, now());
      },
      getOnlineUserCount() {
        pruneLocal(now());
        return onlineUsers.size;
      },
      pruneOfflineUsers() {
        pruneLocal(now());
      }
    };
  }

  return {
    isShared: true,
    trackUser(username) {
      if (!username) return;
      const user = String(username);
      const ts = now();
      onlineUsers.set(user, ts);
      const lastWrite = persistedAt.get(user) || 0;
      if (ts - lastWrite >= persistIntervalMs) {
        try {
          const stmts = ensureClusterStateStmts(db);
          stmts.upsert.run(namespace, user, workerId, '', ts, ts + thresholdMs);
          persistedAt.set(user, ts);
        } catch {
          // keep local tracking if SQLite is transiently busy
        }
      }
    },
    getOnlineUserCount() {
      const ts = now();
      pruneLocal(ts);
      try {
        const stmts = ensureClusterStateStmts(db);
        const row = stmts.countLiveInNs.get(namespace, ts);
        return Number(row?.count) || 0;
      } catch {
        return onlineUsers.size;
      }
    },
    pruneOfflineUsers() {
      const ts = now();
      pruneLocal(ts);
      try {
        const stmts = ensureClusterStateStmts(db);
        stmts.pruneExpiredInNs.run(namespace, ts);
      } catch {
        // ignore
      }
    }
  };
}
