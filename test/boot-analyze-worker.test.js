import assert from 'node:assert/strict';
import test from 'node:test';
import { initDb, db, ensureSchemaIndexes, booksIndexStatsMissing } from '../src/db.js';
import { runDbMaintenance, stopDbMaintenance } from '../src/services/db-maintenance.js';

const hasAuthorsIndexStat = () => {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_stat1 WHERE tbl = 'authors' AND idx = 'idx_authors_name'").get());
  } catch {
    return false; // sqlite_stat1 does not exist before the first ANALYZE
  }
};

async function waitFor(check, timeoutMs = 10_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

test('boot ANALYZE of missing books planner stats also runs in the maintenance worker', async () => {
  initDb();
  ensureSchemaIndexes({ sync: true });
  db.prepare("INSERT INTO books (id, title, deleted, source_id) VALUES ('boot-stats-book', 'Boot stats', 0, NULL)").run();
  db.exec('ANALYZE');
  db.prepare("DELETE FROM sqlite_stat1 WHERE tbl = 'books'").run();
  assert.equal(booksIndexStatsMissing(), true);

  const originalExec = db.exec.bind(db);
  const blockingSqlOnMainThread = [];
  db.exec = (sql) => {
    if (/^\s*ANALYZE\b/i.test(String(sql))) blockingSqlOnMainThread.push(String(sql).slice(0, 80));
    return originalExec(sql);
  };
  try {
    ensureSchemaIndexes();
    const analyzed = await waitFor(() => !booksIndexStatsMissing());
    await runDbMaintenance('stats');
    assert.equal(analyzed, true, 'missing books planner stats were rebuilt');
    assert.deepEqual(blockingSqlOnMainThread, [],
      'missing-stats ANALYZE must not run on the request-thread connection');
  } finally {
    db.exec = originalExec;
  }
});

test('boot ANALYZE after creating schema indexes runs in the maintenance worker', async () => {
  initDb();
  // ANALYZE writes no sqlite_stat1 row for an empty table; seed authors so the recreated
  // idx_authors_name index gets a row we can wait for.
  db.prepare("INSERT INTO authors(name, display_name, sort_name, search_name) VALUES('zzboot', 'Zz Boot', 'zz boot', 'zz boot')").run();
  db.exec('DROP INDEX IF EXISTS idx_authors_name');
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index' AND name = 'idx_authors_name'").get().c,
    0
  );

  // The synchronous fallback (analyzeDatabaseYielding) runs ANALYZE through this connection's exec().
  // A worker-thread ANALYZE uses its own connection and must leave the main connection untouched.
  // CREATE INDEX is one multi-second statement on a big books table: it must also stay off the
  // request-thread connection after boot.
  const originalExec = db.exec.bind(db);
  const blockingSqlOnMainThread = [];
  db.exec = (sql) => {
    if (/^\s*(?:ANALYZE|CREATE\s+(?:UNIQUE\s+)?INDEX)\b/i.test(String(sql))) {
      blockingSqlOnMainThread.push(String(sql).slice(0, 80));
    }
    return originalExec(sql);
  };
  try {
    ensureSchemaIndexes();
    const analyzed = await waitFor(hasAuthorsIndexStat);
    // The maintenance queue is FIFO: this resolves only after the queued ANALYZE finished.
    await runDbMaintenance('stats');
    assert.equal(analyzed, true, 'boot ANALYZE wrote sqlite_stat1 for the recreated index');
    assert.deepEqual(blockingSqlOnMainThread, [],
      'boot schema index creation and ANALYZE must not run on the request thread connection');
  } finally {
    db.exec = originalExec;
    stopDbMaintenance();
  }
});
