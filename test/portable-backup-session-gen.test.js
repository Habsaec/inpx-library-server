import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { initDb, db, deleteUser } from '../src/db.js';
import { importPortableBackup, PORTABLE_BACKUP_FORMAT } from '../src/services/portable-backup.js';

test('portable restore gives users a fresh session generation and replaceUsers bumps it', async () => {
  initDb();
  const username = 'pb-session-gen-user';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-session-gen-'));
  const file = path.join(dir, 'backup.jsonl.gz');
  try { deleteUser(username); } catch { /* absent */ }
  // The backup may contain the old session_gen (or none); export drops it, restore must never trust it.
  const header = JSON.stringify({ format: PORTABLE_BACKUP_FORMAT, version: 1 });
  const user = JSON.stringify({
    t: 'user',
    r: { username, password_hash: 'hash', role: 'user', email: '', session_gen: 12345 }
  });
  fs.writeFileSync(file, gzipSync(`${header}\n${user}\n`));
  const genOf = () => db.prepare('SELECT session_gen AS g FROM users WHERE username = ?').get(username)?.g;

  try {
    await importPortableBackup(file);
    const gen1 = genOf();
    assert.ok(gen1 > 0, 'restored account must not get session_gen = 0');
    assert.notEqual(gen1, 12345, 'session_gen from the backup file is not trusted');

    deleteUser(username);
    await importPortableBackup(file);
    const gen2 = genOf();
    assert.ok(gen2 > 0);
    assert.notEqual(gen2, gen1, 'delete + re-import must invalidate cookies of the previous account');

    await importPortableBackup(file, { replaceUsers: true });
    const gen3 = genOf();
    assert.notEqual(gen3, gen2, 'replaceUsers must invalidate sessions issued before the replacement');
  } finally {
    try { deleteUser(username); } catch { /* already absent */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
