import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  initDb, db, createShelf, addBookToShelf,
} from '../src/db.js';
import { registerOpdsRoutes } from '../src/routes/opds.js';
import { registerOpdsV2Routes } from '../src/routes/opds-v2.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

test('OPDS bookmarks and shelf feeds paginate 100 books per page with next links', async (t) => {
  initDb();
  for (const table of ['bookmarks', 'shelf_books', 'shelves', 'books', 'sources']) db.exec(`DELETE FROM ${table}`);
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'opds-paging', 'folder', '/tmp/opds-paging', 1)").run();
  const insert = db.prepare(`INSERT INTO books (
    id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
    title_search, authors_search, series_search, genres_search, keywords_search,
    file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
  ) VALUES (?, ?, 'Author', '', '', '', ?, '', '', 0, ?, '', '', '', '', ?, '', 1, ?, 0, 'fb2', '2026-01-01', 'en', '', 0, 1)`);
  const ids = [];
  db.transaction(() => {
    for (let i = 1; i <= 101; i += 1) {
      const id = `pag-${i}`;
      ids.push(id);
      insert.run(id, `Book ${i}`, `book ${i}`, `book ${i}`, `b${i}.fb2`, id);
      db.prepare('INSERT INTO bookmarks(username, book_id, created_at) VALUES(?, ?, ?)')
        .run('admin', id, `2026-01-01 00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`);
    }
  })();
  const shelfId = createShelf('admin', 'OPDS Paging Shelf');
  for (const id of ids) addBookToShelf(shelfId, id);

  const app = express();
  registerOpdsRoutes(app, { baseUrl: () => 'http://x' });
  registerOpdsV2Routes(app, { baseUrl: () => 'http://x' });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}` };

  for (const [path, pick] of [
    ['/opds/user/bookmarks', (body) => ({ entries: (body.match(/<entry\b/g) || []).length, hasNext: /rel="next"/.test(body) })],
    [`/opds/user/shelves/${shelfId}`, (body) => ({ entries: (body.match(/<entry\b/g) || []).length, hasNext: /rel="next"/.test(body) })],
    ['/opds/v2/user/bookmarks', (body) => ({ entries: JSON.parse(body).publications.length, hasNext: JSON.stringify(JSON.parse(body).links).includes('rel":"next') })],
    [`/opds/v2/user/shelves/${shelfId}`, (body) => ({ entries: JSON.parse(body).publications.length, hasNext: JSON.stringify(JSON.parse(body).links).includes('rel":"next') })],
  ]) {
    const firstBody = await (await fetch(`${base}${path}`, { headers: auth })).text();
    const first = pick(firstBody);
    assert.equal(first.entries, 100, `${path} first page has 100 entries`);
    assert.equal(first.hasNext, true, `${path} first page links to next`);
    const secondBody = await (await fetch(`${base}${path}${path.includes('?') ? '&' : '?'}page=2`, { headers: auth })).text();
    const second = pick(secondBody);
    assert.equal(second.entries, 1, `${path} second page has the remaining entry`);
    assert.equal(second.hasNext, false, `${path} last page has no next link`);
  }
});
