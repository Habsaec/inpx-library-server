import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';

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
        return Math.max(1, quota / period);
      }
    }
  } catch {}
  try {
    const quota = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8').trim());
    const period = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8').trim());
    if (Number.isFinite(quota) && Number.isFinite(period) && period > 0 && quota > 0) {
      return Math.max(1, quota / period);
    }
  } catch {}
  return null;
}

/** Лимит памяти для контейнера (cgroup) или fallback на os.totalmem(). */
export function getSystemMemoryLimitMB() {
  const cgroup = readCgroupMemoryLimitBytes();
  if (cgroup) return Math.round(cgroup / 1024 / 1024);
  return Math.round(os.totalmem() / 1024 / 1024);
}

/** Количество CPU для контейнера (cgroup) или fallback на os.cpus().length. */
export function getCpuCount() {
  return readCgroupCpuCount() ?? Math.max(1, Array.isArray(os.cpus()) ? os.cpus().length : 1);
}

let lastCpuSampleUsage = process.cpuUsage();
let lastCpuSampleAtMs = Date.now();

/**
 * Замер CPU: возвращает два значения.
 *   - `all`: % от общей мощности (нормирован на количество ядер). 100% = вся машина занята.
 *   - `single`: % от одного ядра (клипуется на 100%). Полезнее для нашей single-threaded
 *     архитектуры (Node + better-sqlite3 синхронно занимают одно ядро).
 */
export function sampleProcessCpuPercent() {
  const nowMs = Date.now();
  const usage = process.cpuUsage();
  const elapsedMs = Math.max(1, nowMs - lastCpuSampleAtMs);
  const deltaUser = usage.user - lastCpuSampleUsage.user;
  const deltaSystem = usage.system - lastCpuSampleUsage.system;
  const cpuCount = getCpuCount();
  const totalMs = (deltaUser + deltaSystem) / 1000;
  const ratioAll = totalMs / (elapsedMs * cpuCount);
  const ratioSingle = totalMs / elapsedMs;
  const percentAll = Math.max(0, Math.min(100, ratioAll * 100));
  const percentSingle = Math.max(0, Math.min(100, ratioSingle * 100));
  lastCpuSampleUsage = usage;
  lastCpuSampleAtMs = nowMs;
  return {
    all: Number(percentAll.toFixed(1)),
    single: Number(percentSingle.toFixed(1))
  };
}

/*
 * Event-loop lag histogram — критически важная метрика для нашей синхронной архитектуры.
 * better-sqlite3 + Express всё блокируют один поток; если loop встал на сотни мс,
 * сервер «висит» для других запросов. Хистограмма раз сэмплируется на каждый
 * snapshot, потом ресетится — окно совпадает с тиком поллера (~5 сек).
 */
const loopLagHist = monitorEventLoopDelay({ resolution: 20 });
loopLagHist.enable();

/* Отдельный детектор длинных остановок: пишет в runtime.log каждую блокировку loop дольше
   порога (по умолчанию 2 с), чтобы жалобы «сервер завис» можно было сопоставить по времени
   с операцией, а не гадать. Не зависит от histogram выше (тот сбрасывается на snapshot). */
export function startEventLoopStallDetector({ getIndexStatus, recentSlowRequests }) {
  const LOOP_STALL_LOG_MS = Number(process.env.LOOP_STALL_LOG_MS) || 2000;
  const STALL_TICK_MS = 500;
  /* Дольше 5 минут синхронный код не блокирует loop — это сон/гибернация машины или перевод
     часов (Date.now прыгает). Логируем отдельно, чтобы не читалось как «сервер завис на 12 часов». */
  const CLOCK_JUMP_MS = 5 * 60 * 1000;
  let lastTick = Date.now();
  const stallTimer = setInterval(() => {
    const now = Date.now();
    const stall = now - lastTick - STALL_TICK_MS;
    lastTick = now;
    if (stall >= CLOCK_JUMP_MS) {
      console.warn(`[perf] clock jumped ${(stall / 1000).toFixed(0)} s (system sleep/resume or time sync, not an event-loop stall)`);
    } else if (stall >= LOOP_STALL_LOG_MS) {
      console.warn(`[perf] event loop stalled ${(stall / 1000).toFixed(1)} s (blocked main thread: heavy sync SQLite/IO); index=${getIndexStatus().active ? 'active' : 'idle'}; slow requests just before: ${recentSlowRequests(stall + 3000).join(' | ') || 'none (background task)'}`);
    }
  }, STALL_TICK_MS);
  stallTimer.unref();
  return stallTimer;
}

export function sampleEventLoopLag() {
  /* monitorEventLoopDelay возвращает наносекунды. Делим на 1e6 → миллисекунды. */
  const p50 = loopLagHist.percentile(50) / 1e6;
  const p99 = loopLagHist.percentile(99) / 1e6;
  const max = loopLagHist.max / 1e6;
  loopLagHist.reset();
  return {
    p50: Number.isFinite(p50) ? Number(p50.toFixed(1)) : 0,
    p99: Number.isFinite(p99) ? Number(p99.toFixed(1)) : 0,
    max: Number.isFinite(max) ? Number(max.toFixed(1)) : 0
  };
}

export function getDiskUsageForPath(targetPath) {
  try {
    if (typeof fs.statfsSync !== 'function') {
      return null;
    }
    const stat = fs.statfsSync(path.dirname(targetPath));
    const bsize = Number(stat?.bsize || 0);
    const blocks = Number(stat?.blocks || 0);
    const bfree = Number(stat?.bfree || 0);
    if (!bsize || !blocks) {
      return null;
    }
    const totalBytes = blocks * bsize;
    const freeBytes = bfree * bsize;
    return {
      totalMB: Math.round(totalBytes / 1024 / 1024),
      freeMB: Math.round(freeBytes / 1024 / 1024)
    };
  } catch {
    return null;
  }
}
