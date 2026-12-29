import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBackground } from '../src/services/background-process.js';
import { initDb, db, addSource, getMeta } from '../src/db.js';
import { getIndexStatus, startSourceIndexing, startBackgroundIndexing,
  requestIndexPause, requestIndexResume, requestIndexStop } from '../src/inpx.js';

async function until(predicate) {
  const end = Date.now() + 20000;
  while (!predicate()) {
    if (Date.now() > end) assert.fail(JSON.stringify(getIndexStatus()));
    await delay(50);
  }
}

test('a crashed background job rejects and the next job gets its own process', async () => {
  const script = path.join(path.dirname(db.name), 'ipc-test.mjs');
  fs.writeFileSync(script, `
    process.once('message', crash => {
      process.send({ progress: process.pid }, () => {
        if (crash) process.exit(2);
        else process.send({ result: process.pid }, () => process.exit(0));
      });
    });
  `);
  const url = pathToFileURL(script);
  try {
    let pid;
    await assert.rejects(runBackground(url, true, value => { pid = value; }), /exited .*2/);
    assert.ok(pid && pid !== process.pid);
    assert.notEqual(await runBackground(url, false), process.pid);
  } finally { fs.unlinkSync(script); }
});

test('HTTP owner retains control of a paused child index and sees committed books', async () => {
  initDb();
  const dir = fs.mkdtempSync(path.join(path.dirname(db.name), 'scan-'));
  const source = addSource({ type: 'folder', name: 'Child scan', path: dir, fastScan: true });
  fs.writeFileSync(path.join(dir, 'child.fb2'), '<FictionBook/>');
  fs.writeFileSync(path.join(dir, 'childsecond.fb2'), '<FictionBook/>');
  try {
    assert.equal(startSourceIndexing(source.id), true);
    assert.equal(requestIndexPause(), true);
    await until(() => getIndexStatus().paused);
    assert.equal(getMeta('index_pid'), String(process.pid));
    assert.equal(startBackgroundIndexing(), false);
    assert.equal(requestIndexResume(), true);
    await until(() => !getIndexStatus().active);
    assert.equal(getIndexStatus().error, '');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM books WHERE source_id=?').get(source.id).n, 2);
    assert.equal(getMeta('books_fts_dirty'), '0');
    assert.ok(db.prepare("SELECT rowid FROM books_fts WHERE books_fts MATCH 'childsecond'").get());
    assert.equal(startBackgroundIndexing(), true);
    assert.equal(requestIndexPause(), true);
    await until(() => getIndexStatus().paused);
    assert.equal(requestIndexStop(), true);
    await until(() => !getIndexStatus().active);
    assert.equal(getMeta('index_pid'), '');
    assert.equal(getIndexStatus().error, '');
  } finally {
    if (getIndexStatus().active) requestIndexStop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
