/**
 * Centralized lightweight write-priority / backpressure helper for background SQLite writers.
 * Combines active HTTP requests, waiting SQLite write retries, and parent-reported index pressure
 * so foreground user mutations win the write lock promptly.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { getWriteRetryStats } from './db-write-queue.js';
import { indexUnderPressure } from './index-pressure.js';
import { hasActiveRequests } from './perf-metrics.js';

const MIN_YIELD_MS = 5;
const MAX_YIELD_MS = 25;
const DEFAULT_YIELD_MS = 10;

/**
 * True when foreground HTTP traffic, waiting SQLite writers, or parent-signaled
 * index pressure indicates background writers should yield at chunk boundaries.
 */
export function shouldYieldToForeground() {
  return hasActiveRequests() || (getWriteRetryStats().waiting > 0) || indexUnderPressure();
}

/**
 * Short bounded yield (5..25 ms) when foreground work is active.
 * Returns true if it yielded via a bounded timer, false otherwise.
 */
export async function yieldIfForegroundBusy(opts = {}) {
  const busy = typeof opts.isBusy === 'function'
    ? Boolean(opts.isBusy())
    : (Boolean(opts.force) || shouldYieldToForeground());
  if (!busy) return false;
  const rawMs = Number(opts.ms ?? DEFAULT_YIELD_MS);
  const ms = Math.max(MIN_YIELD_MS, Math.min(MAX_YIELD_MS, Math.floor(Number.isFinite(rawMs) ? rawMs : DEFAULT_YIELD_MS)));
  await delay(ms);
  return true;
}

/**
 * Adapt chunk/batch size based on the duration of the last write transaction.
 * Shrinks when transactions exceed the slow threshold (default > 40 ms) and recovers
 * gradually when fast (default < 15 ms), never growing while under foreground pressure.
 */
export function computeAdaptiveBatchSize(currentSize, lastTxMs, opts = {}) {
  const min = Math.max(1, Math.floor(Number(opts.min ?? 32) || 1));
  const max = Math.max(min, Math.floor(Number(opts.max ?? 500) || min));
  const targetTxMs = Math.max(1, Number(opts.targetTxMs ?? 30) || 30);
  const slowTxMs = Number.isFinite(Number(opts.slowTxMs))
    ? Number(opts.slowTxMs)
    : Math.max(targetTxMs, Math.round(targetTxMs * 1.33));
  const fastTxMs = Number.isFinite(Number(opts.fastTxMs))
    ? Number(opts.fastTxMs)
    : Math.max(1, Math.round(targetTxMs * 0.5));
  const underPressure = Boolean(opts.underPressure);

  const cur = Math.max(min, Math.min(max, Math.round(Number(currentSize) || max)));
  const txMs = Number(lastTxMs);
  if (!Number.isFinite(txMs) || txMs < 0) {
    return underPressure ? Math.max(min, Math.min(cur, Math.floor(min + (max - min) * 0.25))) : cur;
  }

  if (txMs > slowTxMs) {
    const ratio = Math.min(0.75, Math.max(0.5, targetTxMs / txMs));
    const next = Math.floor(cur * ratio);
    return Math.max(min, Math.min(cur - 1, next));
  }

  if (underPressure) {
    if (txMs > fastTxMs && cur > min) {
      return Math.max(min, Math.floor(cur * 0.75));
    }
    return cur;
  }

  if (txMs < fastTxMs && cur < max) {
    const grown = Math.max(cur + 1, Math.round(cur * 1.25));
    return Math.min(max, grown);
  }

  return cur;
}
