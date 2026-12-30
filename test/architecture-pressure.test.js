import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { initDb, db, ensureActiveBooksProjection, ensureSchemaIndexes, dropBulkImportIndexes, ensureBulkImportIndexes } from '../src/db.js';
import { searchBooksAsync, getRecentArrivals, getLibrarySections } from '../src/inpx.js';
import { stopQueryWorker } from '../src/services/query-pool.js';
import { memoryPressure, sampleResources } from '../src/services/resource-pressure.js';
import { receiveIndexPressure, reportIndexPressure } from '../src/services/index-pressure.js';
import { getPerfSnapshot, hasActiveRequests } from '../src/services/perf-metrics.js';
import { createTaskLimiter } from '../src/services/heavy-task-limiter.js';
import { runWriteWithRetry } from '../src/services/db-write-queue.js';

test('memory hysteresis, admission and remote pressure release', async () => {
  assert.equal(memoryPressure(85, 100, false), true);
  assert.equal(memoryPressure(80, 100, true), true);
  assert.equal(memoryPressure(71, 100, true), false);
  assert.equal(memoryPressure(80, 100, false), false);
  const child = Object.assign(new EventEmitter(), { connected: true, send: receiveIndexPressure });
  reportIndexPressure(child, () => true);
  child.emit('close');
  assert.equal(hasActiveRequests(), true);
  const limiter = createTaskLimiter({ max: 2, maxQueue: 1, timeoutMs: 2000, constrained: hasActiveRequests });
  const first = await limiter.acquire();
  const second = limiter.acquire();
  assert.equal(limiter.stats().queued, 1);
  receiveIndexPressure({ type: 'index-pressure', busy: false });
  limiter.refresh();
  (await second)();
  first();
  assert.equal(limiter.stats().active, 0);
  let attempts = 0;
  await runWriteWithRetry(() => {
    if (!attempts++) throw Object.assign(Error(), { code: 'SQLITE_BUSY' });
  });
  const { writes } = getPerfSnapshot();
  assert.ok(writes.retry.maxBackoffMs > 0);
  assert.equal(writes.retry.waiting, 0);
  const sample = await sampleResources('missing.db', [{ pid: process.pid, name: 'test' }]);
  assert.equal(sample.walBytes, 0);
  assert.ok(sample.workingBytes >= 0 && sample.cpuCores >= 0);
});

test('both directions across ties, NULL boundary, tail and writes match SQLite order', async t => {
  initDb();
  t.after(() => stopQueryWorker());
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<103)
    INSERT INTO books(id,title,title_sort,author_sort,created_at)
    SELECT i,'title'||(i%4),CASE WHEN i>13 THEN printf('%03d',i/9) END,'author','2026-03-01' FROM n`);
  ensureSchemaIndexes({ sync: true });
  await ensureActiveBooksProjection();
  const indexes = () => db.prepare("SELECT name FROM sqlite_master WHERE type='index'").pluck().all();
  dropBulkImportIndexes();
  assert.ok(indexes().includes('idx_books_title_nocase_id'));
  ensureBulkImportIndexes();
  for (const page of [4,3,2,1,2,3,4,8,7,8,9,10,11,10,9]) {
    if (page === 7) db.exec("UPDATE books SET title_sort = 'zzz' WHERE id = '1'");
    const expected = db.prepare('SELECT id FROM books ORDER BY title_sort ASC, title COLLATE NOCASE ASC, id DESC LIMIT 10 OFFSET ?')
      .pluck().all((page - 1) * 10);
    const result = await searchBooksAsync({ sort: 'title', page, pageSize: 10 });
    assert.deepEqual(result.items.map(item => item.id), expected, 'page ' + page);
  }
  const [sections, recent] = await Promise.all([
    getLibrarySections({ background: true }), getRecentArrivals({}, { background: true })
  ]);
  assert.deepEqual(sections, getLibrarySections());
  assert.deepEqual(recent, getRecentArrivals());
});

test('parent diagnostics observe index throttling without keeping it active', async () => {
  const { EventEmitter } = await import('node:events');
  const { reportIndexPressure, indexingThrottled } = await import('../src/services/index-pressure.js');
  const child = Object.assign(new EventEmitter(), { connected: true, send() {} });
  reportIndexPressure(child, () => true);
  try {
    assert.equal(indexingThrottled(), true);
    assert.equal(hasActiveRequests(), false);
  } finally { child.emit('close'); }
  assert.equal(indexingThrottled(), false);
});
