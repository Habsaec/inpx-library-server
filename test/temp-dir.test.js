/**
 * Temp-directory resolution: the OS temp is preferred, but a sandboxed runtime may be denied writes
 * there (EPERM on %TEMP% for runtime\node.exe on Windows). Then the fallback `data/tmp` must be used
 * for EPUB repacking and the fbc child env — otherwise EPUB reading/convertion answers 500.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { tempDirPath, converterTempEnv, resetTempDirCache } from '../src/utils/temp-dir.js';

function makeWritableTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A file path cannot be used as a directory: writes below it fail on every platform. */
function makeUnusableTempPath() {
  const filePath = path.join(os.tmpdir(), `inpx-temp-file-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(filePath, '');
  return filePath;
}

test('tempDirPath prefers a writable OS temp dir and removes its probe file', () => {
  resetTempDirCache();
  const dir = makeWritableTempDir('inpx-temp-ok-');
  try {
    assert.equal(tempDirPath({ osTemp: dir }), dir);
    assert.deepEqual(fs.readdirSync(dir), [], 'write probe must not leak into the temp dir');
  } finally {
    resetTempDirCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tempDirPath falls back to data/tmp when the OS temp dir cannot be written', () => {
  resetTempDirCache();
  const unusable = makeUnusableTempPath();
  try {
    assert.equal(tempDirPath({ osTemp: unusable }), config.conversionTempDir);
    assert.ok(fs.existsSync(config.conversionTempDir), 'fallback directory must be created');
    // Second call uses the cached decision instead of probing (and failing) again.
    assert.equal(tempDirPath({ osTemp: unusable }), config.conversionTempDir);
  } finally {
    resetTempDirCache();
    fs.rmSync(unusable, { force: true });
  }
});

test('converterTempEnv keeps the inherited env when the OS temp dir works', () => {
  resetTempDirCache();
  const dir = makeWritableTempDir('inpx-temp-env-ok-');
  try {
    assert.equal(converterTempEnv(process.env, { osTemp: dir }), null);
  } finally {
    resetTempDirCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('converterTempEnv redirects TMPDIR/TMP/TEMP to the fallback when the OS temp dir is blocked', () => {
  resetTempDirCache();
  const unusable = makeUnusableTempPath();
  try {
    const env = converterTempEnv({ INPX_EXISTING: '1' }, { osTemp: unusable });
    assert.ok(env, 'an override object is returned');
    assert.equal(env.TMPDIR, config.conversionTempDir);
    assert.equal(env.TMP, config.conversionTempDir);
    assert.equal(env.TEMP, config.conversionTempDir);
    assert.equal(env.INPX_EXISTING, '1', 'the rest of the environment is preserved');
  } finally {
    resetTempDirCache();
    fs.rmSync(unusable, { force: true });
  }
});
