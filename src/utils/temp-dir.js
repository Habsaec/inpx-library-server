/**
 * Temp directory for intermediate files (EPUB repack, indexer, fbc conversion).
 *
 * The OS temp directory is the first choice (usually tmpfs / a fast NVMe dir), but a server started
 * from a sandboxed binary may not be allowed to write there: on Windows with `runtime\node.exe`
 * mkdir/writeFile in %TEMP% fails with EPERM. Before this module, that broke EPUB repacking
 * (`GET /api/books/<id>/content/book.epub` → 500) and fbc conversions, because the child binaries
 * inherited the same unusable temp. `config.conversionTempDir` (`data/tmp`, already cleaned by the
 * conversion cleanup timers) is used as the fallback — it is inside the writable project tree.
 *
 * The write probe runs once and is cached: a request path must not stat/probe the disk every time.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';

let cachedTempDir = null;

function removeQuietly(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    /* ignore */
  }
}

/** Write+delete a probe file so a read-only or sandbox-blocked temp dir is detected before use. */
function canWriteToDir(dir) {
  const probePath = path.join(dir, `.inpx-temp-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(probePath, '');
    return true;
  } catch {
    return false;
  } finally {
    removeQuietly(probePath);
  }
}

/**
 * Resolved temp directory: the OS temp dir when writable, else `config.conversionTempDir`.
 * The result is cached for the process lifetime.
 * @param {{ osTemp?: string }} [options] `osTemp` is an injection point for tests only.
 * @returns {string}
 */
export function tempDirPath(options = {}) {
  if (cachedTempDir) return cachedTempDir;

  let osTemp = '';
  try {
    osTemp = String(options.osTemp ?? os.tmpdir());
  } catch {
    osTemp = '';
  }

  if (osTemp && canWriteToDir(osTemp)) {
    cachedTempDir = osTemp;
    return cachedTempDir;
  }

  const fallback = config.conversionTempDir;
  try {
    fs.mkdirSync(fallback, { recursive: true });
  } catch {
    /* the caller's write will surface the real error */
  }
  console.warn(`[temp] OS temp directory is not writable (${osTemp || 'unknown'}); using ${fallback}`);
  cachedTempDir = fallback;
  return cachedTempDir;
}

/**
 * Environment override for the fb2cng child process: fbc creates its own temp dirs, so when the OS
 * temp is unusable TMPDIR/TMP/TEMP must be redirected to the fallback. Returns `null` when the OS
 * temp works (Linux/Docker keep the default, faster location).
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {{ osTemp?: string }} [options]
 * @returns {NodeJS.ProcessEnv|null}
 */
export function converterTempEnv(baseEnv = process.env, options = {}) {
  const dir = tempDirPath(options);
  let osTemp = '';
  try {
    osTemp = String(options.osTemp ?? os.tmpdir());
  } catch {
    osTemp = '';
  }
  if (osTemp && path.resolve(dir) === path.resolve(osTemp)) return null;
  return { ...baseEnv, TMPDIR: dir, TMP: dir, TEMP: dir };
}

/** Tests only: forget the cached probe result (e.g. after mocking `os.tmpdir`). */
export function resetTempDirCache() {
  cachedTempDir = null;
}
