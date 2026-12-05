/**
 * The boot series merge runs in `scripts/merge-series-qualifiers.js`, a separate process whose
 * `indexState.active` is always false. It must also read the cluster index lock in `meta`, or it
 * merged series while the server was indexing the same catalog.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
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
  const output = runChild();
  assert.match(output, /"merged":1/, 'the boot process merges once the lock is gone');
  assert.equal((output.match(/\[index\] catalog: пересчёт/g) || []).length, 1, 'a successful merge refreshes counts once');
  assert.equal(
    db.prepare('SELECT 1 FROM series_catalog WHERE name = ?').get(SUFFIXED),
    undefined,
    'the suffixed series was folded into the base one'
  );
});
