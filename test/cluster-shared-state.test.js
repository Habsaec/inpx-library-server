import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';

import {
  isClusterSharedStateEnabled,
  createSharedLockSet,
  acquireSharedLock,
  createSharedOperationsState,
  releaseSharedOperationsState,
  getOperationsStateController,
  createSharedOnlineTracker
} from '../src/services/cluster-shared-state.js';
import {
  trackUser,
  getOnlineUserCount,
  pruneOfflineUsers
} from '../src/services/online-tracker.js';
import {
  broadcastWorkerMessage,
  createSettingsBroadcastScheduler,
  createClusterIpcMessageHandler,
  installClusterIpcListener
} from '../src/services/cluster-ipc.js';

function createMemoryDb() {
  return new Database(':memory:');
}

test('isClusterSharedStateEnabled defaults to false in single-process mode and true for multi-worker cluster', () => {
  assert.equal(isClusterSharedStateEnabled({ env: {}, isWorker: false }), false);
  assert.equal(isClusterSharedStateEnabled({ env: { CLUSTER_WORKERS: '1' }, isWorker: true }), false);
  assert.equal(isClusterSharedStateEnabled({ env: { CLUSTER_WORKERS: '4' }, isWorker: false }), false);
  assert.equal(isClusterSharedStateEnabled({ env: { CLUSTER_WORKERS: '4' }, isWorker: true }), true);
  assert.equal(isClusterSharedStateEnabled({ env: { INPX_CLUSTER_WORKERS: '2' }, isWorker: true }), true);
  assert.equal(isClusterSharedStateEnabled({ mode: 'single', env: { CLUSTER_WORKERS: '4' }, isWorker: true }), false);
  assert.equal(isClusterSharedStateEnabled({ mode: 'cluster', env: {}, isWorker: false }), true);
});

test('single-process fast path performs zero SQLite calls for locks, operationsState, and online-tracker', () => {
  const forbiddenDb = {
    exec() { throw new Error('SQLite exec must not be called in single-process mode'); },
    prepare() { throw new Error('SQLite prepare must not be called in single-process mode'); }
  };

  let clock = 10_000;
  const now = () => clock;

  // Locks
  const locks = createSharedLockSet('lock:test', { db: forbiddenDb, mode: 'single', now });
  assert.equal(locks.isShared, false);
  assert.equal(locks.tryAcquire('alice'), true);
  assert.equal(locks.tryAcquire('alice'), false);
  assert.equal(locks.has('alice'), true);
  assert.equal(locks.size, 1);
  assert.equal(locks.delete('alice'), true);
  assert.equal(locks.has('alice'), false);

  // Operations state
  const ops = createSharedOperationsState(
    { reindexRunning: false, dupCleanRunning: false, lastReindexRequestedAt: null },
    { db: forbiddenDb, mode: 'single', now }
  );
  assert.equal(getOperationsStateController(ops).isShared, false);
  ops.dupCleanRunning = true;
  assert.equal(ops.dupCleanRunning, true);
  assert.deepEqual({ ...ops }, { reindexRunning: false, dupCleanRunning: true, lastReindexRequestedAt: null });
  releaseSharedOperationsState(ops);

  // Online tracker
  const online = createSharedOnlineTracker({ db: forbiddenDb, mode: 'single', thresholdMs: 5000, now });
  assert.equal(online.isShared, false);
  online.trackUser('alice');
  online.trackUser('bob');
  assert.equal(online.getOnlineUserCount(), 2);
  clock += 6000;
  online.pruneOfflineUsers();
  assert.equal(online.getOnlineUserCount(), 0);
});

test('online-tracker module exports preserve single-process API', () => {
  trackUser('single-proc-user-test');
  assert.ok(getOnlineUserCount() >= 1);
  pruneOfflineUsers();
});

