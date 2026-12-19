/**
 * Unit tests for `src/services/scheduler.js`: cover-thumb disk GC,
 * scheduler lifecycle (start / restart / stop), and legacy interval fallback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { initDb, setSetting } from '../src/db.js';
import {
  gcCoverThumbDiskCache,
  startScanScheduler,
  restartScanScheduler,
  stopScanScheduler,
  getNextRunAt,
  getSchedulerIntervalHours
} from '../src/services/scheduler.js';

test('gcCoverThumbDiskCache removes expired thumbnails and preserves fresh ones', async () => {
  initDb();
  const cacheSub = path.join(config.dataDir, 'cover-thumb-cache', 'ab');
  fs.mkdirSync(cacheSub, { recursive: true });
  const oldFile = path.join(cacheSub, 'old.webp');
  const freshFile = path.join(cacheSub, 'fresh.webp');
  fs.writeFileSync(oldFile, Buffer.alloc(64, 1));
  fs.writeFileSync(freshFile, Buffer.alloc(64, 2));

  const past = new Date(Date.now() - (config.coverThumbDiskTtlDays + 5) * 24 * 60 * 60_000);
  fs.utimesSync(oldFile, past, past);

  await gcCoverThumbDiskCache();

  assert.equal(fs.existsSync(oldFile), false, 'expired thumbnail should be deleted');
  assert.equal(fs.existsSync(freshFile), true, 'fresh thumbnail should be kept');
});

test('cover-thumb GC removes abandoned stale sibling directories and keeps recent ones', async () => {
  initDb();
  const parent = config.dataDir;
  const oldStale = path.join(parent, 'cover-thumb-cache.stale-old-1');
  const freshStale = path.join(parent, 'cover-thumb-cache.stale-fresh-1');
  fs.mkdirSync(oldStale, { recursive: true });
  fs.mkdirSync(freshStale, { recursive: true });
  fs.writeFileSync(path.join(oldStale, 'thumb.webp'), Buffer.alloc(32, 1));
  fs.writeFileSync(path.join(freshStale, 'thumb.webp'), Buffer.alloc(32, 2));
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  fs.utimesSync(oldStale, old, old);
  try {
    await gcCoverThumbDiskCache();
    assert.equal(fs.existsSync(oldStale), false, 'abandoned stale cache directory is reclaimed');
    assert.equal(fs.existsSync(freshStale), true, 'a recent rename may still be waiting for its async removal');
  } finally {
    fs.rmSync(oldStale, { recursive: true, force: true });
    fs.rmSync(freshStale, { recursive: true, force: true });
  }
});

test('scan scheduler starts, restarts across modes, and stops cleanly', (t) => {
  initDb();
  t.after(() => {
    stopScanScheduler();
    setSetting('scan_schedule_mode', 'off');
    setSetting('scan_interval_hours', '0');
  });

  // Disabled mode
  setSetting('scan_schedule_mode', 'off');
  startScanScheduler(() => {});
  assert.equal(getNextRunAt(), null);
  assert.equal(getSchedulerIntervalHours(), 0);

  // Interval mode
  setSetting('scan_schedule_mode', 'interval');
  setSetting('scan_schedule_hours', '6');
  restartScanScheduler();
  const nextInterval = getNextRunAt();
  assert.ok(nextInterval && !Number.isNaN(Date.parse(nextInterval)), 'interval mode schedules next run');
  assert.equal(getSchedulerIntervalHours(), 6);

  // Daily mode
  setSetting('scan_schedule_mode', 'daily');
  setSetting('scan_schedule_time', '03:30');
  restartScanScheduler();
  const nextDaily = getNextRunAt();
  assert.ok(nextDaily && !Number.isNaN(Date.parse(nextDaily)), 'daily mode schedules next run');
  assert.equal(getSchedulerIntervalHours(), 0);

  // Legacy fallback when scan_schedule_mode is cleared
  setSetting('scan_schedule_mode', '');
  setSetting('scan_interval_hours', '12');
  restartScanScheduler();
  assert.equal(getSchedulerIntervalHours(), 12);
  assert.ok(getNextRunAt());

  // Stop clears next run
  stopScanScheduler();
  assert.equal(getNextRunAt(), null);
});
