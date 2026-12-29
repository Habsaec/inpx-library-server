import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { launchBackground } from '../src/services/background-process.js';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { db, initDb, ensureActiveBooksProjection, isActiveBooksProjectionFresh, isBackgroundMaintenanceBusy,
  getActiveBooksProjectionFingerprint, scheduleActiveBooksProjection, setSetting, setMeta, rebuildActiveBooksView } from '../src/db.js';
import { config } from '../src/config.js';
import { createPerfMetricsMiddleware } from '../src/services/perf-metrics.js';
import { registerHealthRoutes } from '../src/routes/health.js';
import { registerBrowseApiRoutes } from '../src/routes/browse-api.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const state = () => db.prepare('SELECT dirty, generation FROM active_books_projection_state WHERE id = 1').get();
const dirty = () => db.prepare('UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1').run();
const visible = (id) => Boolean(db.prepare('SELECT 1 FROM active_book_ids WHERE book_id = ?').get(id));
function holdRequest() {
  const res = new EventEmitter();
  res.statusCode = 200;
  createPerfMetricsMiddleware()({ method: 'GET', path: '/held-request' }, res, () => {});
  return () => res.emit('finish');
}
async function waitFor(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'condition reached before timeout');
    await delay(10);
  }
}

before(async () => {
  initDb();
  db.prepare(`INSERT INTO books(id, title, title_sort, title_search, lang, deleted, ext)
    VALUES('projection-a', 'Projection A', 'projection a', 'projection a', 'ru', 0, 'fb2'),
          ('projection-b', 'Projection B', 'projection b', 'projection b', 'en', 0, 'fb2')`).run();
  await ensureActiveBooksProjection();
});
after(() => stopQueryWorker());

test('book inserts and deletes maintain membership without a full pass', () => {
  const generation = state().generation;
  db.prepare("INSERT INTO books(id, title, lang, deleted) VALUES('projection-new', 'New', 'ru', 0)").run();
  assert.equal(visible('projection-new'), true);
  assert.equal(isActiveBooksProjectionFresh(), true);
  db.prepare("DELETE FROM books WHERE id = 'projection-new'").run();
  assert.equal(visible('projection-new'), false);
  assert.equal(isActiveBooksProjectionFresh(), true);
  assert.equal(state().generation, generation);
});

test('a database with the original projection state schema is upgraded additively', async () => {
  db.exec(`DROP TABLE active_books_projection_state;
    CREATE TABLE active_books_projection_state(id INTEGER PRIMARY KEY CHECK(id = 1), dirty INTEGER NOT NULL DEFAULT 1);
    INSERT INTO active_books_projection_state(id, dirty) VALUES(1, 0);`);
  initDb();
  assert.equal(state().generation, 0);
  assert.equal(state().dirty, 0);
  dirty();
  assert.equal(await ensureActiveBooksProjection(), true);
});

test('a rowid move during a full scan invalidates that pass', async () => {
  dirty();
  let raced = false;
  let passes = 0;
  const maintenanceStates = [];
  await ensureActiveBooksProjection({ onProgress: () => {
    passes += 1;
    maintenanceStates.push(isBackgroundMaintenanceBusy());
    if (raced) return;
    raced = true;
    db.prepare("UPDATE books SET rowid = rowid + 100 WHERE id = 'projection-a'").run();
    assert.equal(state().dirty, 1);
  } });
  assert.equal(passes, 2);
  assert.deepEqual(maintenanceStates, [true, true]);
  assert.equal(isBackgroundMaintenanceBusy(), false);
  assert.equal(visible('projection-a'), true);
});

test('genre and suppression changes keep the per-book projection equal to the dynamic view', async () => {
  const excluded = Number(db.prepare("INSERT INTO genres_catalog(name) VALUES('projection-hidden')").run().lastInsertRowid);
  const allowed = Number(db.prepare("INSERT INTO genres_catalog(name) VALUES('projection-visible')").run().lastInsertRowid);
  setSetting('excluded_genres', 'projection-hidden');
  setSetting('show_deleted_books', '1');
  await rebuildActiveBooksView();
  const compare = () => {
    assert.equal(isActiveBooksProjectionFresh(), true);
    for (const id of ['projection-a', 'projection-b']) {
      assert.equal(visible(id), Boolean(db.prepare('SELECT 1 FROM active_books WHERE id = ?').get(id)), id);
    }
  };
  try {
    db.prepare('INSERT INTO book_genres(book_id, genre_id) VALUES(?, ?)').run('projection-a', excluded);
    compare();
    assert.equal(visible('projection-a'), false);
    db.prepare('INSERT INTO book_genres(book_id, genre_id) VALUES(?, ?)').run('projection-a', allowed);
    compare();
    assert.equal(visible('projection-a'), true);
    db.prepare('UPDATE book_genres SET book_id = ? WHERE book_id = ? AND genre_id = ?').run('projection-b', 'projection-a', excluded);
    compare();
    db.prepare('DELETE FROM book_genres WHERE genre_id = ?').run(excluded);
    db.prepare("UPDATE books SET deleted = 1 WHERE id IN ('projection-a', 'projection-b')").run();
    compare();
    db.prepare("INSERT INTO suppressed_books(book_id, title, authors, reason) VALUES('projection-a', 'A', '', 'test')").run();
    compare();
    assert.equal(visible('projection-a'), false);
    db.prepare("UPDATE suppressed_books SET book_id = 'projection-b' WHERE book_id = 'projection-a'").run();
    compare();
    db.prepare("DELETE FROM suppressed_books WHERE book_id = 'projection-b'").run();
    compare();
  } finally {
    db.exec("DELETE FROM book_genres WHERE book_id IN ('projection-a', 'projection-b'); UPDATE books SET deleted = 0");
    setSetting('excluded_genres', '');
    setSetting('show_deleted_books', '0');
    await rebuildActiveBooksView();
  }
});

