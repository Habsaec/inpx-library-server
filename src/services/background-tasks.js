import { getWriteRetryStats } from './db-write-queue.js';
import { setTimeout as delay } from 'node:timers/promises';
import { withQueryContext } from './query-pool.js';
import { coverRenderLimiter, downloadLimiter, sampleLimiter } from './heavy-task-limiter.js';

const durations = new Map();
const jobs = new Map();
let busy = () => false;
let tail = Promise.resolve();
let active = null;
const stats = { completed: 0, failed: 0, merged: 0, deferred: 0, maxRunMs: 0 };

export function setBackgroundPressure(check) { busy = check; }

export function backgroundStats() {
  const limits = [coverRenderLimiter, downloadLimiter, sampleLimiter].map(limiter => limiter.stats());
  return { ...stats, lastRunMs: Object.fromEntries(durations), active, pending: jobs.size, cover: limits[0], download: limits[1], sample: limits[2] };
}

// Only for finite maintenance jobs. Never wait here for work submitted to this queue.
export function runBackgroundTask(name, task, maxDelayMs = 15_000) {
  if (jobs.has(name)) {
    stats.merged++;
    return jobs.get(name);
  }
  const deadline = Date.now() + maxDelayMs;
  const job = tail.then(async () => {
    while (Date.now() < deadline && (busy() || getWriteRetryStats().waiting ||
      [coverRenderLimiter, downloadLimiter, sampleLimiter].some(limiter => limiter.stats().active))) {
      stats.deferred++;
      await delay(Math.min(500, deadline - Date.now()), undefined, { ref: false });
    }
    active = name;
    const start = Date.now();
    try {
      const result = await withQueryContext({ priority: 'background' }, task);
      stats.completed++;
      return result;
    } catch (error) {
      stats.failed++;
      throw error;
    } finally {
      const elapsed = Date.now() - start;
      durations.set(name.split(':')[0], elapsed);
      stats.maxRunMs = Math.max(stats.maxRunMs, elapsed);
      active = null;
    }
  }).finally(() => jobs.delete(name));
  jobs.set(name, job);
  tail = job.catch(() => {});
  return job;
}
