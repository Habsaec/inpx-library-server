/**
 * Scan scheduler — periodic re-indexing + housekeeping (cover-thumb GC).
 *
 * Поддерживает 4 режима через DB-настройки:
 *   • scan_schedule_mode = 'off'      — отключено
 *   • scan_schedule_mode = 'interval' — каждые scan_schedule_hours часов
 *   • scan_schedule_mode = 'daily'    — ежедневно в scan_schedule_time (HH:MM)
 *   • scan_schedule_mode = 'weekly'   — в указанные дни недели (scan_schedule_dow, CSV 0..6)
 *                                       в scan_schedule_time (0 = воскресенье, как Date#getDay())
 *
 * scan_schedule_full = '1' → запускать полную переиндексацию, иначе инкрементальную.
 *
 * Backward compatibility: если scan_schedule_mode пустой, но legacy scan_interval_hours > 0,
 * работаем как mode='interval' с этим количеством часов и full=false (старое поведение).
 *
 * Реализация на одиночных setTimeout (а не setInterval по N часов от старта):
 * для daily/weekly это даёт стабильное «в 03:00», а не «через 24 часа от запуска сервера».
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { db, getSetting, addScheduleLog } from '../db.js';
import { tempDirPath } from '../utils/temp-dir.js';
import { logSystemEvent } from './system-events.js';

let schedulerTimer = null;
let _triggerScanFn = null;
let coverThumbGcTimer = null;
let startupGcTimer = null;
let swapRecoveryTimer = null;
let swapRecoveryStartupTimer = null;
let swapRecoveryInFlight = null;
let _nextRunAt = null; // ISO string или null

const COVER_THUMB_DISK_TTL_MS = config.coverThumbDiskTtlDays * 24 * 60 * 60_000;
const COVER_THUMB_DISK_MAX_BYTES = config.coverThumbDiskCacheMb * 1024 * 1024;
const COVER_THUMB_GC_INTERVAL_MS = 24 * 60 * 60_000; // раз в сутки
const STALE_COVER_THUMB_DIR_GRACE_MS = 60 * 60_000;
const ORPHAN_EDIT_TEMP_PREFIXES = ['inpx-member-', 'inpx-edit-'];
const ORPHAN_EDIT_TEMP_MAX_AGE_MS = 60 * 60_000; // 1 hour
const BOOK_SWAP_RECOVERY_INTERVAL_MS = 5 * 60_000;
const BOOK_SWAP_RECOVERY_INITIAL_DELAY_MS = 30_000;

export async function gcCoverThumbDiskCache() {
  const root = path.join(config.dataDir, 'cover-thumb-cache');
  let removed = 0;
  let removedBytes = 0;
  let scanned = 0;
  let removedStaleDirs = 0;
  const live = [];
  const now = Date.now();
  try {
    const subDirs = await fs.promises.readdir(root).catch(() => []);
    for (const sub of subDirs) {
      const subAbs = path.join(root, sub);
      let files;
      try {
        files = await fs.promises.readdir(subAbs);
      } catch {
        continue;
      }
      for (const f of files) {
        scanned += 1;
        const abs = path.join(subAbs, f);
        try {
          const st = await fs.promises.stat(abs);
          if (now - st.mtimeMs > COVER_THUMB_DISK_TTL_MS) {
            await fs.promises.unlink(abs).catch(() => {});
            removed += 1;
            removedBytes += st.size;
          } else if (st.isFile()) {
            live.push({ abs, size: st.size, mtimeMs: st.mtimeMs });
          }
        } catch {
          /* ignore */
        }
      }
    }
    /* A bulk invalidation renames the live cache to a sibling `.stale-*` directory and removes it
       asynchronously. A crash or failed rm must not leak that directory forever: reclaim old
       siblings here, keeping a grace period for an rm that may still be in flight. */
    const parentDir = path.dirname(root);
    const stalePrefix = `${path.basename(root)}.stale-`;
    const siblings = await fs.promises.readdir(parentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of siblings) {
      if (!entry.isDirectory() || !entry.name.startsWith(stalePrefix)) continue;
      const abs = path.join(parentDir, entry.name);
      try {
        const st = await fs.promises.stat(abs);
        if (now - st.mtimeMs < STALE_COVER_THUMB_DIR_GRACE_MS) continue;
        await fs.promises.rm(abs, { recursive: true, force: true });
        removedStaleDirs += 1;
      } catch {
        /* ignore */
      }
    }
    let liveBytes = live.reduce((sum, item) => sum + item.size, 0);
    if (liveBytes > COVER_THUMB_DISK_MAX_BYTES) {
      live.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of live) {
        if (liveBytes <= COVER_THUMB_DISK_MAX_BYTES) break;
        try {
          await fs.promises.unlink(item.abs);
          liveBytes -= item.size;
          removed += 1;
          removedBytes += item.size;
        } catch {
          /* ignore */
        }
      }
    }
    if (removed > 0 || scanned > 0 || removedStaleDirs > 0) {
      logSystemEvent('info', 'scheduler', 'cover-thumb disk GC', {
        scanned,
        removed,
        removedBytes,
        removedStaleDirs,
        liveBytes,
        maxBytes: COVER_THUMB_DISK_MAX_BYTES,
        ttlDays: config.coverThumbDiskTtlDays
      });
    }
  } catch (err) {
    logSystemEvent('warn', 'scheduler', 'cover-thumb disk GC failed', { error: err.message });
  }
}