test('multi-worker shared locks enforce mutual exclusion, owner-scoped delete, renew, and TTL expiry', (t) => {
  const memDb = createMemoryDb();
  t.after(() => memDb.close());

  let clock = 1_000;
  const now = () => clock;

  const workerA = createSharedLockSet('lock:batch-download', {
    db: memDb, mode: 'cluster', workerId: 'worker-a', ttlMs: 5_000, now
  });
  const workerB = createSharedLockSet('lock:batch-download', {
    db: memDb, mode: 'cluster', workerId: 'worker-b', ttlMs: 5_000, now
  });

  assert.equal(workerA.isShared, true);
  assert.equal(workerA.tryAcquire('alice'), true);
  assert.equal(workerA.tryAcquire('alice'), false, 'same worker cannot double-acquire');
  assert.equal(workerB.has('alice'), true, 'peer worker sees active lock');
  assert.equal(workerB.tryAcquire('alice'), false, 'peer worker cannot acquire active lock');
  assert.equal(workerB.size, 1);

  // Peer worker cannot delete workerA's active lock
  assert.equal(workerB.delete('alice'), false);
  assert.equal(workerB.has('alice'), true);

  // Renew extends TTL
  clock = 4_000;
  assert.equal(workerA.renew('alice', 5_000), true);
  clock = 7_000;
  assert.equal(workerB.has('alice'), true, 'renewed lock still valid at t=7000');
  assert.equal(workerB.tryAcquire('alice'), false);

  // WorkerA crashes without releasing -> TTL expires at t=9000
  clock = 9_001;
  assert.equal(workerB.has('alice'), false, 'expired lock is no longer active');
  assert.equal(workerB.tryAcquire('alice'), true, 'peer worker takes over expired lease');
  assert.equal(workerB.delete('alice'), true);
  assert.equal(workerB.has('alice'), false);
});

test('multi-worker shared locks fail closed on SQLITE_BUSY / DB errors and recover cleanly', (t) => {
  const memDb = createMemoryDb();
  t.after(() => memDb.close());

  let failNextOps = false;
  const busyError = () => {
    const err = new Error('database is locked');
    err.code = 'SQLITE_BUSY';
    return err;
  };
  const wrapDb = (realDb) => ({
    exec(sql) {
      if (failNextOps) throw busyError();
      return realDb.exec(sql);
    },
    prepare(sql) {
      const stmt = realDb.prepare(sql);
      return {
        get(...args) {
          if (failNextOps) throw busyError();
          return stmt.get(...args);
        },
        run(...args) {
          if (failNextOps) throw busyError();
          return stmt.run(...args);
        },
        all(...args) {
          if (failNextOps) throw busyError();
          return stmt.all(...args);
        }
      };
    }
  });

  const sharedDb = wrapDb(memDb);
  let clock = 10_000;
  const now = () => clock;

  const workerA = createSharedLockSet('lock:batch-download', {
    db: sharedDb, mode: 'cluster', workerId: 'worker-a', ttlMs: 5_000, now
  });
  const workerB = createSharedLockSet('lock:batch-download', {
    db: sharedDb, mode: 'cluster', workerId: 'worker-b', ttlMs: 5_000, now
  });

  // 1. When SQLite is busy, neither worker can acquire the lock (fail-closed)
  failNextOps = true;
  assert.equal(workerA.tryAcquire('alice'), false, 'tryAcquire must fail closed on SQLITE_BUSY');
  assert.equal(acquireSharedLock(workerB, 'alice'), false, 'second worker must also fail closed on SQLITE_BUSY');
  assert.equal(workerA.has('alice'), true, 'has() must fail closed when SQLite cannot confirm lock is free');

  // 2. After SQLite recovers, localSet was not polluted so lock is free and acquirable
  failNextOps = false;
  assert.equal(workerA.has('alice'), false, 'localSet must not be polluted by failed tryAcquire/has');
  assert.equal(workerA.tryAcquire('alice'), true, 'workerA acquires lock once SQLite recovers');

  // 3. While workerA holds the lock, SQLITE_BUSY on workerB must still fail closed
  failNextOps = true;
  assert.equal(workerB.tryAcquire('alice'), false, 'peer worker must not fail open when SQLite is busy');
  assert.equal(workerB.has('alice'), true, 'peer has() stays fail-closed on SQLITE_BUSY');

  // 4. delete() on SQLITE_BUSY clears localSet safely without throwing; SQLite lease still protects until expiry
  assert.equal(workerA.delete('alice'), true);
  failNextOps = false;
  assert.equal(workerB.tryAcquire('alice'), false, 'unreleased SQLite lease still blocks peer until TTL expiry');
  clock += 5_001;
  assert.equal(workerB.tryAcquire('alice'), true, 'peer acquires lock after lease expires');
  assert.equal(workerB.delete('alice'), true);
});

