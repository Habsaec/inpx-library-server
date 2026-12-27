import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveClusterWorkerCount,
  resolveClusterCacheBudget
} from '../src/services/cache-registry.js';
import { config } from '../src/config.js';

test('resolveClusterWorkerCount handles single-process, CLUSTER_WORKERS, INPX_CLUSTER_WORKERS, and CPU clamping', () => {
  assert.equal(resolveClusterWorkerCount({}, 8), 1);
  assert.equal(resolveClusterWorkerCount({ CLUSTER_WORKERS: '0' }, 8), 1);
  assert.equal(resolveClusterWorkerCount({ CLUSTER_WORKERS: '1' }, 8), 1);
  assert.equal(resolveClusterWorkerCount({ CLUSTER_WORKERS: '4' }, 8), 4);
  assert.equal(resolveClusterWorkerCount({ CLUSTER_WORKERS: '16' }, 4), 4, 'clamped to cpuCount');
  assert.equal(resolveClusterWorkerCount({ CLUSTER_WORKERS: '8', INPX_CLUSTER_WORKERS: '3' }, 8), 3);
  assert.equal(resolveClusterWorkerCount({ CLUSTER_WORKERS: 'invalid' }, 8), 1);
});

test('resolveClusterCacheBudget scales defaults by 1/workerCount with sensible minimums and respects env overrides', () => {
  const MB = 1024 * 1024;

  // Single worker: unchanged default
  assert.equal(
    resolveClusterCacheBudget('COVER_THUMB_CACHE_MAX_BYTES', 64 * MB, {
      env: {},
      envMin: 1024,
      scaledMin: 8 * MB,
      workerCount: 1
    }),
    64 * MB
  );

  // 4 workers: proportional 1/4 budget
  assert.equal(
    resolveClusterCacheBudget('COVER_THUMB_CACHE_MAX_BYTES', 64 * MB, {
      env: {},
      envMin: 1024,
      scaledMin: 8 * MB,
      workerCount: 4
    }),
    16 * MB
  );

  // 16 workers: clamped to scaledMin (8 MB), not 4 MB
  assert.equal(
    resolveClusterCacheBudget('COVER_THUMB_CACHE_MAX_BYTES', 64 * MB, {
      env: {},
      envMin: 1024,
      scaledMin: 8 * MB,
      workerCount: 16
    }),
    8 * MB
  );

  // Explicit env override wins without dividing by workerCount or clamping up to scaledMin
  assert.equal(
    resolveClusterCacheBudget('COVER_THUMB_CACHE_MAX_BYTES', 64 * MB, {
      env: { COVER_THUMB_CACHE_MAX_BYTES: '2048', CLUSTER_WORKERS: '4' },
      envMin: 1024,
      scaledMin: 8 * MB,
      workerCount: 4
    }),
    2048
  );

  // PAGE_CACHE_MAX scales cleanly
  assert.equal(
    resolveClusterCacheBudget('PAGE_CACHE_MAX', 600, {
      env: {},
      envMin: 1,
      scaledMin: 100,
      workerCount: 4
    }),
    150
  );
  assert.equal(
    resolveClusterCacheBudget('PAGE_CACHE_MAX', 600, {
      env: {},
      envMin: 1,
      scaledMin: 100,
      workerCount: 12
    }),
    100
  );
});

test('in-memory cache modules scale their budgets in a child process when CLUSTER_WORKERS > 1', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-cluster-budget-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const probeScript = `
    const constants = await import('./src/constants.js');
    const cover = await import('./src/services/cover.js');
    const sidecar = await import('./src/flibusta-sidecar.js');
    const { cacheRegistry } = await import('./src/services/cache-registry.js');
    const coverStats = cover.getCoverThumbMemoryCacheStats();
    const authorStats = sidecar.getFlibustaAuthorExtrasCacheStats();
    const regStats = cacheRegistry.getStats();
    process.stdout.write('\\n__BUDGET_JSON__' + JSON.stringify({
      clusterWorkers: regStats.clusterWorkers,
      pageCacheMax: constants.PAGE_CACHE_MAX,
      detailsCacheMax: constants.DETAILS_CACHE_MAX,
      coverMaxEntries: coverStats.maxEntries,
      coverMaxBytes: coverStats.maxBytes,
      authorMaxEntries: authorStats.maxEntries,
      authorMaxBytes: authorStats.maxBytes,
      sidecarCoverMaxBytes: regStats.caches.flibustaSidecarCover.maxBytes
    }) + '\\n');
  `;

  const baseEnv = { ...process.env, DATA_DIR: tmpDir };
  for (const key of [
    'CLUSTER_WORKERS',
    'INPX_CLUSTER_WORKERS',
    'PAGE_CACHE_MAX',
    'DETAILS_CACHE_MAX',
    'COVER_THUMB_CACHE_MAX_ENTRIES',
    'COVER_THUMB_CACHE_MAX_BYTES',
    'FLIBUSTA_AUTHOR_EXTRAS_CACHE_MAX_ENTRIES',
    'FLIBUSTA_AUTHOR_EXTRAS_CACHE_MAX_BYTES',
    'SIDECAR_COVER_CACHE_MAX_BYTES'
  ]) {
    delete baseEnv[key];
  }

  const runProbe = (extraEnv) => {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: config.rootDir,
      env: { ...baseEnv, ...extraEnv },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const marker = '__BUDGET_JSON__';
    const line = out.split(/\r?\n/).find((l) => l.startsWith(marker));
    assert.ok(line, `expected probe output line starting with ${marker}`);
    return JSON.parse(line.slice(marker.length));
  };

  const single = runProbe({ CLUSTER_WORKERS: '1' });
  const clustered = runProbe({ INPX_CLUSTER_WORKERS: '4', CLUSTER_WORKERS: '4' });
  const overridden = runProbe({
    INPX_CLUSTER_WORKERS: '4',
    CLUSTER_WORKERS: '4',
    COVER_THUMB_CACHE_MAX_BYTES: '5000000',
    PAGE_CACHE_MAX: '777'
  });

  const expectedWorkers = clustered.clusterWorkers;
  assert.ok(expectedWorkers >= 1);
  if (expectedWorkers > 1) {
    assert.ok(clustered.coverMaxBytes < single.coverMaxBytes, 'coverMaxBytes scales down under cluster');
    assert.ok(clustered.coverMaxEntries < single.coverMaxEntries, 'coverMaxEntries scales down under cluster');
    assert.ok(clustered.authorMaxBytes < single.authorMaxBytes, 'authorMaxBytes scales down under cluster');
    assert.ok(clustered.pageCacheMax < single.pageCacheMax, 'pageCacheMax scales down under cluster');
    assert.ok(clustered.detailsCacheMax < single.detailsCacheMax, 'detailsCacheMax scales down under cluster');
    assert.ok(clustered.sidecarCoverMaxBytes < single.sidecarCoverMaxBytes, 'sidecarCoverMaxBytes scales down under cluster');
  }
  assert.equal(overridden.coverMaxBytes, 5_000_000, 'explicit COVER_THUMB_CACHE_MAX_BYTES override is not scaled');
  assert.equal(overridden.pageCacheMax, 777, 'explicit PAGE_CACHE_MAX override is not scaled');
});
