import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { initDb, db, createUser, deleteUser, getReadBookIdSet } from '../src/db.js';
import { writePortableBackupFile } from '../src/services/portable-backup.js';
import { registerAdminOperationsRoutes } from '../src/routes/admin/operations.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

test('a worker portable restore invalidates main-process per-user read cache', async (t) => {
  initDb();
  const user = 'restore-cache-user';
  const bookId = '1:restore-cache-book';
  db.prepare("INSERT OR IGNORE INTO sources(id, name, type, path, enabled) VALUES(1, 'restore-cache-src', 'folder', '/restore-cache-src', 1)").run();
  db.prepare(`
    INSERT OR REPLACE INTO books(id, title, authors, lib_id, archive_name, file_name, ext, deleted, source_id)
    VALUES(?, 'Restore cache book', 'Restore, Author', 'restore-cache-lib', 'a.zip', 'restore-cache.fb2', 'fb2', 0, 1)
  `).run(bookId);
  createUser({ username: user, password: 'RestoreCache1!' });
  db.prepare('INSERT OR IGNORE INTO read_books(username, book_id) VALUES(?, ?)').run(user, bookId);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-cache-'));
  const file = path.join(dir, 'backup.jsonl.gz');
  try {
    await writePortableBackupFile(file, { appVersion: 'test' });

    // Remove the user and their read row, then warm the (now empty) read cache in this process.
    db.prepare('DELETE FROM read_books WHERE username = ?').run(user);
    deleteUser(user);
    assert.equal(getReadBookIdSet(user).size, 0, 'empty read set is cached before the restore');

    const app = express();
    app.use((req, _res, next) => {
      req.user = { username: 'admin', role: 'admin' };
      req.csrfToken = 'test-csrf';
      next();
    });
    registerAdminOperationsRoutes(app, {
      operationsState: {},
      getOperationsSnapshot: () => ({}),
      clearBookDetailsCache: () => 0,
      buildPublicSettingsExport: () => ({}),
      runRepairMetadata: () => false,
      gracefulExit: () => {}
    });
    const server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => { server.close(); stopQueryWorker(); });

    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/operations/portable-restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: fs.readFileSync(file)
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM read_books WHERE username = ?').get(user).c, 1,
      'the restore worker wrote the read row');

    assert.equal(getReadBookIdSet(user).has(bookId), true,
      'main-process read cache must be dropped after the worker restore committed');
  } finally {
    try { deleteUser(user); } catch { /* absent */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
