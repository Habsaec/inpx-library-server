import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupStaleTempEntriesSync } from '../src/conversion.js';

test('startup temp cleanup covers all owned data/tmp prefixes and stray restore archives, leaves foreign entries', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-temp-cleanup-'));
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const fresh = new Date(Date.now() - 5 * 60 * 1000);
  const staleDirs = ['job-old', 'email-batch-old', 'inpx-zip-old', 'inpx-cover-old', 'fbc-update-old', 'cssdump-old', 'cfgcheck-old', 'cfgcur-old'];
  const freshDirs = ['job-fresh', 'inpx-cover-fresh'];
  const keepDirs = ['foreign-dir', '.restore-old'];
  try {
    for (const name of [...staleDirs, ...freshDirs, ...keepDirs]) fs.mkdirSync(path.join(base, name));
    for (const name of ['portable-restore-123.gz', 'portable-restore-fresh.gz', 'foreign-file.txt']) {
      fs.writeFileSync(path.join(base, name), 'x');
    }
    for (const name of [...staleDirs, ...keepDirs, 'portable-restore-123.gz', 'foreign-file.txt']) {
      fs.utimesSync(path.join(base, name), old, old);
    }
    for (const name of freshDirs) fs.utimesSync(path.join(base, name), fresh, fresh);
    fs.utimesSync(path.join(base, 'portable-restore-fresh.gz'), fresh, fresh);

    const cleaned = cleanupStaleTempEntriesSync(base, { now: Date.now(), maxAgeMs: 60 * 60 * 1000 });
    assert.equal(cleaned, staleDirs.length + 1, 'removes all 8 owned stale directories plus the stale restore archive');
    for (const name of staleDirs) assert.equal(fs.existsSync(path.join(base, name)), false, `${name} removed`);
    assert.equal(fs.existsSync(path.join(base, 'portable-restore-123.gz')), false, 'stale restore archive removed');
    for (const name of [...freshDirs, ...keepDirs, 'portable-restore-fresh.gz', 'foreign-file.txt']) {
      assert.equal(fs.existsSync(path.join(base, name)), true, `${name} must be preserved`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
