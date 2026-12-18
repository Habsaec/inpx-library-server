/**
 * Unit tests for portable-backup-store: encryption key storage, schedule clamping,
 * filename safety, single-flight backup creation, rotation and deletion.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { initDb, setSetting } from '../src/db.js';
import { MIN_PASSWORD_LENGTH } from '../src/services/portable-backup-crypto.js';
import {
  hasBackupPassword,
  setBackupPassword,
  clearBackupPassword,
  getBackupEncryption,
  portableBackupDir,
  getPortableBackupSchedule,
  savePortableBackupSchedule,
  resolvePortableBackupPath,
  listPortableBackups,
  createPortableBackupNow,
  deletePortableBackup,
  isPortableBackupRunning
} from '../src/services/portable-backup-store.js';

test('portable backup password, schedule, creation, rotation and deletion', async () => {
  initDb();
  try {
    clearBackupPassword();
    assert.equal(hasBackupPassword(), false);
    assert.equal(getBackupEncryption(), null);

    assert.throws(
      () => setBackupPassword('short'),
      (err) => err?.code === 'BACKUP_PASSWORD_SHORT'
    );

    const password = 'x'.repeat(MIN_PASSWORD_LENGTH);
    setBackupPassword(password);
    assert.equal(hasBackupPassword(), true);
    const enc = getBackupEncryption();
    assert.ok(Buffer.isBuffer(enc?.key) && enc.key.length > 0);
    assert.ok(Buffer.isBuffer(enc?.salt) && enc.salt.length > 0);

    clearBackupPassword();
    assert.equal(hasBackupPassword(), false);

    savePortableBackupSchedule({ enabled: false, keep: 999 });
    assert.deepEqual(getPortableBackupSchedule(), { enabled: false, keep: 60 });
    savePortableBackupSchedule({ enabled: true, keep: 0 });
    assert.deepEqual(getPortableBackupSchedule(), { enabled: true, keep: 1 });

    assert.ok(resolvePortableBackupPath('inpx-portable-2026-01-01T00-00-00-000Z.jsonl.gz'));
    assert.ok(resolvePortableBackupPath('inpx-portable-2026-01-01T00-00-00-000Z.jsonl.gz.enc'));
    assert.equal(resolvePortableBackupPath('../escape.jsonl.gz'), null);
    assert.equal(resolvePortableBackupPath('sub/inpx-portable-2026-01-01T00-00-00Z.jsonl.gz'), null);
    assert.equal(resolvePortableBackupPath('random.txt'), null);
    assert.equal(await deletePortableBackup('../escape.jsonl.gz'), false);

    const first = await createPortableBackupNow({ reason: 'test-plain', appVersion: '2.19.0' });
    assert.match(first.name, /\.jsonl\.gz$/);
    assert.equal(isPortableBackupRunning(), false);

    setBackupPassword(password);
    await delay(15);
    const second = await createPortableBackupNow({ reason: 'test-enc', appVersion: '2.19.0' });
    assert.match(second.name, /\.jsonl\.gz\.enc$/);

    // keep = 1 rotates out the older plain backup
    const list = await listPortableBackups();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, second.name);
    assert.equal(list[0].encrypted, true);

    assert.equal(await deletePortableBackup(second.name), true);
    assert.deepEqual(await listPortableBackups(), []);
  } finally {
    clearBackupPassword();
    setSetting('portable_backup_enabled', '');
    setSetting('portable_backup_keep', '');
    fs.rmSync(portableBackupDir(), { recursive: true, force: true });
  }
});

test('a stored but unreadable backup key fails closed instead of writing plaintext', async () => {
  initDb();
  try {
    clearBackupPassword();
    setBackupPassword('correct horse battery staple');
    setSetting('backup_key', 'not-an-encrypted-backup-key');
    assert.equal(hasBackupPassword(), true);
    assert.throws(() => getBackupEncryption(), (err) => err?.code === 'BACKUP_KEY_UNAVAILABLE');
    await assert.rejects(() => createPortableBackupNow({ reason: 'broken-key-test' }),
      (err) => err?.code === 'BACKUP_KEY_UNAVAILABLE');
    assert.deepEqual(await listPortableBackups(), [], 'no plaintext backup file is created');

    clearBackupPassword();
    assert.equal(getBackupEncryption(), null);
    const plain = await createPortableBackupNow({ reason: 'after-clear-test' });
    assert.match(plain.name, /\.jsonl\.gz$/, 'plain backups still work after clearing the password');
    await deletePortableBackup(plain.name);
  } finally {
    clearBackupPassword();
    fs.rmSync(portableBackupDir(), { recursive: true, force: true });
  }
});