test('acquireSharedLock works uniformly with createSharedLockSet, Set, and Map', (t) => {
  const memDb = createMemoryDb();
  t.after(() => memDb.close());

  const shared = createSharedLockSet('lock:batch-email', { db: memDb, mode: 'cluster', workerId: 'w1' });
  assert.equal(acquireSharedLock(shared, 'u1'), true);
  assert.equal(acquireSharedLock(shared, 'u1'), false);
  shared.delete('u1');

  const plainSet = new Set();
  assert.equal(acquireSharedLock(plainSet, 'u1'), true);
  assert.equal(acquireSharedLock(plainSet, 'u1'), false);
  plainSet.delete('u1');

  const plainMap = new Map();
  assert.equal(acquireSharedLock(plainMap, 'u1'), true);
  assert.equal(acquireSharedLock(plainMap, 'u1'), false);
  plainMap.delete('u1');
});

test('multi-worker operationsState merges active flags/progress/timestamps across workers and expires crashed peers', (t) => {
  const memDb = createMemoryDb();
  t.after(() => memDb.close());

  let clock = 10_000;
  const now = () => clock;
  const initial = {
    reindexRunning: false,
    repairRunning: false,
    ftsRebuildRunning: false,
    sidecarRunning: false,
    sourceDeleteRunning: false,
    dupCleanRunning: false,
    dupCleanProgress: null,
    lastReindexRequestedAt: null,
    lastRepairAt: null
  };

  const opsA = createSharedOperationsState(initial, {
    db: memDb, mode: 'cluster', workerId: 'ops-a', ttlMs: 10_000, readCacheMs: 0, now
  });
  const opsB = createSharedOperationsState(initial, {
    db: memDb, mode: 'cluster', workerId: 'ops-b', ttlMs: 10_000, readCacheMs: 0, now
  });
  t.after(() => {
    releaseSharedOperationsState(opsA);
    releaseSharedOperationsState(opsB);
  });

  opsA.dupCleanRunning = true;
  opsA.dupCleanProgress = { scanned: 42, total: 100 };
  opsA.lastReindexRequestedAt = '2026-12-27T18:00:00.000Z';

  // Worker B sees Worker A's running operation via property access and object spread
  assert.equal(opsB.dupCleanRunning, true);
  assert.deepEqual(opsB.dupCleanProgress, { scanned: 42, total: 100 });
  assert.equal(opsB.lastReindexRequestedAt, '2026-12-27T18:00:00.000Z');
  const spread = { ...opsB };
  assert.equal(spread.dupCleanRunning, true);
  assert.equal(spread.reindexRunning, false);

  // Worker B sets its own operation flag; both flags are visible on both workers
  opsB.sidecarRunning = true;
  assert.equal(opsA.sidecarRunning, true);
  assert.equal(opsA.dupCleanRunning, true);

  // Release worker B cleanly -> sidecarRunning immediately drops on worker A
  releaseSharedOperationsState(opsB);
  assert.equal(opsA.sidecarRunning, false);

  // Simulate worker A crash: advance past TTL without heartbeat
  clock += 15_000;
  assert.equal(opsB.dupCleanRunning, false, 'expired peer state clears automatically');
});

