import { memoryBytes } from './resources.js';
import { cacheRegistry, workerSlots } from './cache-registry.js';
import { resourceSnapshot, underMemoryPressure, memoryPressureLevel } from './resource-pressure.js';
import { registerLimiterRefresh, serverBusyError } from './heavy-task-limiter.js';

export const DISPATCHER_LANES = Object.freeze([
  'interactive-io',
  'catalog-write',
  'file-mutation',
  'maintenance'
]);

export const DEFAULT_ESTIMATED_RSS_MB = Object.freeze({
  'interactive-io': 32,
  'catalog-write': 150,
  'file-mutation': 180,
  'maintenance': 16
});

const LOW_RAM_THRESHOLD_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_HEADROOM_RATIO = 0.85;
const DEFAULT_CRITICAL_RATIO = 0.92;
const DEFAULT_TRIM_COOLDOWN_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const MB = 1024 * 1024;

function isValidLane(lane) {
  return DISPATCHER_LANES.includes(lane);
}

function busy503Error(message, retryAfterSeconds = 5) {
  const err = serverBusyError(message);
  err.status = 503;
  err.retryAfterSeconds = retryAfterSeconds;
  return err;
}

/**
 * Global memory budget tracker with RSS reservations, headroom calculation,
 * and pressure-triggered cache trimming.
 */
export class MemoryBudget {
  constructor({
    limitBytes = memoryBytes,
    headroomRatio = DEFAULT_HEADROOM_RATIO,
    criticalRatio = DEFAULT_CRITICAL_RATIO,
    getResourceState = null,
    trimCaches = (factor) => cacheRegistry.trimAll(factor),
    trimCooldownMs = DEFAULT_TRIM_COOLDOWN_MS,
    now = () => Date.now()
  } = {}) {
    this._limitBytes = limitBytes;
    this._headroomRatio = headroomRatio;
    this._criticalRatio = criticalRatio;
    this._customResourceState = typeof getResourceState === 'function';
    this._getResourceState = this._customResourceState ? getResourceState : () => resourceSnapshot();
    this._trimCaches = trimCaches;
    this._trimCooldownMs = trimCooldownMs;
    this._now = now;

    this._reservations = new Map();
    this._nextReservationId = 1;
    this._reservedBytes = 0;
    this._trimCount = 0;
    this._lastTrimAt = 0;
    this._throttledCount = 0;
    this._rejectedCount = 0;
  }

  get limitBytes() {
    return this._limitBytes;
  }

  get reservedBytes() {
    return this._reservedBytes;
  }

  isLowRam() {
    return Number.isFinite(this._limitBytes) && this._limitBytes > 0 && this._limitBytes <= LOW_RAM_THRESHOLD_BYTES;
  }

  _readState() {
    const state = this._getResourceState?.() || {};
    const workingBytes = Number.isFinite(state.workingBytes)
      ? Math.max(0, state.workingBytes)
      : process.memoryUsage.rss();
    const finiteLimit = Number.isFinite(this._limitBytes) && this._limitBytes > 0;
    const isCritical = state.pressureLevel === 'critical'
      || (finiteLimit && workingBytes >= this._limitBytes * this._criticalRatio)
      || (!this._customResourceState && memoryPressureLevel() === 'critical');
    const isPressured = isCritical
      || Boolean(state.pressured)
      || state.pressureLevel === 'elevated'
      || (!this._customResourceState && underMemoryPressure());
    const pressureLevel = isCritical ? 'critical' : (isPressured ? 'elevated' : 'normal');
    return { state, workingBytes, finiteLimit, pressureLevel, pressured: isPressured };
  }

  headroomBytes() {
    const { workingBytes, finiteLimit } = this._readState();
    if (!finiteLimit) return Infinity;
    return Math.floor(this._limitBytes * this._headroomRatio) - workingBytes - this._reservedBytes;
  }

  pressureLevel() {
    return this._readState().pressureLevel;
  }

  isPressured() {
    return this._readState().pressured;
  }

  canFit(estimatedBytes) {
    const need = Math.max(0, Number(estimatedBytes) || 0);
    if (need === 0) return true;
    const headroom = this.headroomBytes();
    if (!Number.isFinite(headroom)) return true;
    return need <= headroom;
  }

