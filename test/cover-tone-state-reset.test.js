import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import {
  setCoverTone, hasCoverTone, clearCoverToneMemoryState, deleteCoverTones
} from '../src/services/cover-tones.js';

test('catalog invalidation clears process-local cover tone knowledge in every worker', () => {
  initDb();
  const id = 'tone-state-reset-book';
  db.prepare('DELETE FROM cover_tones WHERE book_id = ?').run(id);
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (9921, 'tone-state-src', 'folder', '/tmp/tone-state', 1)").run();
  db.prepare(`INSERT OR REPLACE INTO books (id, title, authors, title_search, authors_search, genres, ext, lang, archive_name, file_name, deleted, source_id)
    VALUES (?, 'Tone State Book', 'Author', 'tone state book', 'author', 'sf', 'fb2', 'en', '', 'tone.fb2', 0, 9921)`).run(id);
  setCoverTone(id, '#112233', 'old-lqip');
  assert.equal(hasCoverTone(id), true);
  db.prepare('DELETE FROM cover_tones WHERE book_id = ?').run(id);
  assert.equal(hasCoverTone(id), true, 'the per-process known cache is intentionally sticky before reset');
  clearCoverToneMemoryState();
  assert.equal(hasCoverTone(id), false, 'catalog-indexed invalidation must drop the cached known bit');
});

test('bulk deleteCoverTones removes rows in chunks', () => {
  initDb();
  const ids = ['tone-bulk-1', 'tone-bulk-2', 'tone-bulk-3'];
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (9922, 'tone-bulk-src', 'folder', '/tmp/tone-bulk', 1)").run();
  for (const id of ids) {
    db.prepare(`INSERT OR REPLACE INTO books (id, title, authors, title_search, authors_search, genres, ext, lang, archive_name, file_name, deleted, source_id)
      VALUES (?, 'Bulk Tone', 'Author', 'bulk tone', 'author', 'sf', 'fb2', 'en', '', 'bulk.fb2', 0, 9922)`).run(id);
    setCoverTone(id, '#334455', 'x');
  }
  deleteCoverTones(ids);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cover_tones WHERE book_id IN (?, ?, ?)').get(...ids).n, 0);
  assert.equal(hasCoverTone(ids[0]), false);
});
