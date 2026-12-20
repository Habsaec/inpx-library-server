import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, db, addSource, updateSourceIndexedAt, setSetting, getMeta, setMeta } from '../src/db.js';
import { calibreDbFingerprint } from '../src/calibre.js';
import {
  startFolderWatcher, stopFolderWatcher, reconcileFolderWatchers, getFolderWatchConfig, readFolderWatchStatus,
  notifyIndexCompleted
} from '../src/services/folder-watcher.js';
import { isRelevantWatchName } from '../src/services/folder-watch-worker.js';

initDb();

async function waitFor(predicate, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

test('isRelevantWatchName keeps books, archives and directories, drops temp/cover files', () => {
  for (const name of ['a.fb2', 'a.fbd', 'sub/B.FbD', 'sub/B.EPUB', 'x.mobi', 'y.azw3', 'dump.zip', 'dump.7z', 'scan.PDF', 'comic.cbz', 'notes.txt', 'New folder', '', null]) {
    assert.equal(isRelevantWatchName(name), true, String(name));
  }
  for (const name of ['a.fb2.part', 'cover.jpg', 'notes.bak', '.hidden', 'Thumbs.db', 'sub/x.tmp']) {
    assert.equal(isRelevantWatchName(name), false, name);
  }
  assert.equal(isRelevantWatchName('J.R.R. Tolkien', { isDirectory: true }), true, 'dotted directory names are relevant');
  assert.equal(isRelevantWatchName('cover.jpg', { isDirectory: true }), true, 'a directory is not treated as a cover file');
  assert.equal(isRelevantWatchName('J.R.R. Tolkien', { isDirectory: true, eventType: 'change' }), false,
    'a parent-directory change caused by a child cover write must not trigger a full scan');
  assert.equal(isRelevantWatchName('J.R.R. Tolkien', { isMissing: true }), true, 'removal of a dotted directory is relevant');
  assert.equal(isRelevantWatchName('Author.md', { isMissing: true }), true, 'a removed directory named like a markdown file is still relevant');
  assert.equal(isRelevantWatchName('Author.json', { isMissing: true }), true, 'extension alone must not classify a missing directory as metadata');
  assert.equal(isRelevantWatchName('x.part', { isMissing: true }), false, 'temporary files stay irrelevant when missing');
  for (const name of ['Thumbs.db', 'desktop.ini', 'readme.md', 'metadata.json', 'book.fb2~']) {
    assert.equal(isRelevantWatchName(name, { isMissing: true }), false, `routine metadata deletion stays ignored: ${name}`);
  }
});

test('folder watcher triggers an incremental index after a book appears (indexed sources only)', async () => {
  const watched = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-indexed-'));
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-fresh-'));
  const calls = [];
  try {
    const indexed = addSource({ name: 'Watched', type: 'folder', path: watched, fastScan: true });
    updateSourceIndexedAt(indexed.id);
    const neverIndexed = addSource({ name: 'Never indexed', type: 'folder', path: fresh, fastScan: true });

    startFolderWatcher({ trigger: (id) => { calls.push(id); return true; }, quietMs: 400, reconcileMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 1500)); // watcher threads start

    fs.writeFileSync(path.join(watched, 'cover.jpg'), 'x');
    fs.writeFileSync(path.join(fresh, 'Автор - Книга.fb2'), 'x');
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.deepEqual(calls, [], 'cover images and never-indexed sources do not trigger indexing');

    fs.writeFileSync(path.join(watched, 'Автор - Книга.fb2'), 'x');
    assert.ok(await waitFor(() => calls.length > 0, 8000), 'a new book triggers indexing');
    assert.deepEqual([...new Set(calls)], [indexed.id]);
    assert.ok(!calls.includes(neverIndexed.id));
  } finally {
    stopFolderWatcher();
    db.prepare('DELETE FROM sources WHERE path IN (?, ?)').run(watched, fresh);
    fs.rmSync(watched, { recursive: true, force: true });
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

test('admin settings override env defaults; turning watching off stops triggers and publishes status', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-settings-'));
  const calls = [];
  try {
    assert.deepEqual(getFolderWatchConfig(), { enabled: true, quietSec: 120 });
    setSetting('folder_watch_quiet_sec', '45');
    assert.equal(getFolderWatchConfig().quietSec, 45);
    setSetting('folder_watch_quiet_sec', '5'); // вне диапазона → значение по умолчанию
    assert.equal(getFolderWatchConfig().quietSec, 120);

    const source = addSource({ name: 'Status', type: 'folder', path: folder, fastScan: true });
    updateSourceIndexedAt(source.id);
    startFolderWatcher({ trigger: (id) => { calls.push(id); return true; }, quietMs: 300, reconcileMs: 60_000 });
    assert.ok(
      await waitFor(() => readFolderWatchStatus(getMeta).sources[source.id]?.status === 'watching', 8000),
      'status shows the source as watching'
    );

    setSetting('folder_watch_enabled', '0');
    assert.equal(getFolderWatchConfig().enabled, false);
    reconcileFolderWatchers();
    assert.equal(readFolderWatchStatus(getMeta).enabled, false);
    assert.deepEqual(readFolderWatchStatus(getMeta).sources, {});
    fs.writeFileSync(path.join(folder, 'Автор - Книга.fb2'), 'x');
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.deepEqual(calls, [], 'no indexing while watching is off');
  } finally {
    stopFolderWatcher();
    db.prepare("DELETE FROM settings WHERE key IN ('folder_watch_enabled', 'folder_watch_quiet_sec')").run();
    db.prepare('DELETE FROM sources WHERE path = ?').run(folder);
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('Calibre: metadata.db changed since the last index is picked up by polling, not only by fs.watch', async () => {
  const library = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-calibre-'));
  const dbFile = path.join(library, 'metadata.db');
  const calls = [];
  let sourceId = 0;
  try {
    fs.writeFileSync(dbFile, 'calibre');
    const source = addSource({ name: 'Calibre poll', type: 'calibre', path: library });
    sourceId = source.id;
    updateSourceIndexedAt(source.id);
    // Calibre edited the library while the server was down: no fs event will ever come for that.
    setMeta(`calibre_db_fp_${source.id}`, 'stale');

    startFolderWatcher({ trigger: (id) => { calls.push(id); return true; }, quietMs: 300, reconcileMs: 60_000 });
    assert.ok(await waitFor(() => calls.includes(source.id), 5000), 'the startup poll queues an incremental pass');

    // The pass stored the current fingerprint: polls with nothing new must not queue anything.
    setMeta(`calibre_db_fp_${source.id}`, calibreDbFingerprint(fs.statSync(dbFile)));
    calls.length = 0;
    reconcileFolderWatchers();
    reconcileFolderWatchers();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.deepEqual(calls, [], 'unchanged metadata.db → no pass');
  } finally {
    stopFolderWatcher();
    db.prepare('DELETE FROM sources WHERE path = ?').run(library);
    if (sourceId) db.prepare('DELETE FROM meta WHERE key = ?').run(`calibre_db_fp_${sourceId}`);
    fs.rmSync(library, { recursive: true, force: true });
  }
});

test('Calibre: a failed index attempt is retried by the next poll while the stored fingerprint still differs', async () => {
  const library = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-calibre-retry-'));
  const dbFile = path.join(library, 'metadata.db');
  const calls = [];
  let sourceId = 0;
  try {
    fs.writeFileSync(dbFile, 'calibre');
    const source = addSource({ name: 'Calibre retry', type: 'calibre', path: library });
    sourceId = source.id;
    updateSourceIndexedAt(source.id);
    setMeta(`calibre_db_fp_${source.id}`, 'stale');

    startFolderWatcher({ trigger: (id) => { calls.push(id); return true; }, quietMs: 250, reconcileMs: 60_000 });
    assert.ok(await waitFor(() => calls.includes(source.id), 5000), 'the first poll schedules an index attempt');

    // The trigger was accepted but the index failed before storing the new fingerprint.
    // The next reconcile/poll must see live !== stored and arm a new attempt.
    calls.length = 0;
    reconcileFolderWatchers();
    assert.ok(
      await waitFor(() => calls.includes(source.id), 5000),
      'a failed pass must not leave the changed metadata.db permanently unseen'
    );
  } finally {
    stopFolderWatcher();
    db.prepare('DELETE FROM sources WHERE path = ?').run(library);
    if (sourceId) db.prepare('DELETE FROM meta WHERE key = ?').run(`calibre_db_fp_${sourceId}`);
    fs.rmSync(library, { recursive: true, force: true });
  }
});

test('busy indexer: no timer retries; re-trigger only after a successful index completion', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-busy-'));
  let attempts = 0;
  try {
    const source = addSource({ name: 'Busy', type: 'folder', path: folder, fastScan: true });
    updateSourceIndexedAt(source.id);
    startFolderWatcher({ trigger: () => { attempts += 1; return attempts >= 2; }, quietMs: 300, reconcileMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fs.writeFileSync(path.join(folder, 'Автор - Книга.epub'), 'x');
    assert.ok(await waitFor(() => attempts >= 1, 8000), 'first trigger attempt');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(attempts, 1, 'busy indexer (stopped or running) is not retried on a timer');

    notifyIndexCompleted();
    assert.ok(await waitFor(() => attempts >= 2, 5000), 'after a completed index the pending change is picked up');
    const done = attempts;
    notifyIndexCompleted();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(attempts, done, 'nothing pending → completion does not re-trigger');
  } finally {
    stopFolderWatcher();
    db.prepare('DELETE FROM sources WHERE path = ?').run(folder);
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('folder watcher triggers on a moved-in directory whose name contains dots', async () => {
  const watched = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-dotted-'));
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-dotted-src-'));
  const calls = [];
  try {
    const source = addSource({ name: 'Dotted directory watch', type: 'folder', path: watched, fastScan: true });
    updateSourceIndexedAt(source.id);
    const stagedDir = path.join(staging, 'J.R.R. Tolkien');
    fs.mkdirSync(stagedDir);
    fs.writeFileSync(path.join(stagedDir, 'new-book.fb2'), 'x');
    startFolderWatcher({ trigger: (id) => { calls.push(id); return true; }, quietMs: 300, reconcileMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fs.renameSync(stagedDir, path.join(watched, 'J.R.R. Tolkien'));
    assert.ok(await waitFor(() => calls.length > 0, 8000), 'moving a dotted-name directory with a book triggers indexing');
    assert.deepEqual([...new Set(calls)], [source.id]);
  } finally {
    stopFolderWatcher();
    db.prepare('DELETE FROM sources WHERE path = ?').run(watched);
    fs.rmSync(watched, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
});
