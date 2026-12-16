/**
 * Unit tests for self-update: lock state, log helpers, ZIP validation/path safety
 * and staged replacement against an isolated temporary root directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { config } from '../src/config.js';
import {
  getUpdateState,
  isUpdateTimedOut,
  appendUpdateLog,
  readUpdateLog,
  beginUpdate,
  endUpdate,
  runUpdateFromZip,
  runBuildAssetsIfAvailable,
  UPDATE_LOG_PATH
} from '../src/services/self-update.js';

function makeZipBuffer(entries) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const archive = new ZipArchive({ zlib: { level: 1 } });
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(content, { name });
    }
    void archive.finalize();
  });
}

test('self-update state lifecycle and log persistence', () => {
  try {
    assert.equal(beginUpdate(), true);
    assert.equal(beginUpdate(), false);
    assert.equal(getUpdateState().running, true);
    assert.equal(isUpdateTimedOut(), false);
    appendUpdateLog('line-one');
    assert.match(readUpdateLog(), /line-one/);
  } finally {
    endUpdate();
    assert.equal(getUpdateState().running, false);
    fs.rmSync(UPDATE_LOG_PATH, { force: true });
  }
});

test('runUpdateFromZip rejects invalid archives and installs valid archives in isolated root', async () => {
  const origRoot = config.rootDir;
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-self-update-root-'));
  const backupDir = path.join(config.dataDir, 'update-backup');
  try {
    fs.mkdirSync(path.join(fakeRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, 'public'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeRoot, 'package.json'),
      JSON.stringify({ name: 'inpx-library-server', version: '2.19.0', dependencies: {} })
    );
    fs.writeFileSync(path.join(fakeRoot, 'src', 'server.js'), '// old\n');
    fs.writeFileSync(path.join(fakeRoot, 'public', 'stale.txt'), 'remove me');
    fs.writeFileSync(path.join(fakeRoot, '.env'), 'KEEP=1\n');
    fs.mkdirSync(path.join(fakeRoot, 'converter'), { recursive: true });
    fs.writeFileSync(path.join(fakeRoot, 'converter', 'fbc'), 'KEEP_BINARY');
    config.rootDir = fakeRoot;

    const events = [];
    const opts = {
      log: (key, meta) => events.push({ key, meta }),
      sysLog: () => {},
      sysLogError: () => {},
      username: 'admin',
      scheduleRestart: () => {}
    };

    beginUpdate();
    const noPkg = await runUpdateFromZip(await makeZipBuffer({ 'README.md': 'hi' }), opts);
    assert.equal(noPkg.ok, false);
    assert.match(noPkg.reason, /no package\.json/);
    assert.equal(getUpdateState().running, false);

    beginUpdate();
    const wrongName = await runUpdateFromZip(await makeZipBuffer({
      'package.json': JSON.stringify({ name: 'other-app', version: '1.0.0' }),
      'src/server.js': '// other'
    }), opts);
    assert.equal(wrongName.ok, false);
    assert.match(wrongName.reason, /wrong package name/);

    beginUpdate();
    const missingServer = await runUpdateFromZip(await makeZipBuffer({
      'package.json': JSON.stringify({ name: 'inpx-library-server', version: '2.20.0' })
    }), opts);
    assert.equal(missingServer.ok, false);
    assert.match(missingServer.reason, /missing src\/server\.js/);

    let restarted = false;
    events.length = 0;
    beginUpdate();
    const okZip = await makeZipBuffer({
      'inpx-library-server-2.20.0/package.json': JSON.stringify({
        name: 'inpx-library-server',
        version: '2.20.0',
        dependencies: {}
      }),
      'inpx-library-server-2.20.0/src/server.js': '// updated server\n',
      'inpx-library-server-2.20.0/public/fresh.txt': 'fresh asset',
      'inpx-library-server-2.20.0/data/secret.db': 'should-skip',
      'inpx-library-server-2.20.0/./data/dot-segment.db': 'should-skip',
      'inpx-library-server-2.20.0/DATA/upper-case.db': 'should-skip',
      'inpx-library-server-2.20.0/Node_Modules/evil.js': 'should-skip',
      'inpx-library-server-2.20.0/./.env': 'SHOULD_NOT_OVERWRITE',
      'inpx-library-server-2.20.0/.env::$DATA': 'SHOULD_NOT_OVERWRITE',
      'inpx-library-server-2.20.0/converter/fbc::$DATA': 'SHOULD_NOT_OVERWRITE',
      'inpx-library-server-2.20.0/./data./bypass.db': 'should-skip',
      'inpx-library-server-2.20.0/../escape.txt': 'blocked-traversal'
    });
    const res = await runUpdateFromZip(okZip, {
      ...opts,
      scheduleRestart: () => { restarted = true; }
    });
    assert.equal(res.ok, true);
    assert.equal(getUpdateState().running, false);
    assert.equal(fs.readFileSync(path.join(fakeRoot, 'src', 'server.js'), 'utf8'), '// updated server\n');
    assert.equal(fs.readFileSync(path.join(fakeRoot, 'public', 'fresh.txt'), 'utf8'), 'fresh asset');
    assert.equal(fs.existsSync(path.join(fakeRoot, 'public', 'stale.txt')), false);
    assert.equal(fs.existsSync(path.join(fakeRoot, 'data', 'secret.db')), false);
    assert.equal(fs.existsSync(path.join(fakeRoot, 'data', 'dot-segment.db')), false);
    assert.equal(fs.existsSync(path.join(fakeRoot, 'DATA', 'upper-case.db')), false);
    assert.equal(fs.existsSync(path.join(fakeRoot, 'node_modules', 'evil.js')), false);
    assert.equal(fs.readFileSync(path.join(fakeRoot, '.env'), 'utf8'), 'KEEP=1\n');
    assert.equal(fs.readFileSync(path.join(fakeRoot, 'converter', 'fbc'), 'utf8'), 'KEEP_BINARY');
    assert.ok(events.some((e) => e.key === 'depsUnchanged'));
    assert.ok(fs.existsSync(path.join(backupDir, 'src', 'server.js')));

    await new Promise((resolve) => setTimeout(resolve, 2100));
    assert.equal(restarted, true);
  } finally {
    endUpdate();
    config.rootDir = origRoot;
    fs.rmSync(fakeRoot, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.rmSync(UPDATE_LOG_PATH, { force: true });
  }
});

test('runBuildAssetsIfAvailable skips when esbuild is absent and runs when present', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-assets-hook-'));
  try {
    const skipped = await runBuildAssetsIfAvailable(tmpRoot);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.code, 0);

    fs.mkdirSync(path.join(tmpRoot, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'node_modules', 'esbuild'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'scripts', 'build-assets.js'),
      "console.log('built:' + process.argv.slice(2).join(','));\n"
    );
    const ran = await runBuildAssetsIfAvailable(tmpRoot);
    assert.equal(ran.skipped, false);
    assert.equal(ran.code, 0);
    assert.match(ran.stdout, /built:--if-stale/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
