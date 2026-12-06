/**
 * Smoke test of the diagnostic/health routes registered by `src/routes/health.js`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { ZipArchive } from 'archiver';
import { config } from '../src/config.js';
import { initDb, db } from '../src/db.js';
import { registerHealthRoutes } from '../src/routes/health.js';

function createRealZip(destPath) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    const archive = new ZipArchive({ store: true });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    archive.append(Buffer.from('hello'), { name: 'sample.fb2' });
    archive.finalize().catch(reject);
  });
}

test('health, readiness, perf and archive probe routes respond with expected payloads', async (t) => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-health-smoke-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await createRealZip(path.join(dir, 'books-1.zip'));

  let validationOk = true;
  let currentUser = null;
  const app = express();
  app.use((req, res, next) => { req.user = currentUser; next(); });
  registerHealthRoutes(app, {
    getCachedStats: () => ({ totalBooks: 1, totalAuthors: 1 }),
    getServiceValidation: () => ({ ok: validationOk, checks: { db: validationOk } }),
    getPerfSnapshot: () => ({ routes: [], rssMb: 42 })
  });

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  // /health normal & minimal
  const healthRes = await fetch(`${base}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.service, 'inpx-library');

  const prevMinimal = config.healthMinimal;
  config.healthMinimal = true;
  try {
    const minRes = await fetch(`${base}/health`);
    assert.deepEqual(await minRes.json(), { ok: true });
  } finally {
    config.healthMinimal = prevMinimal;
  }

  // /api/index-status
  const idxRes = await fetch(`${base}/api/index-status`);
  assert.equal(idxRes.status, 200);
  assert.equal(idxRes.headers.get('cache-control'), 'no-store');
  const idxJson = await idxRes.json();
  assert.equal(idxJson.stats.totalBooks, 1);

  // /ready ok and 503
  const readyOk = await fetch(`${base}/ready`);
  assert.equal(readyOk.status, 200);
  assert.equal((await readyOk.json()).ok, true);

  validationOk = false;
  const readyFail = await fetch(`${base}/ready`);
  assert.equal(readyFail.status, 503);
  const readyFailJson = await readyFail.json();
  assert.equal(readyFailJson.ok, false);
  assert.equal(readyFailJson.code, 'SERVICE_NOT_READY');
  validationOk = true;

  // Admin-only endpoints reject anonymous and regular users
  assert.equal((await fetch(`${base}/health/perf`)).status, 401);
  assert.equal((await fetch(`${base}/api/health/archives`)).status, 401);
  currentUser = { username: 'user', role: 'user' };
  assert.equal((await fetch(`${base}/health/perf`)).status, 403);
  assert.equal((await fetch(`${base}/api/health/archives`)).status, 403);

  // Admin access
  currentUser = { username: 'admin', role: 'admin' };
  const perfRes = await fetch(`${base}/health/perf`);
  assert.equal(perfRes.status, 200);
  assert.deepEqual(await perfRes.json(), { ok: true, perf: { routes: [], rssMb: 42 } });

  // Archive probe: healthy source
  db.exec('DELETE FROM sources');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'ok-src', 'folder', ?, 1)`).run(dir);
  const okProbe = await fetch(`${base}/api/health/archives`);
  assert.equal(okProbe.status, 200);
  const okProbeJson = await okProbe.json();
  assert.equal(okProbeJson.ok, true);
  assert.equal(okProbeJson.total, 1);
  assert.equal(okProbeJson.checked, 1);
  assert.equal(okProbeJson.accessible, 1);

  // Archive probe: degraded (1 ok + 1 missing)
  const missingDir = path.join(dir, 'does-not-exist');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (2, 'bad-src', 'folder', ?, 1)`).run(missingDir);
  const degradedProbe = await fetch(`${base}/api/health/archives`);
  assert.equal(degradedProbe.status, 200);
  const degradedJson = await degradedProbe.json();
  assert.equal(degradedJson.ok, false);
  assert.equal(degradedJson.status, 'degraded');

  // Archive probe: unhealthy (only missing source -> 503)
  db.exec('DELETE FROM sources WHERE id = 1');
  const unhealthyProbe = await fetch(`${base}/api/health/archives`);
  assert.equal(unhealthyProbe.status, 503);
  const unhealthyJson = await unhealthyProbe.json();
  assert.equal(unhealthyJson.status, 'unhealthy');
});