  tryMakeRoom(estimatedBytes, factor = 0.25) {
    if (this.canFit(estimatedBytes)) return true;
    const now = this._now();
    if (this._lastTrimAt === 0 || now - this._lastTrimAt >= this._trimCooldownMs) {
      this._lastTrimAt = now;
      this._trimCount += 1;
      try {
        this._trimCaches(factor);
      } catch {
        /* best-effort cache trim */
      }
    }
    return this.canFit(estimatedBytes);
  }

  recordThrottle() {
    this._throttledCount += 1;
  }

  recordRejection() {
    this._rejectedCount += 1;
  }

  reserve({ lane, name, estimatedRssMb = 0 } = {}) {
    const bytes = Math.max(0, Math.round((Number(estimatedRssMb) || 0) * MB));
    const id = this._nextReservationId++;
    this._reservations.set(id, {
      id,
      lane: String(lane || ''),
      name: String(name || ''),
      bytes,
      startedAt: this._now()
    });
    this._reservedBytes += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = this._reservations.get(id);
      if (entry) {
        this._reservations.delete(id);
        this._reservedBytes = Math.max(0, this._reservedBytes - entry.bytes);
      }
    };
  }

  snapshot() {
    const { state, workingBytes, finiteLimit, pressureLevel, pressured } = this._readState();
    const targetLimitBytes = finiteLimit ? Math.floor(this._limitBytes * this._headroomRatio) : null;
    const headroom = finiteLimit ? targetLimitBytes - workingBytes - this._reservedBytes : null;
    const children = Array.isArray(state.children) ? state.children : [];
    const actualChildRssBytes = children.reduce(
      (sum, child) => sum + (Number.isFinite(child?.rss) ? child.rss : 0),
      0
    );
    return {
      limitBytes: finiteLimit ? this._limitBytes : null,
      limitMb: finiteLimit ? Math.floor(this._limitBytes / MB) : null,
      targetLimitBytes,
      workingBytes,
      reservedBytes: this._reservedBytes,
      reservedMb: Number((this._reservedBytes / MB).toFixed(1)),
      headroomBytes: headroom,
      headroomMb: headroom === null ? null : Number((headroom / MB).toFixed(1)),
      pressureLevel,
      pressured,
      activeReservations: this._reservations.size,
      actualChildRssBytes,
      trimCount: this._trimCount,
      throttledCount: this._throttledCount,
      rejectedCount: this._rejectedCount
    };
  }
}

function createLaneState(max, maxQueue) {
  return {
    max,
    maxQueue,
    active: 0,
    activeTasks: [],
    queue: [],
    completed: 0,
    failed: 0,
    deferred: 0,
    rejected: 0,
    timedOut: 0,
    maxWaitMs: 0
  };
}

/**
 * Unified Heavy Task Dispatcher coordinating four priority/isolation lanes:
 * - `interactive-io`: downloads/fbc, covers/sharp, 7z, samples (high priority; clamps to 1 under pressure; 503 at critical >= 92%)
 * - `catalog-write`: indexing, projection, catalog-counts, merge-series, portable-restore (strict concurrency = 1)
 * - `file-mutation`: book-write-process (concurrency = 1; mutually exclusive with catalog-write on <= 2 GiB RAM)
 * - `maintenance`: db-maintenance, prewarm, cover-thumb GC (concurrency = 1; defers while interactive-io is active or memory is tight)
 */
export class HeavyTaskDispatcher {
  constructor({
    budget = null,
    slots = workerSlots,
    interactiveMax = null,
    maxQueues = {},
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    now = () => Date.now()
  } = {}) {
    this._budget = budget || new MemoryBudget({ now });
    this._slots = Math.max(1, Math.trunc(Number(slots) || 1));
    this._pollIntervalMs = Math.max(5, Math.trunc(Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS));
    this._now = now;
    this._pollTimer = null;

    const resolvedInteractiveMax = Number.isFinite(Number(interactiveMax)) && Number(interactiveMax) >= 1
      ? Math.trunc(Number(interactiveMax))
      : Math.max(1, Math.min(this._slots, 4));

    this._lanes = {
      'interactive-io': createLaneState(resolvedInteractiveMax, maxQueues['interactive-io'] ?? 200),
      'catalog-write': createLaneState(1, maxQueues['catalog-write'] ?? 64),
      'file-mutation': createLaneState(1, maxQueues['file-mutation'] ?? 64),
      'maintenance': createLaneState(1, maxQueues['maintenance'] ?? 256)
    };
  }

