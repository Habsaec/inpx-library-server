import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { fileURLToPath } from 'node:url';
import { tempDirPath } from '../utils/temp-dir.js';
import { config } from '../config.js';

const run = promisify(execFile);

export function parseWorkingSet(raw, platform, file) {
  let total = 0, databaseBytes = 0;
  if (platform === 'win32') {
    if (!/^\d+\s+\d+$/.test(raw.trim())) return null;
    [total, databaseBytes] = raw.trim().split(/\s+/).map(Number);
  } else {
    let database = false;
    for (const line of raw.split('\n')) {
      if (/^[\da-f]+-[\da-f]+ /.test(line)) {
        const path = line.match(/^[^/]+(\/.*)$/)?.[1];
        database = Boolean(file && path === file);
      } else if (line.startsWith('Rss:')) {
        const bytes = Number(line.match(/^Rss:\s+(\d+) kB$/)?.[1]) * 1024;
        total += bytes;
        if (database) databaseBytes += bytes;
      }
    }
  }
  if (!(total > 0 && databaseBytes >= 0 && databaseBytes <= total && Number.isSafeInteger(total))) return null;
  return { serverBytes: total - databaseBytes, databaseBytes };
}

async function measure() {
  const file = await realpath(config.dbPath);
  if (process.platform === 'linux') {
    return parseWorkingSet(await readFile('/proc/self/smaps', 'utf8'), 'linux', file);
  }
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const helper = fileURLToPath(new URL('./working-set.cs', import.meta.url));
  const command = 'Add-Type -LiteralPath $env:INPX_MEMORY_HELPER; [LibraryMemory]::Read(' +
    process.pid + ', $env:INPX_MEMORY_DB)';
  const temp = tempDirPath();
  const { stdout } = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, timeout: 8000, env: { ...process.env, TEMP: temp, TMP: temp, INPX_MEMORY_HELPER: helper, INPX_MEMORY_DB: file } });
  return parseWorkingSet(stdout, 'win32');
}

let sample = null;
let next = 0;

// Never block a dashboard poll on Windows or a kernel page-table walk.
export function workingSetSample() {
  if (!['win32', 'linux'].includes(process.platform)) return null;
  if (Date.now() >= next) {
    next = Infinity;
    measure().then(value => {
      sample = value && { ...value, measuredAt: Date.now() };
    }).catch(() => { sample = null; }).finally(() => { next = Date.now() + 30000; });
  }
  return sample && Date.now() - sample.measuredAt < 40000 ? sample : null;
}

// shrink_memory releases private pages but leaves the file mapped. Restoring
// mmap_size re-enables fast reads without faulting the old pages back in.
export function releaseIdleSqliteMemory(db) {
  if (!db.open || db.inTransaction) return false;
  db.pragma('shrink_memory');
  const limit = db.pragma('mmap_size', { simple: true });
  if (Number.isSafeInteger(limit) && limit > 0) {
    db.pragma('mmap_size = 0');
    db.pragma('mmap_size = ' + limit);
  }
  return true;
}
