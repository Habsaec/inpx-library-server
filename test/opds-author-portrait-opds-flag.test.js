import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { opdsAuthorPortrait } from '../src/opds-feeds.js';

test('OPDS author portrait URLs carry opds=1 for anonymous-OPDS-only installations', () => {
  initDb();
  db.prepare(`INSERT OR REPLACE INTO sources (id, name, type, path, enabled, flibusta_sidecar)
    VALUES (9901, 'portrait-opds-src', 'folder', '/portrait-opds-src', 1, 1)`).run();
  const url = opdsAuthorPortrait('Some Author');
  assert.match(url, /^\/api\/authors\/portrait\?name=Some%20Author&opds=1$/);
});