/**
 * Reclaim orphaned `inpx-member-*` and `inpx-edit-*` temp entries left in `tempDirPath()`
 * after a crash or SIGKILL during archive editing. Only removes entries older than `maxAgeMs` (default 1 hour).
 */
export async function gcOrphanedEditTempEntries({
  baseDir = tempDirPath(),
  now = Date.now(),
  maxAgeMs = ORPHAN_EDIT_TEMP_MAX_AGE_MS
} = {}) {
  let scanned = 0;
  let removed = 0;
  if (!baseDir) return { scanned, removed };
  try {
    const entries = await fs.promises.readdir(baseDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!ORPHAN_EDIT_TEMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
      scanned += 1;
      const abs = path.join(baseDir, entry.name);
      try {
        const st = await fs.promises.lstat(abs);
        if (now - st.mtimeMs < maxAgeMs) continue;
        await fs.promises.rm(abs, { recursive: true, force: true });
        removed += 1;
      } catch {
        /* ignore concurrent removal or permission error */
      }
    }
    if (removed > 0) {
      logSystemEvent('info', 'scheduler', 'orphaned edit temp GC', { scanned, removed, baseDir });
    }
  } catch (err) {
    logSystemEvent('warn', 'scheduler', 'orphaned edit temp GC failed', { error: err.message });
  }
  return { scanned, removed };
}

function hasPendingBookSwaps() {
  try {
    return Boolean(db.prepare('SELECT 1 FROM book_swaps LIMIT 1').get());
  } catch {
    return false;
  }
}

/**
 * Retry `recoverBookFileSwaps()` if pending `book_swaps` rows remain after boot
 * (for example, when a NAS/SMB mount was not ready during initial startup).
 */
export async function runPendingBookSwapRecovery({
  recoverFn = null,
  hasPendingFn = hasPendingBookSwaps
} = {}) {
  if (!hasPendingFn()) {
    return { pending: false, recovered: 0, remaining: false };
  }
  if (swapRecoveryInFlight) return swapRecoveryInFlight;
  const run = (async () => {
    try {
      const recover = recoverFn || (await import('./book-file-edit.js')).recoverBookFileSwaps;
      const recovered = Number(await recover()) || 0;
      const remaining = Boolean(hasPendingFn());
      if (recovered > 0) {
        logSystemEvent('info', 'scheduler', 'recovered pending book swaps', { recovered, remaining });
      }
      return { pending: true, recovered, remaining };
    } catch (err) {
      logSystemEvent('warn', 'scheduler', 'pending book swap recovery failed', { error: err.message });
      return { pending: true, recovered: 0, remaining: Boolean(hasPendingFn()) };
    }
  })().finally(() => {
    if (swapRecoveryInFlight === run) swapRecoveryInFlight = null;
  });
  swapRecoveryInFlight = run;
  return run;
}

