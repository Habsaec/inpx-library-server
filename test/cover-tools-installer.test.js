import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getCoverToolsStatus,
  buildCoverToolsStatus,
  installMissingCoverTools
} from '../src/services/cover-tools-installer.js';

test('getCoverToolsStatus returns the expected contract synchronously', () => {
  const status = getCoverToolsStatus();
  assert.equal(typeof status.pdf?.available, 'boolean');
  assert.ok(status.pdf.tool === null || typeof status.pdf.tool === 'string');
  assert.equal(typeof status.djvu?.available, 'boolean');
  assert.ok(status.djvu.tool === null || typeof status.djvu.tool === 'string');
  assert.equal(typeof status.allAvailable, 'boolean');
  assert.equal(typeof status.canInstall, 'boolean');
  assert.equal(typeof status.installing, 'boolean');
  assert.equal(typeof status.installHint, 'string');
});

test('buildCoverToolsStatus normalizes tool names and computes allAvailable', () => {
  const partial = buildCoverToolsStatus(
    { pdftoppm: 'C:\\Program Files\\Poppler\\Library\\bin\\pdftoppm.exe', gs: null, ddjvu: null },
    { canInstall: true, installHint: 'hint' },
    false
  );
  assert.deepEqual(partial.pdf, { available: true, tool: 'pdftoppm' });
  assert.deepEqual(partial.djvu, { available: false, tool: null });
  assert.equal(partial.allAvailable, false);
  assert.equal(partial.canInstall, true);

  const full = buildCoverToolsStatus(
    { pdftoppm: null, gs: 'gswin64c', ddjvu: '/usr/bin/ddjvu' },
    { canInstall: false, installHint: 'hint' },
    false
  );
  assert.deepEqual(full.pdf, { available: true, tool: 'gswin64c' });
  assert.deepEqual(full.djvu, { available: true, tool: 'ddjvu' });
  assert.equal(full.allAvailable, true);
});

test('installMissingCoverTools installs missing tools via winget and resets cache', async () => {
  const calls = [];
  let resetCalls = 0;
  let detectCalls = 0;
  const res = await installMissingCoverTools({
    target: 'all',
    _deps: {
      detectCoverRenderTools: async () => {
        detectCalls += 1;
        return detectCalls === 1
          ? { pdftoppm: null, gs: null, ddjvu: null }
          : { pdftoppm: 'pdftoppm', gs: null, ddjvu: 'ddjvu' };
      },
      detectInstallerCapability: async () => ({
        canInstall: true,
        installer: 'winget',
        installHint: 'winget ...'
      }),
      resetCoverRenderToolsCache: () => { resetCalls += 1; },
      execFileAsync: async (cmd, args) => { calls.push([cmd, args]); }
    }
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.installed, ['pdf', 'djvu']);
  assert.equal(resetCalls, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'cmd.exe');
  assert.ok(calls[0][1].includes('winget'));
  assert.ok(calls[0][1].includes('oschwartz10612.Poppler'));
  assert.ok(calls[1][1].includes('DjVuLibre.DjView'));
  assert.equal(res.status.allAvailable, true);
});

test('installMissingCoverTools installs missing tools via apt-get on Linux root', async () => {
  const calls = [];
  let resetCalls = 0;
  let detectCalls = 0;
  const res = await installMissingCoverTools({
    target: 'pdf',
    _deps: {
      detectCoverRenderTools: async () => {
        detectCalls += 1;
        return detectCalls === 1
          ? { pdftoppm: null, gs: null, ddjvu: null }
          : { pdftoppm: 'pdftoppm', gs: null, ddjvu: null };
      },
      detectInstallerCapability: async () => ({
        canInstall: true,
        installer: 'apt-get',
        installHint: 'sudo apt-get update && sudo apt-get install -y poppler-utils djvulibre-bin'
      }),
      resetCoverRenderToolsCache: () => { resetCalls += 1; },
      execFileAsync: async (cmd, args) => { calls.push([cmd, args]); }
    }
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.installed, ['pdf']);
  assert.equal(resetCalls, 1);
  assert.deepEqual(calls, [
    ['apt-get', ['update']],
    ['apt-get', ['install', '-y', '--no-install-recommends', 'poppler-utils']]
  ]);
  assert.equal(res.status.pdf.available, true);
});

test('installMissingCoverTools returns hint when automatic install is unavailable and guards concurrency', async () => {
  const noInstall = await installMissingCoverTools({
    _deps: {
      detectCoverRenderTools: async () => ({ pdftoppm: null, gs: null, ddjvu: null }),
      detectInstallerCapability: async () => ({
        canInstall: false,
        installer: null,
        installHint: 'sudo apt-get update && sudo apt-get install -y poppler-utils djvulibre-bin'
      })
    }
  });
  assert.equal(noInstall.ok, false);
  assert.match(noInstall.message, /apt-get install/);

  let release;
  const blocker = new Promise((resolve) => { release = resolve; });
  const first = installMissingCoverTools({
    _deps: {
      detectCoverRenderTools: async () => ({ pdftoppm: null, gs: null, ddjvu: null }),
      detectInstallerCapability: async () => ({ canInstall: true, installer: 'winget', installHint: '' }),
      resetCoverRenderToolsCache: () => {},
      execFileAsync: async () => { await blocker; }
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  const concurrent = await installMissingCoverTools();
  assert.equal(concurrent.ok, false);
  assert.match(concurrent.message, /already in progress/i);

  release();
  await first;
});
