/**
 * Non-blocking SQLite write resilience layer:
 * - `runWriteWithRetry`: async retry wrapper for HTTP user mutations that hit
 *   `SQLITE_BUSY` / `SQLITE_BUSY_SNAPSHOT` under the 50 ms HTTP `busy_timeout`.
 *   Yields to the event loop via `setTimeout` between attempts instead of
 *   blocking synchronously, and rethrows when attempts are exhausted so the
 *   Express 503 error handler still runs.
 * - `createBatchedWriteQueue`: bounded FIFO buffer for non-critical background
 *   writes (`system_events`, `user_activity_log`) flushed in a single SQLite
 *   transaction on batch size or timer, with `drainDbWriteQueue` for shutdown.
 */

const SQLITE_BUSY_RE = /^SQLITE_BUSY(?:_|$)/;
const BACKOFF_SAMPLE_LIMIT = 64;
const MAX_RETRY_TAGS = 64;

const retryStats = { waiting: 0, retries: 0, exhausted: 0, totalBackoffMs: 0, maxBackoffMs: 0 };
const backoffSamples = [];
const retryByTag = new Map();

function quantile(values, q) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return Number(sorted[pos].toFixed(2));
}

function getOrCreateRetryTag(tag) {
  const key = typeof tag === 'string' ? tag.trim().slice(0, 64) : '';
  if (!key) return null;
  let entry = retryByTag.get(key);
  if (entry) return entry;
  if (retryByTag.size >= MAX_RETRY_TAGS) {
    const oldest = retryByTag.keys().next().value;
    if (oldest !== undefined) retryByTag.delete(oldest);
  }
  entry = { retries: 0, exhausted: 0, maxBackoffMs: 0 };
  retryByTag.set(key, entry);
  return entry;
}

export function getWriteRetryStats() {
  const byTag = {};
  for (const [key, entry] of retryByTag.entries()) {
    byTag[key] = { ...entry };
  }
  return {
    ...retryStats,
    p95BackoffMs: quantile(backoffSamples, 0.95),
    p99BackoffMs: quantile(backoffSamples, 0.99),
    byTag,
  };
}

const registeredQueues = new Set();

export function isSqliteBusyError(error) {
  return Boolean(error && typeof error.code === 'string' && SQLITE_BUSY_RE.test(error.code));
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Run a SQLite write callback with non-blocking async retries on `SQLITE_BUSY*`.
 * Rethrows non-busy errors immediately and rethrows the final busy error once
 * `maxAttempts` is exhausted.
 */
export async function runWriteWithRetry(
  fn,
  {
    maxAttempts = 5,
    baseDelayMs = 15,
    maxDelayMs = 200,
    jitter = true,
    tag = '',
  } = {},
) {
  const limit = Math.max(1, Math.floor(Number(maxAttempts) || 1));
  const base = Math.max(0, Number(baseDelayMs) || 0);
  const cap = Math.max(base, Number(maxDelayMs) || base);
  const tagStats = getOrCreateRetryTag(tag);

  for (let attempt = 1; attempt <= limit; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      if (attempt >= limit) {
        retryStats.exhausted++;
        if (tagStats) tagStats.exhausted++;
        throw error;
      }
      const exp = Math.min(cap, base * (2 ** (attempt - 1)));
      const delay = jitter && exp > 0
        ? Math.min(cap, Math.max(1, Math.round(exp * (0.75 + Math.random() * 0.5))))
        : exp;
      retryStats.retries++;
      if (tagStats) tagStats.retries++;
      retryStats.waiting++;
      const started = performance.now();
      try { await sleep(delay); } finally {
        const elapsed = Math.round(performance.now() - started);
        retryStats.totalBackoffMs += elapsed;
        retryStats.maxBackoffMs = Math.max(elapsed, retryStats.maxBackoffMs);
        backoffSamples.push(elapsed);
        if (backoffSamples.length > BACKOFF_SAMPLE_LIMIT) backoffSamples.shift();
        if (tagStats) tagStats.maxBackoffMs = Math.max(elapsed, tagStats.maxBackoffMs);
        retryStats.waiting--;
      }
    }
  }
}

/**
 * Bounded async write queue that coalesces non-critical background writes into
 * batched transactions with `SQLITE_BUSY` retry.
 */
