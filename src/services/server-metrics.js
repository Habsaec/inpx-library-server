import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import { memoryMB, cpuQuota } from './resources.js';
import { recordEventLoopStall } from './perf-metrics.js';
export { readCgroupMemoryLimitBytes, readCgroupCpuCount } from './resources.js';
export function getSystemMemoryLimitMB() { return memoryMB; }
export function getCpuCount() { return cpuQuota; }

const SAMPLE_INTERVAL_MS = 5000;

let lastCpuSampleUsage = process.cpuUsage();
let lastCpuSampleAtMs = Date.now();
let latestCpuSample = { all: 0, single: 0 };

/*
 * Event-loop lag histogram — критически важная метрика для нашей синхронной архитектуры.
 * better-sqlite3 + Express всё блокируют один поток; если loop встал на сотни мс,
 * сервер «висит» для других запросов. Сэмплирование CPU и histogram выполняется на едином
 * фоновом 5-секундном тике, чтобы несколько вкладок /api/operations читали общий снимок
 * и не сбрасывали окно друг другу.
 */
const loopLagHist = monitorEventLoopDelay({ resolution: 20 });
loopLagHist.enable();
let latestLoopLagSample = { p50: 0, p99: 0, max: 0 };

export function refreshServerMetricsSample() {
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
  latestCpuSample = {
    all: Number(percentAll.toFixed(1)),
    single: Number(percentSingle.toFixed(1))
  };

  /* monitorEventLoopDelay возвращает наносекунды. Делим на 1e6 → миллисекунды. */
  const p50 = loopLagHist.percentile(50) / 1e6;
  const p99 = loopLagHist.percentile(99) / 1e6;
  const max = loopLagHist.max / 1e6;
  loopLagHist.reset();
  latestLoopLagSample = {
    p50: Number.isFinite(p50) ? Number(p50.toFixed(1)) : 0,
    p99: Number.isFinite(p99) ? Number(p99.toFixed(1)) : 0,
    max: Number.isFinite(max) ? Number(max.toFixed(1)) : 0
  };
}

const metricsSampleTimer = setInterval(refreshServerMetricsSample, SAMPLE_INTERVAL_MS);
metricsSampleTimer.unref();

/**
 * Замер CPU: возвращает два значения из последнего 5-секундного снимка.
 *   - `all`: % от общей мощности (нормирован на количество ядер). 100% = вся машина занята.
 *   - `single`: % от одного ядра (клипуется на 100%). Полезнее для нашей single-threaded
 *     архитектуры (Node + better-sqlite3 синхронно занимают одно ядро).
 */
export function sampleProcessCpuPercent() {
  return { ...latestCpuSample };
}

/* Отдельный детектор длинных остановок: пишет в runtime.log каждую блокировку loop дольше
   порога (по умолчанию 2 с), чтобы жалобы «сервер завис» можно было сопоставить по времени
   с операцией, а не гадать. Не зависит от histogram выше (тот сбрасывается на фоновом тике). */
export function startEventLoopStallDetector({ getIndexStatus, recentSlowRequests, onStall }) {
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
      const slow = typeof recentSlowRequests === 'function' ? recentSlowRequests(stall + 3000) : [];
      const indexing = Boolean(typeof getIndexStatus === 'function' && getIndexStatus()?.active);
      const report = typeof onStall === 'function' ? onStall : recordEventLoopStall;
      report({ at: now, durationMs: Math.round(stall), indexing, slowRequests: slow.slice(0, 5) });
      console.warn(`[perf] event loop stalled ${(stall / 1000).toFixed(1)} s (blocked main thread: heavy sync SQLite/IO); index=${indexing ? 'active' : 'idle'}; slow requests just before: ${slow.join(' | ') || 'none (background task)'}`);
    }
  }, STALL_TICK_MS);
  stallTimer.unref();
  return stallTimer;
}

export function sampleEventLoopLag() {
  return { ...latestLoopLagSample };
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