test('background scheduling waits for an active request', async () => {
  const release = holdRequest();
  const generation = state().generation;
  dirty();
  try {
    scheduleActiveBooksProjection(1);
    await delay(80);
    assert.deepEqual(state(), { dirty: 1, generation });
  } finally { release(); }
  await waitFor(() => isActiveBooksProjectionFresh() && !isBackgroundMaintenanceBusy());
});

test('source enable changes update the projection incrementally; unchanged values do not', async () => {
  const sourceId = Number(db.prepare("INSERT INTO sources(name, type, path, enabled) VALUES('projection source', 'folder', 'projection-source', 1)").run().lastInsertRowid);
  db.prepare("UPDATE books SET source_id = ? WHERE id = 'projection-a'").run(sourceId);
  const generation = state().generation;
  db.prepare('UPDATE sources SET enabled = enabled WHERE id = ?').run(sourceId);
  assert.equal(isActiveBooksProjectionFresh(), true);
  db.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').run(sourceId);
  assert.equal(isActiveBooksProjectionFresh(), true);
  assert.equal(visible('projection-a'), false);
  db.prepare('UPDATE sources SET enabled = 1 WHERE id = ?').run(sourceId);
  assert.equal(isActiveBooksProjectionFresh(), true);
  assert.equal(visible('projection-a'), true);
  assert.equal(state().generation, generation, 'toggle does not require a full rebuild');
  try {
    db.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').run(sourceId);
    assert.equal(visible('projection-a'), false);
    await ensureActiveBooksProjection();
  } finally {
    db.prepare("UPDATE books SET source_id = NULL WHERE id = 'projection-a'").run();
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    await ensureActiveBooksProjection();
  }
});

test('scheduled projection maintenance waits for a live indexing process', async () => {
  const generation = state().generation;
  dirty();
  setMeta('index_active', '1');
  setMeta('index_pid', String(process.pid));
  setMeta('index_heartbeat', new Date().toISOString());
  try {
    scheduleActiveBooksProjection(1);
    await delay(80);
    assert.deepEqual(state(), { dirty: 1, generation });
  } finally {
    setMeta('index_active', '');
    setMeta('index_pid', '');
    setMeta('index_heartbeat', '');
  }
  await waitFor(() => isActiveBooksProjectionFresh() && !isBackgroundMaintenanceBusy());
});

test('a filter change during a pass is rebuilt before the new fingerprint is published', async () => {
  dirty();
  let changing;
  let changed = false;
  try {
    await ensureActiveBooksProjection({ onProgress: () => {
      if (changed) return;
      changed = true;
      setSetting('excluded_languages', 'en');
      changing = rebuildActiveBooksView();
    } });
    await changing;
    assert.equal(changed, true);
    assert.equal(isActiveBooksProjectionFresh(), true);
    assert.equal(visible('projection-a'), true);
    assert.equal(visible('projection-b'), false);
  } finally {
    setSetting('excluded_languages', '');
    await rebuildActiveBooksView();
  }
});

test('health and catalog answer while a background pass is paused for a request', async (t) => {
  const app = express();
  app.use(createPerfMetricsMiddleware());
  app.use((req, res, next) => { req.user = { username: 'admin', role: 'admin' }; next(); });
  registerHealthRoutes(app, {});
  registerBrowseApiRoutes(app);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  let release;
  let started;
  const building = new Promise(resolve => { started = resolve; });
  dirty();
  const pending = ensureActiveBooksProjection({ background: true, onProgress: () => { release = holdRequest(); started(); } });
  try {
    await building;
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const route of ['/health', '/api/catalog']) {
      const response = await fetch(base + route, { signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(state().dirty, 2, 'HTTP answered before the background pass completed');
    }
  } finally { release?.(); await pending; }
  assert.equal(isActiveBooksProjectionFresh(), true);
});

test('an explicit rebuild can join a paused background pass without waiting for its own request', async () => {
  let release;
  let started;
  const building = new Promise(resolve => { started = resolve; });
  dirty();
  const pending = ensureActiveBooksProjection({ background: true, onProgress: () => { release = holdRequest(); started(); } });
  try {
    await building;
    const explicit = ensureActiveBooksProjection();
    assert.equal(explicit, pending);
    assert.equal(await explicit, true);
  } finally { release?.(); await pending; }
});

test('a newer worker supersedes an older paused worker without corrupting its result', async () => {
  let release;
  let started;
  const building = new Promise(resolve => { started = resolve; });
  dirty();
  const pending = ensureActiveBooksProjection({ background: true, onProgress: () => { release = holdRequest(); started(); } });
  try {
    await building;
    const generation = state().generation;
    const worker = launchBackground(new URL('../src/services/active-books-projection-worker.js', import.meta.url));
    worker.send({ dbPath: config.dbPath, fingerprint: getActiveBooksProjectionFingerprint(),
      filters: { excluded: '', excludedGenres: '', showDeleted: false, langs: [], genres: [] } });
    const result = await new Promise((resolve, reject) => {
      worker.on('message', message => {
        if (message.type === 'checkpoint') worker.send({ type: 'continue' });
        else if (message.type === 'done') resolve(message);
        else if (message.type === 'error') reject(new Error(message.message));
      });
      worker.on('error', reject);
    });
    assert.equal(result.published, true);
    assert.equal(state().generation, generation + 1);
  } finally { release?.(); await pending; }
  assert.equal(isActiveBooksProjectionFresh(), true);
  assert.equal(visible('projection-a'), true);
  assert.equal(visible('projection-b'), true);
});
