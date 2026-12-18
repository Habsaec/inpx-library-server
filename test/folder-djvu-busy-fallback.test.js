import test from 'node:test';
import assert from 'node:assert/strict';
import { readDjvuMetadataForIndex } from '../src/folder-indexer.js';
import { serverBusyError } from '../src/services/heavy-task-limiter.js';

test('folder indexing falls back to filename metadata when DjVu metadata limiter is busy', async () => {
  const meta = await readDjvuMetadataForIndex('book.djvu', 'book.djvu', async () => {
    throw serverBusyError('djvu-meta: queue is full');
  });
  assert.equal(meta, null, 'a transient busy rejection must not fail the file metadata extraction');
});

test('non-busy DjVu metadata failures are not swallowed by the fallback', async () => {
  await assert.rejects(
    () => readDjvuMetadataForIndex('book.djvu', 'book.djvu', async () => { throw new Error('boom'); }),
    /boom/
  );
});

test('folder indexing still uses extracted DjVu metadata when the limiter is free', async () => {
  const meta = await readDjvuMetadataForIndex('book.djvu', 'book.djvu', async () => ({ title: 'DjVu Title' }));
  assert.deepEqual(meta, { title: 'DjVu Title' });
});
