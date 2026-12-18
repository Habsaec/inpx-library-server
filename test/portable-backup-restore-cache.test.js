import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, db, createUser, deleteUser } from '../src/db.js';
import { writePortableBackupFile, importPortableBackup } from '../src/services/portable-backup.js';

test('portable restore reuses table columns and a prepared INSERT across repeated rows', async () => {
  initDb();
  const user = 'pb-restore-cache-perf';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-restore-cache-'));
  const file = path.join(dir, 'backup.jsonl.gz');
  try {
    try { deleteUser(user); } catch { /* absent */ }
    createUser({ username: user, password: 'RestoreCache1!' });
    const insert = db.prepare('INSERT INTO not_recommended_authors(username, author_name) VALUES(?, ?)');
    for (let i = 0; i < 50; i += 1) insert.run(user, `Restore Author ${i}`);
    await writePortableBackupFile(file, { appVersion: 'test' });
    db.prepare('DELETE FROM not_recommended_authors WHERE username = ?').run(user);
    deleteUser(user);

    const originalPrepare = db.prepare;
    let pragmaCalls = 0;
    let insertPrepares = 0;
    db.prepare = function (sql) {
      const text = String(sql);
      if (/^\s*PRAGMA\s+table_info\(not_recommended_authors\)/i.test(text)) pragmaCalls += 1;
      if (/^\s*INSERT\s+(?:OR IGNORE\s+)?INTO\s+not_recommended_authors\b/i.test(text)) insertPrepares += 1;
      return originalPrepare.call(this, sql);
    };
    try {
      await importPortableBackup(file);
    } finally {
      db.prepare = originalPrepare;
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM not_recommended_authors WHERE username = ?').get(user).c, 50);
    assert.ok(pragmaCalls <= 1, `PRAGMA table_info was prepared ${pragmaCalls} times for 50 rows of one table`);
    assert.ok(insertPrepares <= 2, `the INSERT was prepared ${insertPrepares} times for 50 rows of one table`);
  } finally {
    try { deleteUser(user); } catch { /* already absent */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
