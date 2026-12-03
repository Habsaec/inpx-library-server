import '../src/load-env.js';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { db, initDb, refreshCatalogBookCounts } from '../src/db.js';
import { mergeSeriesQualifierDuplicates } from '../src/inpx.js';

const LOCK_FILE = path.join(config.dataDir, 'series-qualifier-merge.lock');

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** One-shot process lock: cluster workers may all try to spawn this script; only one may work. */
function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeSync(fd, String(process.pid));
      return fd;
    } catch (error) {
      if (error?.code !== 'EEXIST') return null;
      try {
        const owner = Number(fs.readFileSync(LOCK_FILE, 'utf8'));
        if (!pidAlive(owner)) {
          fs.unlinkSync(LOCK_FILE);
          continue;
        }
      } catch { /* stale or unreadable lock: retry once, then give up */ }
      return null;
    }
  }
  return null;
}

const lockFd = acquireLock();
if (lockFd == null) {
  console.log(JSON.stringify({ merged: 0, skipped: 'another process is running the merge' }));
  process.exit(0);
}

initDb();
let exitCode = 0;
try {
  const merged = await mergeSeriesQualifierDuplicates();
  if (merged) await refreshCatalogBookCounts();
  console.log(JSON.stringify({ merged }));
  db.close();
} catch (error) {
  console.error('[series] qualifier merge process failed:', error?.message || error);
  try { db.close(); } catch { /* ignore */ }
  exitCode = 1;
} finally {
  try { fs.closeSync(lockFd); } catch { /* ignore */ }
  try { fs.unlinkSync(LOCK_FILE); } catch { /* ignore */ }
}
process.exit(exitCode);
