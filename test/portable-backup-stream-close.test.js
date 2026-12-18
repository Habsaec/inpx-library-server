import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { initDb } from '../src/db.js';
import { writePortableBackupFile } from '../src/services/portable-backup.js';
import {
  deriveBackupKey,
  newSalt,
  openEncryptedBackup
} from '../src/services/portable-backup-crypto.js';

test('destroying an opened encrypted backup stream destroys its upstream file stream', async (t) => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-enc-stream-'));
  try {
    const file = path.join(dir, 'backup.enc');
    const salt = newSalt();
    await writePortableBackupFile(file, {
      appVersion: 'test',
      encryption: { key: deriveBackupKey('long enough password', salt), salt }
    });

    const sources = [];
    const original = fs.createReadStream;
    t.mock.method(fs, 'createReadStream', (...args) => {
      const stream = original.call(fs, ...args);
      sources.push(stream);
      return stream;
    });

    const input = await openEncryptedBackup(file, 'long enough password');
    assert.ok(sources.length >= 2, 'validation pass and returned pass both create a file stream');
    const lastSource = sources[sources.length - 1];
    const closed = once(input, 'close');
    input.destroy();
    await closed;
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      lastSource.destroyed,
      true,
      'aborting the decipher stream must also destroy the upstream fs.ReadStream (no fd leak until GC)'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
