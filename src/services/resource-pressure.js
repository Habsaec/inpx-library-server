import { readFile, stat } from 'node:fs/promises';
import { memoryBytes } from './resources.js';
import { cacheRegistry } from './cache-registry.js';

const CRITICAL_PRESSURE_RATIO = 0.92;
const PRESSURE_TRIM_COOLDOWN_MS = 15_000;

// Sample off the request path. Reclaimable file pages are not heap pressure.
export function memoryPressure(used, limit, previous) {
  return used >= limit * (previous ? 0.72 : 0.85);
}

export function resolvePressureLevel(used, limit, previousPressured = false) {
  if (!Number.isFinite(limit) || limit <= 0) return 'normal';
  if (used >= limit * CRITICAL_PRESSURE_RATIO) return 'critical';
  if (memoryPressure(used, limit, previousPressured)) return 'elevated';
  return 'normal';
}

let lastCpu = process.cpuUsage();
let lastTime = performance.now();
let lastTrimAt = 0;
let lastTrimLevel = 'normal';

let snapshot = { pressured: false, pressureLevel: 'normal' };
export function resourceSnapshot() { return snapshot; }
export function underMemoryPressure() { return snapshot.pressured; }
export function memoryPressureLevel() { return snapshot.pressureLevel; }

export function resetPressureTrimState() {
  lastTrimAt = 0;
  lastTrimLevel = 'normal';
}

export function applyPressureTrim(level, {
  now = Date.now(),
  registry = cacheRegistry,
  cooldownMs = PRESSURE_TRIM_COOLDOWN_MS
} = {}) {
  if (level === 'normal') {
    lastTrimLevel = 'normal';
    return null;
  }
  const factor = level === 'critical' ? 0.0 : 0.25;
  const escalated = (level === 'critical' && lastTrimLevel !== 'critical')
    || (level === 'elevated' && lastTrimLevel === 'normal');
  const cooldownPassed = now - lastTrimAt >= cooldownMs;
  if (!escalated && !cooldownPassed) return null;
  lastTrimAt = now;
  lastTrimLevel = level;
  return registry.trimAll(factor);
}

async function read(path) {
  return readFile(path, 'utf8').catch(() => '');
}

// Docker CLI subtracts inactive file pages, including descendants on cgroup v1.
export function dockerWorkingBytes(current, stat, v2) {
  if (!Number.isFinite(current) || current <= 0) return null;
  const field = v2 ? /^inactive_file (\d+)$/m : /^total_inactive_file (\d+)$/m;
  const inactive = Number(stat.match(field)?.[1]);
  if (!Number.isFinite(inactive)) return null;
  return inactive < current ? current - inactive : current;
}

export async function sampleResources(dbPath, children) {
  const linux = process.platform === 'linux';
  const base = '/sys/fs/cgroup/';
  const currentV2 = linux ? await read(base + 'memory.current') : '';
  const [current, usage, wal, processes] = await Promise.all([
    currentV2 || (linux ? read(base + 'memory/memory.usage_in_bytes') : ''),
    linux ? read(base + (currentV2 ? 'memory.stat' : 'memory/memory.stat')) : '',
    stat(dbPath + '-wal').catch(() => null),
    Promise.all(children.map(async ({ pid, name }) => {
      const status = linux ? await read('/proc/' + pid + '/status') : '';
      return { pid, name, rss: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]) * 1024 || null };
    }))
  ]);
  const cgroupBytes = Number(current) || null;
  const available = process.availableMemory?.() ?? Infinity;
  const containerBytes = dockerWorkingBytes(cgroupBytes, usage, Boolean(currentV2));
  const workingBytes = containerBytes ?? cgroupBytes ?? Math.max(process.memoryUsage.rss(), memoryBytes - available);
  const cpu = process.cpuUsage();
  const now = performance.now();
  const cpuCores = (cpu.user + cpu.system - lastCpu.user - lastCpu.system) / (1000 * Math.max(1, now - lastTime));
  lastTime = now;
  lastCpu = cpu;
  const sampledAt = Date.now();
  const pressureLevel = resolvePressureLevel(workingBytes, memoryBytes, snapshot.pressured);
  const pressured = pressureLevel !== 'normal';
  applyPressureTrim(pressureLevel, { now: sampledAt });
  snapshot = { cpuCores, sampledAt, cgroupBytes, containerBytes, workingBytes, walBytes: wal?.size ?? 0,
    children: processes, pressured, pressureLevel };
  return snapshot;
}

export function startResourceSampling(dbPath, children, onSample) {
  async function poll() {
    try { onSample(await sampleResources(dbPath, children())); }
    catch (error) { console.warn('[perf] Resource sampling failed:', error.message); }
    finally { setTimeout(poll, 3000).unref(); }
  }
  void poll();
}