test('multi-worker online-tracker counts distinct users across workers, throttles writes, and prunes expired users', (t) => {
  const memDb = createMemoryDb();
  t.after(() => memDb.close());

  let clock = 100_000;
  const now = () => clock;

  const trackerA = createSharedOnlineTracker({
    db: memDb, mode: 'cluster', workerId: 'w-a', thresholdMs: 60_000, persistIntervalMs: 15_000, now
  });
  const trackerB = createSharedOnlineTracker({
    db: memDb, mode: 'cluster', workerId: 'w-b', thresholdMs: 60_000, persistIntervalMs: 15_000, now
  });

  trackerA.trackUser('alice');
  trackerB.trackUser('bob');
  trackerB.trackUser('alice'); // duplicate across workers should count once

  assert.equal(trackerA.getOnlineUserCount(), 2);
  assert.equal(trackerB.getOnlineUserCount(), 2);

  // Throttling: repeated trackUser within persistIntervalMs does not update SQLite updated_at
  const beforeRow = memDb.prepare(
    `SELECT updated_at FROM cluster_shared_state WHERE namespace = 'online-user' AND key = 'alice'`
  ).get();
  clock += 5_000;
  trackerA.trackUser('alice');
  const duringThrottleRow = memDb.prepare(
    `SELECT updated_at FROM cluster_shared_state WHERE namespace = 'online-user' AND key = 'alice'`
  ).get();
  assert.equal(duringThrottleRow.updated_at, beforeRow.updated_at, 'SQLite write is throttled within persistIntervalMs');

  // After persistIntervalMs, trackUser persists refreshed lease
  clock += 15_000;
  trackerA.trackUser('alice');
  const refreshedRow = memDb.prepare(
    `SELECT updated_at FROM cluster_shared_state WHERE namespace = 'online-user' AND key = 'alice'`
  ).get();
  assert.equal(refreshedRow.updated_at, clock);

  // Bob expires at 160_000, alice stays alive until 180_000
  clock = 165_000;
  assert.equal(trackerA.getOnlineUserCount(), 1);
  trackerA.pruneOfflineUsers();
  const remaining = memDb.prepare(
    `SELECT key FROM cluster_shared_state WHERE namespace = 'online-user'`
  ).all().map((r) => r.key);
  assert.deepEqual(remaining, ['alice']);
});

test('cluster-ipc broadcastWorkerMessage and createSettingsBroadcastScheduler coalesce ticks', async () => {
  const sent = [];
  const fakeProcess = {
    connected: true,
    send(msg, cb) {
      sent.push(msg);
      if (cb) cb();
    }
  };

  assert.equal(broadcastWorkerMessage('catalog-indexed', null, { isWorker: false, targetProcess: fakeProcess }), false);
  assert.equal(broadcastWorkerMessage('catalog-indexed', null, { isWorker: true, targetProcess: { connected: false, send() {} } }), false);
  assert.equal(broadcastWorkerMessage('catalog-indexed', null, { isWorker: true, targetProcess: fakeProcess }), true);
  assert.equal(broadcastWorkerMessage('cache-invalidate', { tags: ['catalog'] }, { isWorker: true, targetProcess: fakeProcess }), true);
  assert.deepEqual(sent, [
    { type: 'catalog-indexed' },
    { tags: ['catalog'], type: 'cache-invalidate' }
  ]);

  sent.length = 0;
  const schedule = createSettingsBroadcastScheduler({
    isWorker: true,
    targetProcess: fakeProcess,
    send: (type) => broadcastWorkerMessage(type, null, { isWorker: true, targetProcess: fakeProcess })
  });
  assert.equal(schedule(), true);
  assert.equal(schedule(), false, 'second call in same tick is coalesced');
  assert.equal(schedule(), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [{ type: 'settings-changed' }]);
});

