/**
 * The boot series merge runs in `scripts/merge-series-qualifiers.js`, a separate process whose
 * `indexState.active` is always false. It must also read the cluster index lock in `meta`, or it
 * merged series while the server was indexing the same catalog.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initDb, db, setMeta, deleteMeta } from '../src/db.js';
import { config } from '../src/config.js';
import { mergeSeriesQualifierDuplicates } from '../src/inpx.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const BASE = 'тестовая серия для слияния';
const SUFFIXED = 'тестовая серия для слияния межавторская серия';

test('the series merge respects the cluster index lock', async (t) => {
  initDb();
  t.after(() => {
    db.prepare('DELETE FROM series_catalog WHERE name IN (?, ?)').run(BASE, SUFFIXED);
    setMeta('index_active', '');
    setMeta('index_pid', '');
    setMeta('index_heartbeat', '');
    deleteMeta('series_qualifier_merge_fp');
    deleteMeta('series_qualifier_merge_pid');
    stopQueryWorker();
  });

  db.prepare('DELETE FROM series_catalog WHERE name IN (?, ?)').run(BASE, SUFFIXED);
  deleteMeta('series_qualifier_merge_fp');
  db.prepare(`INSERT INTO series_catalog(name, display_name, sort_name, search_name, book_count)
    VALUES (?, 'Тестовая серия для слияния', ?, ?, 1)`).run(BASE, BASE, BASE);
  db.prepare(`INSERT INTO series_catalog(name, display_name, sort_name, search_name, book_count)
    VALUES (?, 'Тестовая серия для слияния [межавторская серия]', ?, ?, 1)`).run(SUFFIXED, SUFFIXED, SUFFIXED);

  /* Another worker holds the indexing lock: a live heartbeat from a live pid. */
  setMeta('index_active', '1');
  setMeta('index_pid', String(process.pid));
  setMeta('index_heartbeat', new Date().toISOString());

  assert.equal(await mergeSeriesQualifierDuplicates(), 0, 'no merge while the catalog is being indexed');
  assert.ok(
    db.prepare('SELECT 1 FROM series_catalog WHERE name = ?').get(SUFFIXED),
    'the suffixed series is still there'
  );

  setMeta('index_active', '');
  setMeta('index_pid', '');
  setMeta('index_heartbeat', '');
  deleteMeta('series_qualifier_merge_fp');

  const runChild = () => execFileSync(process.execPath, [
    fileURLToPath(new URL('../scripts/merge-series-qualifiers.js', import.meta.url)),
  ], { env: { ...process.env, DATA_DIR: config.dataDir }, encoding: 'utf8', timeout: 15_000 });

  setMeta('series_qualifier_merge_pid', String(process.pid));
  assert.match(runChild(), /"merged":0/, 'the boot process respects a running merge');
  deleteMeta('series_qualifier_merge_pid');
  // A second connection starts indexing just after the last base lookup.
  const peer = new Database(db.name);
  const prepare = db.prepare.bind(db);
  const hook = t.mock.method(db, 'prepare', (sql) => {
    const stmt = prepare(sql);
    if (!sql.includes('search_name AS searchName FROM series_catalog WHERE name = ?')) return stmt;
    const get = stmt.get.bind(stmt);
    stmt.get = (name) => {
      const row = get(name);
      if (name === BASE) {
        const put = peer.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
        peer.transaction(() => {
          put.run('index_pid', String(process.pid));
          put.run('index_heartbeat', new Date().toISOString());
          put.run('index_active', '1');
        }).immediate();
      }
      return row;
    };
    return stmt;
  });
  try {
    assert.equal(await mergeSeriesQualifierDuplicates(), 0, 'index started before the first write');
    assert.ok(prepare('SELECT 1 FROM series_catalog WHERE name = ?').get(SUFFIXED));
    assert.equal(prepare("SELECT 1 FROM meta WHERE key = 'series_qualifier_merge_fp'").get(), undefined);
  } finally {
    hook.mock.restore();
    peer.close();
    setMeta('index_active', '');
    setMeta('index_pid', '');
    setMeta('index_heartbeat', '');
  }
  const output = runChild();
  assert.match(output, /"merged":1/, 'the boot process merges once the lock is gone');
  assert.equal((output.match(/\[index\] catalog: пересчёт/g) || []).length, 1, 'a successful merge refreshes counts once');
  assert.equal(
    db.prepare('SELECT 1 FROM series_catalog WHERE name = ?').get(SUFFIXED),
    undefined,
    'the suffixed series was folded into the base one'
  );
});
