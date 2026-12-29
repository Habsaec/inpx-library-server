import { underMemoryPressure } from './resource-pressure.js';
import { workerSlots } from './cache-registry.js';
/**
 * Admission control for heavy work (book extraction / conversion): at most `max` tasks run,
 * up to `maxQueue` wait (each at most `timeoutMs`), the rest are refused at once with a
 * SERVER_BUSY error that the HTTP layer turns into 503 + Retry-After.
 */

export const SERVER_BUSY = 'SERVER_BUSY';

export function serverBusyError(message = 'Server is busy, retry later') {
  const err = new Error(message);
  err.code = SERVER_BUSY;
  return err;
}

export function isServerBusyError(err) {
  return err?.code === SERVER_BUSY;
}

export function resolveDynamicConcurrency(envName, {
  slots = workerSlots,
  fallback = slots,
  min = 1,
  max = 6,
  envMax = 32,
  pressured = underMemoryPressure()
} = {}) {
  if (pressured) return 1;
  const raw = envName ? process.env[envName] : undefined;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number.parseInt(String(raw).trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(min, Math.min(envMax, parsed));
    }
  }
  const base = Number.isFinite(Number(fallback)) ? Math.trunc(Number(fallback)) : Math.trunc(Number(slots) || 1);
  return Math.max(min, Math.min(max, base));
}

function envInt(name, fallback, min, max) {
  const n = Number.parseInt(String(process.env[name] ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function createTaskLimiter({ name, max, maxQueue, timeoutMs, onRelease, constrained = () => false }) {
  let active = 0;
  let rejected = 0;
  let timedOut = 0;
  let maxWaitMs = 0;
  const queue = [];

  const capacity = () => constrained() ? 1 : max;
  function grant() {
    while (active < capacity() && queue.length) {
      const entry = queue.shift();
      clearTimeout(entry.timer);
      const waitMs = Math.max(0, Math.round(performance.now() - entry.enqueuedAt));
      if (waitMs > maxWaitMs) maxWaitMs = waitMs;
      active++;
      entry.start();
    }
  }

  function acquire() {
    return new Promise((resolve, reject) => {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
        (onRelease || grant)();
      };
      const start = () => resolve(release);
      if (!queue.length && active < capacity()) {
        active++;
        start();
        return;
      }
      if (queue.length >= maxQueue) {
        rejected += 1;
        reject(serverBusyError(`${name}: queue is full`));
        return;
      }
      const entry = { start, timer: null, enqueuedAt: performance.now() };
      entry.timer = setTimeout(() => {
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
        timedOut += 1;
        const waitMs = Math.max(0, Math.round(performance.now() - entry.enqueuedAt));
        if (waitMs > maxWaitMs) maxWaitMs = waitMs;
        reject(serverBusyError(`${name}: waited too long in queue`));
      }, timeoutMs);
      queue.push(entry);
    });
  }

  async function run(task) {
    const release = await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  }

  return {
    acquire,
    refresh: grant,
    run,
    stats: () => ({ active, queued: queue.length, max, maxQueue, rejected, timedOut, maxWaitMs })
  };
}

/*
 * Downloads, e-mail and Telegram sends all go through resolveDownload(); one book can need
 * several 7z runs (book, sidecar images, cover). Keeping this below SEVEN_Z_MAX_CONCURRENT (6)
 * leaves 7z slots for catalog covers and the reader while a download wave is queued.
 */
const slots = workerSlots;
// Keep one slot per independent class (a download can need a cover).
// Share spare slots, and wake competing queues when a task finishes.
const media = [];
const refreshHooks = new Set();
function mediaConstrained() {
  return underMemoryPressure() || media.reduce((sum, item) => sum + item.stats().active, 0) >= slots;
}
export function registerLimiterRefresh(fn) {
  if (typeof fn !== 'function') return () => {};
  refreshHooks.add(fn);
  return () => { refreshHooks.delete(fn); };
}
export function refreshMediaLimits() {
  for (const limiter of media) limiter.refresh();
  for (const hook of refreshHooks) {
    try { hook(); } catch { /* ignore */ }
  }
}
export const downloadLimiter = createTaskLimiter({
  name: 'downloads',
  constrained: mediaConstrained, onRelease: refreshMediaLimits,
  max: envInt('DOWNLOAD_MAX_CONCURRENT', Math.min(slots, 4), 1, 64),
  maxQueue: envInt('DOWNLOAD_MAX_QUEUE', 100, 0, 10_000),
  timeoutMs: envInt('DOWNLOAD_QUEUE_TIMEOUT_MS', 120_000, 1_000, 3_600_000)
});

/*
 * On-the-fly PDF/DJVU first-page cover rendering via external CLI tools (pdftoppm/gs/ddjvu).
 * Small concurrency & queue so cover rendering never stalls NAS / Raspberry Pi CPUs.
 */
export const coverRenderLimiter = createTaskLimiter({
  name: 'cover-render',
  constrained: mediaConstrained, onRelease: refreshMediaLimits,
  max: envInt('COVER_RENDER_MAX_CONCURRENT', Math.min(slots, 2), 1, 16),
  maxQueue: envInt('COVER_RENDER_MAX_QUEUE', 16, 0, 1_000),
  timeoutMs: envInt('COVER_RENDER_QUEUE_TIMEOUT_MS', 15_000, 1_000, 120_000)
});

/*
 * Guest book samples run on unauthenticated requests: isolate them from downloadLimiter so a
 * burst of guest traffic cannot starve authenticated downloads, e-mail or Telegram sends.
 */
export const sampleLimiter = createTaskLimiter({
  name: 'samples',
  constrained: mediaConstrained, onRelease: refreshMediaLimits,
  max: envInt('SAMPLE_MAX_CONCURRENT', Math.min(slots, 2), 1, 16),
  maxQueue: envInt('SAMPLE_MAX_QUEUE', 20, 0, 1_000),
  timeoutMs: envInt('SAMPLE_QUEUE_TIMEOUT_MS', 30_000, 1_000, 300_000)
});
media.push(downloadLimiter, coverRenderLimiter, sampleLimiter);
