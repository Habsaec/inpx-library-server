// node scripts/bench-catalog-latency.mjs [books] [--indexed] [--backward] — synthetic data only, isolated from library.db.
import '../test/test-env.js';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { initDb, db, ensureActiveBooksProjection } from '../src/db.js';
import { searchBooksAsync } from '../src/inpx.js';
import { stopQueryWorker } from '../src/services/query-pool.js';
import { flushSystemEventsQueue, logSystemEvent, setSystemEventsAsyncMode } from '../src/services/system-events.js';

const books = Number(process.argv[2] ?? 100000);
assert.ok(Number.isInteger(books) && books >= 10000 && books <= 1000000);
initDb();
db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
  INSERT INTO books(id,title,title_sort,author_sort)
  SELECT i,printf('Title%07d',i),printf('title%07d',i),'writer' FROM n`).run(books);
if (process.argv.includes('--indexed')) db.exec('CREATE INDEX IF NOT EXISTS idx_books_title_nocase_id ON books(title_sort ASC, title COLLATE NOCASE ASC, id DESC)');
db.exec('ANALYZE');
await ensureActiveBooksProjection();
const pageSize = 24;
const first = Math.floor(books * 0.432 / pageSize);
for (let run = 1; run <= 3; run++) {
  const started = performance.now();
  for (let i = 0; i < 20; i++) {
    const page = first + (process.argv.includes('--backward') ? 19 - i : i);
    const result = await searchBooksAsync({ page, pageSize, sort: 'title' });
    assert.deepEqual(result.items.map(item => +item.id),
      Array.from({ length: pageSize }, (_, index) => (page - 1) * pageSize + index + 1));
  }
  console.log({ books, first, run, pages: 20, elapsedMs: Math.round(performance.now() - started) });
}
stopQueryWorker();

// Hold an independent writer lock and measure timer gaps while the event is flushed.
const blocker = new Worker(`
  const { parentPort, workerData } = require('node:worker_threads');
  const db = new (require('better-sqlite3'))(workerData);
  db.exec('BEGIN IMMEDIATE');
  parentPort.postMessage(true);
  setTimeout(() => db.close(), 300);
`, { eval: true, workerData: db.name });
await once(blocker, 'message');
db.pragma('busy_timeout=50');
setSystemEventsAsyncMode(true);
let last = performance.now();
let maxGapMs = 0;
function tick() {
  const now = performance.now();
  maxGapMs = Math.max(maxGapMs, now - last);
  last = now;
}
const timer = setInterval(tick, 5);
try {
  logSystemEvent('warn', 'test', 'bench-log-lock');
  await flushSystemEventsQueue();
  tick();
  assert.ok(db.prepare("SELECT 1 FROM system_events WHERE message='bench-log-lock'").get());
  console.log({ maxGapMs: Math.round(maxGapMs) });
} finally {
  clearInterval(timer);
}