/* ── Чтение конфига из БД с учётом legacy ───────────────────────── */

const VALID_MODES = new Set(['off', 'interval', 'daily', 'weekly']);
const HH_MM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** Нормализовать поля формы расписания, включая старую форму с двумя name="time". */
export function parseScheduleForm(body = {}) {
  let mode = String(body.mode || '').toLowerCase().trim();
  if (!VALID_MODES.has(mode)) mode = 'off';

  const hours = Math.max(0, Math.min(8760, Math.floor(Number(body.hours) || 0)));
  let timeField = mode === 'weekly'
    ? (body.time_weekly ?? body.time)
    : (body.time_daily ?? body.time);
  if (Array.isArray(timeField)) {
    timeField = mode === 'weekly' ? timeField.at(-1) : timeField[0];
  }
  const timeRaw = String(timeField || '').trim();
  const time = HH_MM_RE.test(timeRaw) ? timeRaw : '';

  const dowField = body.dow;
  const dowArr = Array.isArray(dowField) ? dowField : (dowField ? [dowField] : []);
  const dow = dowArr
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    .filter((n, i, values) => values.indexOf(n) === i)
    .sort((a, b) => a - b)
    .join(',');
  const full = String(body.full || '') === '1';

  if (mode === 'interval' && hours <= 0) mode = 'off';
  if ((mode === 'daily' || mode === 'weekly') && !time) mode = 'off';
  if (mode === 'weekly' && !dow) mode = 'off';

  return { mode, hours, time, dow, full };
}

/** Извлечь все настройки расписания с легаси-fallback и валидацией. */
export function getScheduleConfig() {
  let mode = String(getSetting('scan_schedule_mode') || '').toLowerCase().trim();
  let hours = Math.max(0, Math.min(8760, Math.floor(Number(getSetting('scan_schedule_hours')) || 0)));
  let time = String(getSetting('scan_schedule_time') || '').trim();
  let dowRaw = String(getSetting('scan_schedule_dow') || '').trim();
  const full = String(getSetting('scan_schedule_full') || '') === '1';

  /* Legacy: если новый mode не задан, но есть scan_interval_hours — действуем как interval. */
  if (!VALID_MODES.has(mode)) {
    const legacyHours = Math.max(0, Math.min(8760, Math.floor(Number(getSetting('scan_interval_hours')) || 0)));
    if (legacyHours > 0) {
      mode = 'interval';
      hours = legacyHours;
    } else {
      mode = config.scanIntervalHours > 0 ? 'interval' : 'off';
      if (mode === 'interval') hours = config.scanIntervalHours;
    }
  }

  if (mode === 'interval' && hours <= 0) mode = 'off';
  if ((mode === 'daily' || mode === 'weekly') && !HH_MM_RE.test(time)) mode = 'off';

  /* Парсим DOW: «0,2,5» → [0,2,5]; для weekly должен быть непустым. */
  const dow = dowRaw.split(',')
    .map((s) => Number(String(s).trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    .filter((n, i, a) => a.indexOf(n) === i)
    .sort((a, b) => a - b);
  if (mode === 'weekly' && dow.length === 0) mode = 'off';

  return { mode, hours, time, dow, full };
}

/** Посчитать следующий запуск в виде timestamp (ms) или null. now — для тестируемости. */
export function computeNextRunAt(cfg, now = Date.now()) {
  if (!cfg || cfg.mode === 'off') return null;

  if (cfg.mode === 'interval') {
    if (!cfg.hours || cfg.hours <= 0) return null;
    return now + cfg.hours * 60 * 60 * 1000;
  }

  if (cfg.mode === 'daily' || cfg.mode === 'weekly') {
    const m = HH_MM_RE.exec(cfg.time);
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);

    /* Кандидат — сегодня в HH:MM в локальном времени. Используем Date(),
       поэтому DST-переходы обрабатываются корректно (Node учитывает TZ хоста). */
    const candidate = new Date(now);
    candidate.setHours(hh, mm, 0, 0);

    if (cfg.mode === 'daily') {
      if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 1);
      return candidate.getTime();
    }

    /* weekly: ищем ближайший разрешённый день недели (включая сегодня, если время ещё не прошло). */
    const allowed = new Set(cfg.dow);
    for (let i = 0; i < 8; i++) {
      const probe = new Date(candidate);
      probe.setDate(candidate.getDate() + i);
      if (i === 0 && probe.getTime() <= now) continue;
      if (allowed.has(probe.getDay())) return probe.getTime();
    }
    return null; // не должно случаться, но на всякий
  }

  return null;
}