export function createBatchedWriteQueue(
  flushBatch,
  {
    name = 'unnamed',
    batchSize = 50,
    flushIntervalMs = 500,
    maxBuffer = 2000,
    retry = { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 250 },
    onError = null,
    register = true,
  } = {},
) {
  const effectiveBatchSize = Math.max(1, Math.floor(Number(batchSize) || 50));
  const effectiveIntervalMs = Math.max(1, Math.floor(Number(flushIntervalMs) || 500));
  const effectiveMaxBuffer = Math.max(effectiveBatchSize, Math.floor(Number(maxBuffer) || 2000));

  const buffer = [];
  let timer = null;
  let immediateHandle = null;
  let flushing = null;
  let droppedCount = 0;
  let flushedCount = 0;
  let failedBatches = 0;

  function clearScheduledTimers() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (immediateHandle !== null) {
      clearImmediate(immediateHandle);
      immediateHandle = null;
    }
  }

  function scheduleFlushSoon() {
    if (flushing || immediateHandle !== null) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    immediateHandle = setImmediate(() => {
      immediateHandle = null;
      void runFlushLoop();
    });
    immediateHandle.unref?.();
  }

  function scheduleFlushTimer() {
    if (flushing || timer !== null || immediateHandle !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void runFlushLoop();
    }, effectiveIntervalMs);
    timer.unref?.();
  }

  async function runFlushLoop() {
    if (flushing) return flushing;
    if (buffer.length === 0) return;

    const promise = (async () => {
      clearScheduledTimers();
      while (buffer.length > 0) {
        const batch = buffer.splice(0, effectiveBatchSize);
        try {
          await runWriteWithRetry(() => flushBatch(batch), { ...retry, tag: retry?.tag || name });
          flushedCount += batch.length;
        } catch (error) {
          failedBatches += 1;
          if (typeof onError === 'function') {
            try {
              onError(error, batch);
            } catch {
              // Isolate error reporter failures.
            }
          }
        }
      }
    })().finally(() => {
      flushing = null;
      if (buffer.length >= effectiveBatchSize) {
        scheduleFlushSoon();
      } else if (buffer.length > 0) {
        scheduleFlushTimer();
      }
    });

    flushing = promise;
    return promise;
  }

  function enqueue(item) {
    if (buffer.length >= effectiveMaxBuffer) {
      buffer.shift();
      droppedCount += 1;
    }
    buffer.push(item);
    if (buffer.length >= effectiveBatchSize) {
      scheduleFlushSoon();
    } else {
      scheduleFlushTimer();
    }
    return true;
  }

  async function flush() {
    clearScheduledTimers();
    while (flushing || buffer.length > 0) {
      if (flushing) {
        await flushing;
      } else {
        await runFlushLoop();
      }
    }
  }

  /**
   * Synchronously flush buffered items (used for read-your-writes consistency
   * and deterministic synchronous tests). If SQLite is temporarily busy, items
   * are returned to the front of the queue and retried asynchronously.
   */
  function flushSync() {
    clearScheduledTimers();
    if (buffer.length === 0) return true;
    while (buffer.length > 0) {
      const batch = buffer.splice(0, effectiveBatchSize);
      try {
        flushBatch(batch);
        flushedCount += batch.length;
      } catch (error) {
        if (isSqliteBusyError(error)) {
          buffer.unshift(...batch);
          scheduleFlushTimer();
          return false;
        }
        failedBatches += 1;
        if (typeof onError === 'function') {
          try {
            onError(error, batch);
          } catch {
            // Isolate error reporter failures.
          }
        }
        return false;
      }
    }
    return true;
  }

  async function drain(timeoutMs = 5000) {
    clearScheduledTimers();
    if (buffer.length === 0 && !flushing) {
      return { drained: true, remaining: 0 };
    }
    const deadlineMs = Math.max(0, Math.floor(Number(timeoutMs) || 0));
    if (deadlineMs === 0) {
      await flush();
      return { drained: buffer.length === 0 && !flushing, remaining: buffer.length };
    }
    let timeoutHandle = null;
    try {
      await Promise.race([
        flush(),
        new Promise((resolve) => {
          timeoutHandle = setTimeout(resolve, deadlineMs);
          timeoutHandle.unref?.();
        }),
      ]);
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    }
    return { drained: buffer.length === 0 && !flushing, remaining: buffer.length };
  }

  function clear() {
    clearScheduledTimers();
    const count = buffer.length;
    buffer.length = 0;
    return count;
  }

  function dropWhere(predicate) {
    if (typeof predicate !== 'function' || buffer.length === 0) return 0;
    let removed = 0;
    let writeIdx = 0;
    for (let i = 0; i < buffer.length; i++) {
      if (predicate(buffer[i])) {
        removed += 1;
      } else {
        buffer[writeIdx++] = buffer[i];
      }
    }
    buffer.length = writeIdx;
    if (buffer.length === 0) {
      clearScheduledTimers();
    }
    return removed;
  }

  function stats() {
    return {
      name,
      buffered: buffer.length,
      inFlight: Boolean(flushing),
      flushedCount,
      droppedCount,
      failedBatches,
      batchSize: effectiveBatchSize,
      flushIntervalMs: effectiveIntervalMs,
      maxBuffer: effectiveMaxBuffer,
    };
  }

  function dispose() {
    clearScheduledTimers();
    registeredQueues.delete(queue);
  }

  const queue = {
    enqueue,
    flush,
    flushSync,
    drain,
    clear,
    dropWhere,
    stats,
    dispose,
  };

  if (register) {
    registeredQueues.add(queue);
  }

  return queue;
}

/**
 * Drain all registered batched DB write queues before closing SQLite on shutdown.
 */
export async function drainDbWriteQueue(timeoutMs = 5000) {
  const queues = [...registeredQueues];
  if (queues.length === 0) {
    return { drained: true, remaining: 0 };
  }
  const results = await Promise.all(queues.map((queue) => queue.drain(timeoutMs)));
  return {
    drained: results.every((r) => r.drained),
    remaining: results.reduce((sum, r) => sum + r.remaining, 0),
  };
}

export function getDbWriteQueueStats() {
  return [...registeredQueues].map((queue) => queue.stats());
}
