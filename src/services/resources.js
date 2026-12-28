import fs from 'node:fs';
import os from 'node:os';

export function readCgroupMemoryLimitBytes() {
  try {
    const v2 = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (v2 !== 'max') {
      const n = Number(v2);
      if (Number.isFinite(n) && n > 0 && n < Number.MAX_SAFE_INTEGER) return n;
    }
  } catch {}
  try {
    const v1 = fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim();
    const n = Number(v1);
    if (Number.isFinite(n) && n > 0 && n < Number.MAX_SAFE_INTEGER) return n;
  } catch {}
  return null;
}

export function readCgroupCpuCount() {
  try {
    const v2 = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim();
    const parts = v2.split(/\s+/);
    if (parts.length === 2) {
      const quota = parts[0] === 'max' ? Infinity : Number(parts[0]);
      const period = Number(parts[1]);
      if (Number.isFinite(quota) && Number.isFinite(period) && period > 0 && quota > 0 && quota !== Infinity) {
        return quota / period;
      }
    }
  } catch {}
  try {
    const quota = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8').trim());
    const period = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8').trim());
    if (Number.isFinite(quota) && Number.isFinite(period) && period > 0 && quota > 0) {
      return quota / period;
    }
  } catch {}
  return null;
}

// Snapshot once per process. Reading cgroup files on every query would block HTTP.
export const memoryBytes = Math.min(os.totalmem(), readCgroupMemoryLimitBytes() || Infinity,
  process.constrainedMemory?.() || Infinity);
export const cpuQuota = readCgroupCpuCount() ?? os.availableParallelism();
export const cpuSlots = Math.max(1, Math.min(os.availableParallelism(), Math.floor(cpuQuota)));
export const memoryMB = Math.floor(memoryBytes / 1024 ** 2);