/* ── Управление таймером ─────────────────────────────────────────── */

function clearScheduledTimer() {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  _nextRunAt = null;
}

/*
 * setTimeout не любит значений > 2^31-1 (≈24.85 дня). Кроме того, раз в сутки
 * полезно «просыпаться» и проверять текущий nextRunAt — на случай корректировки
 * системных часов или если интервал длиннее суток. Поэтому длинные ожидания
 * режутся на куски по MAX_TIMEOUT.
 *
 * КРИТИЧНО: в ветке «проснулись раньше срока» НЕ пересчитываем nextAt
 * (это ломало interval > 24h — каждое пробуждение сдвигало цель вперёд),
 * а вызываем chainTimer(nextAt) с тем же таргетом.
 */
const MAX_TIMEOUT = 24 * 60 * 60 * 1000;

function chainTimer(nextAt) {
  const delta = Math.max(1000, Math.min(MAX_TIMEOUT, nextAt - Date.now()));
  schedulerTimer = setTimeout(() => {
    schedulerTimer = null;

    if (Date.now() < nextAt) {
      /* Ещё не время — продолжаем ждать тот же таргет, не пересчитывая. */
      chainTimer(nextAt);
      return;
    }

    const liveCfg = getScheduleConfig();
    if (liveCfg.mode === 'off') {
      _nextRunAt = null;
      return;
    }

    logSystemEvent('info', 'scheduler', 'Scheduled scan triggered', {
      mode: liveCfg.mode, full: liveCfg.full
    });
    try {
      addScheduleLog({ mode: liveCfg.mode, full: liveCfg.full, status: 'started', message: '' });
    } catch (err) {
      console.warn('[scheduler] addScheduleLog failed:', err.message);
    }
    try {
      _triggerScanFn({ full: liveCfg.full });
    } catch (err) {
      logSystemEvent('error', 'scheduler', 'Scheduled scan failed', { error: err.message });
      try { addScheduleLog({ mode: liveCfg.mode, full: liveCfg.full, status: 'error', message: err.message }); } catch {}
    }

    /* После срабатывания пересчитываем — теперь это корректно: новый цикл. */
    scheduleNextRun();
  }, delta);

  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
}

function scheduleNextRun() {
  const cfg = getScheduleConfig();
  if (cfg.mode === 'off' || !_triggerScanFn) {
    _nextRunAt = null;
    return;
  }

  const nextAt = computeNextRunAt(cfg);
  if (!nextAt) {
    _nextRunAt = null;
    return;
  }

  _nextRunAt = nextAt;
  chainTimer(nextAt);
}