  get budget() {
    return this._budget;
  }

  hasActiveInteractive() {
    const lane = this._lanes['interactive-io'];
    return lane.active > 0 || lane.queue.length > 0;
  }

  _effectiveLaneMax(laneName) {
    const lane = this._lanes[laneName];
    if (laneName === 'interactive-io') {
      if (this._budget.isPressured()) return 1;
      return lane.max;
    }
    return lane.max;
  }

  _canAdmit(laneName, entry) {
    const lane = this._lanes[laneName];
    const now = this._now();
    const estimatedBytes = Math.max(0, Math.round(entry.estimatedRssMb * MB));

    if (laneName === 'interactive-io') {
      const pressure = this._budget.pressureLevel();
      if (pressure === 'critical') {
        this._budget.tryMakeRoom(estimatedBytes, 0.25);
        if (this._budget.pressureLevel() === 'critical') {
          return { action: 'reject', reason: 'critical_memory_pressure' };
        }
      }

      let fits = this._budget.canFit(estimatedBytes);
      if (!fits) {
        fits = this._budget.tryMakeRoom(estimatedBytes, 0.25);
      }

      const constrained = this._budget.isPressured() || !fits;
      const limit = constrained ? 1 : lane.max;
      if (lane.active < limit) {
        if (constrained && !entry.recordedThrottle) {
          entry.recordedThrottle = true;
          this._budget.recordThrottle();
        }
        return { action: 'admit' };
      }
      if (constrained && !entry.recordedThrottle) {
        entry.recordedThrottle = true;
        this._budget.recordThrottle();
      }
      return { action: 'wait' };
    }

    // All non-interactive lanes have strict concurrency = 1.
    if (lane.active >= lane.max) {
      return { action: 'wait' };
    }

    // Low-RAM mutual exclusion between catalog-write and file-mutation.
    if (this._budget.isLowRam()) {
      if (laneName === 'catalog-write' && this._lanes['file-mutation'].active > 0) {
        return { action: 'defer', reason: 'low_ram_mutual_exclusion', budgetThrottled: false };
      }
      if (laneName === 'file-mutation' && this._lanes['catalog-write'].active > 0) {
        return { action: 'defer', reason: 'low_ram_mutual_exclusion', budgetThrottled: false };
      }
    }

    // Initialize per-task deferral deadline once the task reaches the front of its lane.
    if (entry.maxDelayMs != null && entry.deferDeadline === null) {
      entry.deferDeadline = now + Math.max(0, entry.maxDelayMs);
    }

    const deadlineReached = entry.deferDeadline !== null && now >= entry.deferDeadline;

    if (laneName === 'maintenance') {
      const interactiveBusy = this.hasActiveInteractive();
      const externalBusy = typeof entry.shouldDefer === 'function' ? Boolean(entry.shouldDefer()) : false;
      const pressured = this._budget.isPressured();
      let fits = this._budget.canFit(estimatedBytes);
      if (!fits) {
        fits = this._budget.tryMakeRoom(estimatedBytes, 0.25);
      }
      const memoryTight = pressured || !fits;
      if (interactiveBusy || externalBusy || memoryTight) {
        if (deadlineReached && entry.forceAfterMaxDelay) {
          return { action: 'admit' };
        }
        return { action: 'defer', reason: memoryTight ? 'memory_budget' : 'interactive_or_pressure', budgetThrottled: memoryTight };
      }
      return { action: 'admit' };
    }

    // catalog-write and file-mutation memory admission: trim first, then defer cleanly if still tight.
    const pressure = this._budget.pressureLevel();
    let fits = this._budget.canFit(estimatedBytes);
    if (!fits || pressure === 'critical') {
      fits = this._budget.tryMakeRoom(estimatedBytes, 0.25);
    }
    const stillCritical = this._budget.pressureLevel() === 'critical';
    if (!fits || stillCritical) {
      if (deadlineReached && entry.forceAfterMaxDelay) {
        return { action: 'admit' };
      }
      return { action: 'defer', reason: 'memory_budget', budgetThrottled: true };
    }

    return { action: 'admit' };
  }

