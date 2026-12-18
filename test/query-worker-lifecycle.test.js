import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initDb } from '../src/db.js';
import { queryAsync, stopQueryWorker } from '../src/services/query-pool.js';

test('stopQueryWorker followed immediately by a query is not clobbered by the old worker exit', async () => {
  initDb();
  try {
    assert.deepEqual(await queryAsync('SELECT 1 AS one'), [{ one: 1 }]);
    stopQueryWorker();
    // The old worker's terminate()/exit event may arrive after the replacement worker was created.
    assert.deepEqual(await queryAsync('SELECT 2 AS two'), [{ two: 2 }]);
  } finally {
    stopQueryWorker();
  }
});

test('a timed-out query retires its stuck worker so the next query gets a fresh one', async () => {
  initDb();
  let timedOut = false;
  try {
    const heavy = `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 20000000)
      SELECT COUNT(*) AS n FROM c`;
    await assert.rejects(
      () => queryAsync(heavy, [], { timeoutMs: 20 }),
      (err) => /query timeout/.test(err.message)
    );
    timedOut = true;
    const started = Date.now();
    const rows = await queryAsync('SELECT 7 AS x', [], { timeoutMs: 2000 });
    assert.deepEqual(rows, [{ x: 7 }], 'the next query must not queue behind the abandoned heavy SQL');
    assert.ok(Date.now() - started < 2000);
  } finally {
    stopQueryWorker();
    assert.equal(timedOut, true);
  }
});

test('an idle query worker does not keep the process alive (unref after listeners)', () => {
  const testEnvUrl = new URL('./test-env.js', import.meta.url).href;
  const fixture = fileURLToPath(new URL('./fixtures/query-worker-idle-exit.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', testEnvUrl, fixture], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 10_000
  });
  assert.equal(result.error?.code === 'ETIMEDOUT' ? 'timeout' : result.status, 0,
    `child did not exit after its query; unref() before the message listener is undone by it. stderr: ${String(result.stderr).slice(0, 500)}`);
  assert.match(result.stdout, /RESULT/);
});