/**
 * Start the scan scheduler.
 * @param {(opts: { full: boolean }) => void} triggerScan
 */
export function startScanScheduler(triggerScan) {
  _triggerScanFn = triggerScan;

  /* Cover-thumb GC + orphaned edit temp GC — независимо от расписания сканирования. */
  if (!coverThumbGcTimer) {
    const runDailyHousekeeping = () => {
      void gcCoverThumbDiskCache();
      void gcOrphanedEditTempEntries();
    };
    coverThumbGcTimer = setInterval(runDailyHousekeeping, COVER_THUMB_GC_INTERVAL_MS);
    if (typeof coverThumbGcTimer.unref === 'function') coverThumbGcTimer.unref();
    startupGcTimer = setTimeout(() => {
      startupGcTimer = null;
      runDailyHousekeeping();
    }, 5 * 60_000);
    if (typeof startupGcTimer.unref === 'function') startupGcTimer.unref();
    // Run orphaned edit temp GC shortly after startup as well.
    void gcOrphanedEditTempEntries();
  }

  /* Periodic retry of pending book_swaps recovery (e.g. delayed NAS mount after boot). */
  if (!swapRecoveryTimer) {
    swapRecoveryStartupTimer = setTimeout(() => {
      swapRecoveryStartupTimer = null;
      void runPendingBookSwapRecovery();
    }, BOOK_SWAP_RECOVERY_INITIAL_DELAY_MS);
    if (typeof swapRecoveryStartupTimer.unref === 'function') swapRecoveryStartupTimer.unref();
    swapRecoveryTimer = setInterval(() => {
      void runPendingBookSwapRecovery();
    }, BOOK_SWAP_RECOVERY_INTERVAL_MS);
    if (typeof swapRecoveryTimer.unref === 'function') swapRecoveryTimer.unref();
  }

  const cfg = getScheduleConfig();
  if (cfg.mode === 'off') {
    logSystemEvent('info', 'scheduler', 'Scan scheduler disabled');
    _nextRunAt = null;
    return;
  }

  logSystemEvent('info', 'scheduler', 'Scan scheduler started', {
    mode: cfg.mode, hours: cfg.hours, time: cfg.time, dow: cfg.dow, full: cfg.full
  });
  scheduleNextRun();
}

export function stopScanScheduler() {
  clearScheduledTimer();
  if (coverThumbGcTimer) {
    clearInterval(coverThumbGcTimer);
    coverThumbGcTimer = null;
  }
  if (startupGcTimer) {
    clearTimeout(startupGcTimer);
    startupGcTimer = null;
  }
  if (swapRecoveryTimer) {
    clearInterval(swapRecoveryTimer);
    swapRecoveryTimer = null;
  }
  if (swapRecoveryStartupTimer) {
    clearTimeout(swapRecoveryStartupTimer);
    swapRecoveryStartupTimer = null;
  }
}

/**
 * Restart scheduler with current DB settings.
 * Called after admin changes scan schedule settings.
 */
export function restartScanScheduler() {
  clearScheduledTimer();
  if (_triggerScanFn) {
    const cfg = getScheduleConfig();
    if (cfg.mode === 'off') {
      logSystemEvent('info', 'scheduler', 'Scan scheduler disabled');
      return;
    }
    logSystemEvent('info', 'scheduler', 'Scan scheduler restarted', {
      mode: cfg.mode, hours: cfg.hours, time: cfg.time, dow: cfg.dow, full: cfg.full
    });
    scheduleNextRun();
  }
}

/** Время следующего запуска в ISO (или null). Для дашборда и API. */
export function getNextRunAt() {
  return _nextRunAt ? new Date(_nextRunAt).toISOString() : null;
}

/** Legacy: используется в renderAdminSources/route, оставляем для совместимости. */
export function getSchedulerIntervalHours() {
  const cfg = getScheduleConfig();
  return cfg.mode === 'interval' ? cfg.hours : 0;
}