  _schedulePoll() {
    if (this._pollTimer) return;
    const hasQueued = DISPATCHER_LANES.some((lane) => this._lanes[lane].queue.length > 0);
    if (!hasQueued) return;
    this._pollTimer = setTimeout(() => {
      this._pollTimer = null;
      this.drain();
    }, this._pollIntervalMs);
    // Pending promises alone do not keep a CLI process alive. Cleared when the queue drains.
  }

  _clearPollIfIdle() {
    if (!this._pollTimer) return;
    const hasQueued = DISPATCHER_LANES.some((lane) => this._lanes[lane].queue.length > 0);
    if (!hasQueued) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
  }

  _startEntry(laneName, entry) {
    const lane = this._lanes[laneName];
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
    const waitMs = Math.max(0, this._now() - entry.enqueuedAt);
    if (waitMs > lane.maxWaitMs) lane.maxWaitMs = waitMs;

    lane.active += 1;
    lane.activeTasks.push(entry.name);
    const releaseReservation = this._budget.reserve({
      lane: laneName,
      name: entry.name,
      estimatedRssMb: entry.estimatedRssMb
    });

    Promise.resolve()
      .then(() => entry.fn())
      .then(
        (value) => {
          lane.completed += 1;
          entry.resolve(value);
        },
        (error) => {
          lane.failed += 1;
          entry.reject(error);
        }
      )
      .finally(() => {
        releaseReservation();
        lane.active = Math.max(0, lane.active - 1);
        const idx = lane.activeTasks.indexOf(entry.name);
        if (idx !== -1) lane.activeTasks.splice(idx, 1);
        this.drain();
      });
  }

  drain() {
    // Always drain interactive-io first so it preempts background/maintenance lanes.
    let needPoll = false;
    for (const laneName of DISPATCHER_LANES) {
      const lane = this._lanes[laneName];
      while (lane.queue.length > 0) {
        const entry = lane.queue[0];
        const decision = this._canAdmit(laneName, entry);
        if (decision.action === 'admit') {
          lane.queue.shift();
          this._startEntry(laneName, entry);
          continue;
        }
        if (decision.action === 'reject') {
          lane.queue.shift();
          if (entry.timeoutTimer) {
            clearTimeout(entry.timeoutTimer);
            entry.timeoutTimer = null;
          }
          lane.rejected += 1;
          this._budget.recordRejection();
          entry.reject(busy503Error(`${laneName}:${entry.name} rejected under critical memory pressure`));
          continue;
        }
        if (decision.action === 'defer') {
          lane.deferred += 1;
          if (decision.budgetThrottled && !entry.recordedThrottle) {
            entry.recordedThrottle = true;
            this._budget.recordThrottle();
          }
          if (typeof entry.onDefer === 'function') {
            try { entry.onDefer(decision.reason); } catch { /* ignore */ }
          }
          needPoll = true;
        } else {
          needPoll = true;
        }
        break;
      }
    }
    if (needPoll) this._schedulePoll();
    else this._clearPollIfIdle();
  }