test('cluster-ipc message handler dispatches all IPC message types and installClusterIpcListener attaches/detaches', () => {
  const calls = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  const settings = {
    allow_anonymous_download: '1',
    site_name: 'MyLib',
    default_locale: 'ru'
  };

  const deps = {
    handleShutdownSignal: record('shutdown'),
    invalidateSessionUserCache: record('invalidateSessionUserCache'),
    invalidateDeviceMetaKey: record('invalidateDeviceMetaKey'),
    invalidateReadCache: record('invalidateReadCache'),
    invalidateUserPageCaches: record('invalidateUserPageCaches'),
    invalidateRecommendationsCache: record('invalidateRecommendationsCache'),
    invalidateIndexedCatalog: record('invalidateIndexedCatalog'),
    invalidateCoverDependentCaches: record('invalidateCoverDependentCaches'),
    scheduleCollectionsMatch: record('scheduleCollectionsMatch'),
    cacheRegistry: {
      invalidateUser: record('cacheRegistry.invalidateUser'),
      invalidateByTags: record('cacheRegistry.invalidateByTags'),
      invalidateByTag: record('cacheRegistry.invalidateByTag')
    },
    invalidateSettingsCache: record('invalidateSettingsCache'),
    reloadRuntimeSettingsFromDb: record('reloadRuntimeSettingsFromDb'),
    getSetting: (k) => settings[k] || '',
    setSiteName: record('setSiteName'),
    setAllowAnonymousDownload: record('setAllowAnonymousDownload'),
    setDefaultLocale: record('setDefaultLocale'),
    invalidateAllRecommendations: record('invalidateAllRecommendations'),
    markLibraryDedupProjectionStale: record('markLibraryDedupProjectionStale'),
    clearArchiveReadCaches: record('clearArchiveReadCaches'),
    clearWarmSearchBooksPages: record('clearWarmSearchBooksPages'),
    restartScanScheduler: record('restartScanScheduler'),
    invalidateUiCustomizationCache: record('invalidateUiCustomizationCache'),
    clearPageDataCache: record('clearPageDataCache')
  };

  const handler = createClusterIpcMessageHandler(deps);
  handler(null);
  handler({ type: 'shutdown', signal: 'SIGINT' });
  handler({ type: 'auth-invalidated', username: 'alice', key: 'device_token:1' });
  handler({ type: 'user-read-changed', username: 'bob' });
  handler({ type: 'catalog-indexed' });
  handler({ type: 'collections-rematch', immediate: true });
  handler({ type: 'cache-invalidate', username: 'carol', tags: ['user'] });
  handler({ type: 'cache-invalidate', tags: ['catalog'] });
  handler({ type: 'cover-tools-installed' });
  handler({ type: 'cover-cache-invalidated' });
  handler({ type: 'settings-changed' });
  handler({ type: 'portable-restore' });
  handler({ type: 'appearance-changed' });

  const names = calls.map((c) => c[0]);
  assert.ok(names.includes('shutdown'));
  assert.deepEqual(calls.find((c) => c[0] === 'shutdown'), ['shutdown', 'SIGINT']);
  assert.deepEqual(calls.find((c) => c[0] === 'invalidateSessionUserCache'), ['invalidateSessionUserCache', 'alice']);
  assert.deepEqual(calls.find((c) => c[0] === 'invalidateDeviceMetaKey'), ['invalidateDeviceMetaKey', 'device_token:1']);
  assert.deepEqual(calls.find((c) => c[0] === 'invalidateUserPageCaches'), ['invalidateUserPageCaches', 'bob']);
  assert.deepEqual(calls.find((c) => c[0] === 'cacheRegistry.invalidateUser'), ['cacheRegistry.invalidateUser', 'carol', { tags: ['user'] }]);
  assert.deepEqual(calls.find((c) => c[0] === 'cacheRegistry.invalidateByTags'), ['cacheRegistry.invalidateByTags', ['catalog']]);
  assert.equal(names.filter((n) => n === 'invalidateCoverDependentCaches').length, 2);
  assert.deepEqual(calls.find((c) => c[0] === 'setSiteName'), ['setSiteName', 'MyLib']);
  assert.deepEqual(calls.find((c) => c[0] === 'setDefaultLocale'), ['setDefaultLocale', 'ru']);
  assert.ok(names.includes('clearPageDataCache'));

  // installClusterIpcListener attaches only when isWorker is true
  const emitter = new EventEmitter();
  const noopDetach = installClusterIpcListener(deps, { isWorker: false, targetProcess: emitter });
  assert.equal(emitter.listenerCount('message'), 0);
  noopDetach();

  const detach = installClusterIpcListener(deps, { isWorker: true, targetProcess: emitter });
  assert.equal(emitter.listenerCount('message'), 1);
  calls.length = 0;
  emitter.emit('message', { type: 'appearance-changed' });
  assert.ok(calls.some((c) => c[0] === 'clearPageDataCache'));
  detach();
  assert.equal(emitter.listenerCount('message'), 0);
});

test('active cluster locks renew until released', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const db = createMemoryDb();
  const lock = workerId => createSharedLockSet('lock:long', {
    db, workerId, mode: 'cluster', ttlMs: 300, now: () => Date.now()
  });
  const a = lock('a'), b = lock('b');
  try {
    assert.ok(a.tryAcquire('zip'));
    for (let i = 0; i < 9; i++) t.mock.timers.tick(100);
    assert.equal(b.tryAcquire('zip'), false);
    a.delete('zip');
    assert.ok(b.tryAcquire('zip'));
    b.clear();
    assert.ok(a.tryAcquire('zip'));
  } finally { a.clear(); b.clear(); db.close(); }
});
