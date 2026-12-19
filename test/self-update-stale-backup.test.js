import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { runUpdateFromZip } from '../src/services/self-update.js';

test('a rejected corrupt update does not restore a stale update-backup from a previous update', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-selfupdate-root-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-selfupdate-data-'));
  const prevRoot = config.rootDir;
  const prevData = config.dataDir;
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'inpx-library-server', version: '2.20.0' }));
    fs.writeFileSync(path.join(root, 'src', 'server.js'), '// current 2.20.0');
    const backup = path.join(dataDir, 'update-backup');
    fs.mkdirSync(path.join(backup, 'src'), { recursive: true });
    fs.writeFileSync(path.join(backup, 'package.json'), JSON.stringify({ name: 'inpx-library-server', version: '2.19.0' }));
    fs.writeFileSync(path.join(backup, 'src', 'server.js'), '// stale backup 2.19.0');
    config.rootDir = root;
    config.dataDir = dataDir;
    const logs = [];
    const result = await runUpdateFromZip(Buffer.alloc(200, 0x78), {
      log: (line, meta) => logs.push([line, meta]),
      sysLog: () => {},
      sysLogError: () => {},
      scheduleRestart: () => { throw new Error('must not restart for rejected archive'); },
    });
    assert.equal(result.ok, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, '2.20.0');
    assert.equal(fs.readFileSync(path.join(root, 'src', 'server.js'), 'utf8'), '// current 2.20.0');
    assert.equal(logs.some(([line]) => line === 'restoreStart'), false, 'no stale backup restore was attempted');
  } finally {
    config.rootDir = prevRoot;
    config.dataDir = prevData;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