  run(laneName, name, fn, opts = {}) {
    if (!isValidLane(laneName)) {
      return Promise.reject(new TypeError(`Unknown dispatcher lane: "${laneName}"`));
    }
    if (typeof fn !== 'function') {
      return Promise.reject(new TypeError('Task function is required'));
    }

    const lane = this._lanes[laneName];
    const taskName = String(name || laneName);
    const estimatedRssMb = opts.estimatedRssMb != null
      ? Math.max(0, Number(opts.estimatedRssMb) || 0)
      : DEFAULT_ESTIMATED_RSS_MB[laneName];
    const timeoutMs = opts.timeoutMs != null && Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : null;
    const maxDelayMs = opts.maxDelayMs != null && Number.isFinite(Number(opts.maxDelayMs)) && Number(opts.maxDelayMs) >= 0
      ? Number(opts.maxDelayMs)
      : null;

    return new Promise((resolve, reject) => {
      if (lane.queue.length >= lane.maxQueue) {
        lane.rejected += 1;
        reject(busy503Error(`${laneName}: queue is full`));
        return;
      }

      const entry = {
        name: taskName,
        fn,
        estimatedRssMb,
        maxDelayMs,
        forceAfterMaxDelay: Boolean(opts.forceAfterMaxDelay),
        shouldDefer: typeof opts.shouldDefer === 'function' ? opts.shouldDefer : null,
        onDefer: typeof opts.onDefer === 'function' ? opts.onDefer : null,
        deferDeadline: null,
        enqueuedAt: this._now(),
        recordedThrottle: false,
        timeoutTimer: null,
        resolve,
        reject
      };

      if (timeoutMs !== null) {
        entry.timeoutTimer = setTimeout(() => {
          const idx = lane.queue.indexOf(entry);
          if (idx !== -1) lane.queue.splice(idx, 1);
          lane.timedOut += 1;
          const waitMs = Math.max(0, this._now() - entry.enqueuedAt);
          if (waitMs > lane.maxWaitMs) lane.maxWaitMs = waitMs;
          this._clearPollIfIdle();
          reject(busy503Error(`${laneName}:${taskName} waited too long in queue`));
        }, timeoutMs);
        if (typeof entry.timeoutTimer.unref === 'function') entry.timeoutTimer.unref();
      }

      lane.queue.push(entry);
      this.drain();
    });
  }

  stats() {
    let activeTotal = 0;
    let queuedTotal = 0;
    let deferredTotal = 0;
    let rejectedTotal = 0;
    const lanes = {};
    for (const laneName of DISPATCHER_LANES) {
      const lane = this._lanes[laneName];
      activeTotal += lane.active;
      queuedTotal += lane.queue.length;
      deferredTotal += lane.deferred;
      rejectedTotal += lane.rejected;
      lanes[laneName] = {
        active: lane.active,
        queued: lane.queue.length,
        max: lane.max,
        effectiveMax: this._effectiveLaneMax(laneName),
        maxQueue: lane.maxQueue,
        completed: lane.completed,
        failed: lane.failed,
        deferred: lane.deferred,
        rejected: lane.rejected,
        timedOut: lane.timedOut,
        maxWaitMs: lane.maxWaitMs,
        activeTasks: lane.activeTasks.slice()
      };
    }
    const memoryBudget = this._budget.snapshot();
    return {
      lowRamMode: this._budget.isLowRam(),
      activeTotal,
      queuedTotal,
      deferredTotal,
      throttledTotal: memoryBudget.throttledCount,
      rejectedTotal,
      lanes,
      memoryBudget
    };
  }

  dispose() {
    if (this._pollTimer) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
    for (const laneName of DISPATCHER_LANES) {
      const lane = this._lanes[laneName];
      for (const entry of lane.queue) {
        if (entry.timeoutTimer) {
          clearTimeout(entry.timeoutTimer);
          entry.timeoutTimer = null;
        }
      }
      lane.queue.length = 0;
    }
  }
}

let defaultDispatcher = new HeavyTaskDispatcher();

export function runDispatchedTask(lane, name, fn, opts) {
  return defaultDispatcher.run(lane, name, fn, opts);
}

export function getDispatcherStats() {
  return defaultDispatcher.stats();
}

export function getMemoryBudgetSnapshot() {
  return defaultDispatcher.budget.snapshot();
}

export function hasActiveInteractiveTasks() {
  return defaultDispatcher.hasActiveInteractive();
}

export function notifyDispatcherResourcesUpdated() {
  defaultDispatcher.drain();
}

registerLimiterRefresh(notifyDispatcherResourcesUpdated);

export function resetDispatcherForTests(opts) {
  defaultDispatcher.dispose();
  defaultDispatcher = new HeavyTaskDispatcher(opts);
  return defaultDispatcher;
}
