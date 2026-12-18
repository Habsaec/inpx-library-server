import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  initDb, db, setSetting, getSetting, invalidateSettingsCache, rebuildActiveBooksView
} from '../src/db.js';
import { writePortableBackupFile } from '../src/services/portable-backup.js';
import { registerAdminOperationsRoutes } from '../src/routes/admin/operations.js';
import { isDownloadFormatEnabled } from '../src/download-formats.js';
import { reloadRuntimeSettingsFromDb } from '../src/services/runtime-settings.js';
import { getDefaultLocale } from '../src/i18n.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

test('portable restore rebuilds filtered active_books and refreshes runtime/cluster settings', async (t) => {
  initDb();
  db.prepare("INSERT OR REPLACE INTO sources(id, name, type, path, enabled) VALUES(1, 'restore-settings-src', 'folder', '/restore-settings-src', 1)").run();
  const insert = db.prepare(`INSERT OR REPLACE INTO books(id, title, authors, lib_id, archive_name, file_name, ext, deleted, source_id, lang, title_sort)
    VALUES(?, ?, 'Author', ?, 'a.zip', ?, 'fb2', 0, 1, ?, ?)`);
  insert.run('restore-ru', 'Restore RU', 'restore-ru', 'restore-ru.fb2', 'ru', 'restore ru');
  insert.run('restore-en', 'Restore EN', 'restore-en', 'restore-en.fb2', 'en', 'restore en');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-settings-'));
  const fileAll = path.join(dir, 'all.jsonl.gz');
  const fileFiltered = path.join(dir, 'filtered.jsonl.gz');
  let server = null;
  try {
    for (const [key, value] of [['excluded_languages', ''], ['disabled_download_formats', ''], ['site_name', ''], ['allow_anonymous_download', '0'], ['default_locale', 'en']]) setSetting(key, value);
    await rebuildActiveBooksView();
    await writePortableBackupFile(fileAll, { appVersion: 'test' });
    setSetting('excluded_languages', 'en');
    setSetting('disabled_download_formats', 'epub2');
    setSetting('site_name', 'Restored Site');
    setSetting('allow_anonymous_download', '1');
    setSetting('default_locale', 'ru');
    await rebuildActiveBooksView();
    await writePortableBackupFile(fileFiltered, { appVersion: 'test' });

    // Simulate the running target with no filters/delivery restrictions.
    for (const [key, value] of [['excluded_languages', ''], ['disabled_download_formats', ''], ['site_name', ''], ['allow_anonymous_download', '0'], ['default_locale', 'en']]) setSetting(key, value);
    invalidateSettingsCache();
    reloadRuntimeSettingsFromDb();
    await rebuildActiveBooksView();
    assert.equal(isDownloadFormatEnabled('epub2'), true);
    assert.deepEqual(db.prepare('SELECT id FROM active_books ORDER BY id').pluck().all(), ['restore-en', 'restore-ru']);

    let broadcasts = 0;
    let siteNameSeen = null;
    let anonymousSeen = null;
    const app = express();
    app.use((req, _res, next) => { req.user = { username: 'admin', role: 'admin' }; req.csrfToken = 'tok'; next(); });
    registerAdminOperationsRoutes(app, {
      operationsState: {}, getOperationsSnapshot: () => ({}), clearBookDetailsCache: () => 0,
      buildPublicSettingsExport: () => ({}), runRepairMetadata: () => false, gracefulExit: () => {},
      setSiteName: (name) => { siteNameSeen = name; },
      setAllowAnonymousDownload: (enabled) => { anonymousSeen = enabled; },
      broadcastPortableRestore: () => { broadcasts += 1; }
    });
    server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    const url = `http://127.0.0.1:${server.address().port}/api/operations/portable-restore`;
    const restore = async (file) => {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: fs.readFileSync(file) });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
    };

    await restore(fileFiltered);
    assert.equal(getSetting('excluded_languages'), 'en');
    assert.deepEqual(db.prepare('SELECT id FROM active_books ORDER BY id').pluck().all(), ['restore-ru'],
      'the restored language filter must rebuild active_books, not reuse the old view');
    assert.equal(isDownloadFormatEnabled('epub2'), false, 'restored disabled download formats must reach runtime globals');
    assert.equal(siteNameSeen, 'Restored Site');
    assert.equal(anonymousSeen, true);
    assert.equal(getDefaultLocale(), 'ru', 'restored default_locale must be applied in this worker');
    assert.ok(broadcasts >= 1, 'cluster peers must be notified about restored settings');

    await restore(fileAll);
    assert.equal(getSetting('excluded_languages'), '');
    assert.deepEqual(db.prepare('SELECT id FROM active_books ORDER BY id').pluck().all(), ['restore-en', 'restore-ru'],
      'restoring an unfiltered backup must remove old excluded_filters and rebuild the view');
    assert.equal(isDownloadFormatEnabled('epub2'), true);
    assert.equal(getDefaultLocale(), 'en');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    stopQueryWorker();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
