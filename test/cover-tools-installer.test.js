import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, setMeta, getMeta, deleteMeta, initDb, addSource } from '../src/db.js';
import {
  getCoverToolsStatus,
  buildCoverToolsStatus,
  installMissingCoverTools,
  startInstallMissingCoverTools,
  applyCompletedInstallIfNew,
  notifyCoverToolsInstalled
} from '../src/services/cover-tools-installer.js';
import { renderAdminSources } from '../src/templates/admin/sources.js';

initDb();

test('getCoverToolsStatus returns the expected contract synchronously', () => {
  const status = getCoverToolsStatus();
  assert.equal(typeof status.pdf?.available, 'boolean');
  assert.ok(status.pdf.tool === null || typeof status.pdf.tool === 'string');
  assert.equal(typeof status.djvu?.available, 'boolean');
  assert.ok(status.djvu.tool === null || typeof status.djvu.tool === 'string');
  assert.equal(typeof status.allAvailable, 'boolean');
  assert.equal(typeof status.canInstall, 'boolean');
  assert.equal(typeof status.installing, 'boolean');
  assert.equal(typeof status.installHint, 'string');
});

test('buildCoverToolsStatus normalizes tool names and computes allAvailable', () => {
  const partial = buildCoverToolsStatus(
    { pdftoppm: 'C:\\Program Files\\Poppler\\Library\\bin\\pdftoppm.exe', gs: null, ddjvu: null },
    { canInstall: true, installHint: 'hint' },
    false
  );
  assert.deepEqual(partial.pdf, { available: true, tool: 'pdftoppm' });
  assert.deepEqual(partial.djvu, { available: false, tool: null });
  assert.equal(partial.allAvailable, false);
  assert.equal(partial.canInstall, true);

  const full = buildCoverToolsStatus(
    { pdftoppm: null, gs: 'gswin64c', ddjvu: '/usr/bin/ddjvu' },
    { canInstall: false, installHint: 'hint' },
    false
  );
  assert.deepEqual(full.pdf, { available: true, tool: 'gswin64c' });
  assert.deepEqual(full.djvu, { available: true, tool: 'ddjvu' });
  assert.equal(full.allAvailable, true);
});

test('installMissingCoverTools installs missing tools via winget and resets cache', async () => {
  const calls = [];
  let resetCalls = 0;
  let detectCalls = 0;
  const res = await installMissingCoverTools({
    target: 'all',
    _deps: {
      detectCoverRenderTools: async () => {
        detectCalls += 1;
        return detectCalls === 1
          ? { pdftoppm: null, gs: null, ddjvu: null }
          : { pdftoppm: 'pdftoppm', gs: null, ddjvu: 'ddjvu' };
      },
      detectInstallerCapability: async () => ({
        canInstall: true,
        installer: 'winget',
        installHint: 'winget ...'
      }),
      resetCoverRenderToolsCache: () => { resetCalls += 1; },
      execFileAsync: async (cmd, args) => { calls.push([cmd, args]); }
    }
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.installed, ['pdf', 'djvu']);
  assert.equal(resetCalls, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'cmd.exe');
  assert.ok(calls[0][1].includes('winget'));
  assert.ok(calls[0][1].includes('oschwartz10612.Poppler'));
  assert.ok(calls[1][1].includes('DjVuLibre.DjView'));
  assert.equal(res.status.allAvailable, true);
});

test('installMissingCoverTools installs missing tools via apt-get on Linux root', async () => {
  const calls = [];
  let resetCalls = 0;
  let detectCalls = 0;
  const res = await installMissingCoverTools({
    target: 'pdf',
    _deps: {
      detectCoverRenderTools: async () => {
        detectCalls += 1;
        return detectCalls === 1
          ? { pdftoppm: null, gs: null, ddjvu: null }
          : { pdftoppm: 'pdftoppm', gs: null, ddjvu: null };
      },
      detectInstallerCapability: async () => ({
        canInstall: true,
        installer: 'apt-get',
        installHint: 'sudo apt-get update && sudo apt-get install -y poppler-utils djvulibre-bin'
      }),
      resetCoverRenderToolsCache: () => { resetCalls += 1; },
      execFileAsync: async (cmd, args) => { calls.push([cmd, args]); }
    }
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.installed, ['pdf']);
  assert.equal(resetCalls, 1);
  assert.deepEqual(calls, [
    ['apt-get', ['update']],
    ['apt-get', ['install', '-y', '--no-install-recommends', 'poppler-utils']]
  ]);
  assert.equal(res.status.pdf.available, true);
});

test('installMissingCoverTools returns hint when automatic install is unavailable and guards concurrency', async () => {
  const noInstall = await installMissingCoverTools({
    _deps: {
      detectCoverRenderTools: async () => ({ pdftoppm: null, gs: null, ddjvu: null }),
      detectInstallerCapability: async () => ({
        canInstall: false,
        installer: null,
        installHint: 'sudo apt-get update && sudo apt-get install -y poppler-utils djvulibre-bin'
      })
    }
  });
  assert.equal(noInstall.ok, false);
  assert.match(noInstall.message, /apt-get install/);

  let release;
  const blocker = new Promise((resolve) => { release = resolve; });
  const first = installMissingCoverTools({
    _deps: {
      detectCoverRenderTools: async () => ({ pdftoppm: null, gs: null, ddjvu: null }),
      detectInstallerCapability: async () => ({ canInstall: true, installer: 'winget', installHint: '' }),
      resetCoverRenderToolsCache: () => {},
      execFileAsync: async () => { await blocker; }
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  const concurrent = await installMissingCoverTools();
  assert.equal(concurrent.ok, false);
  assert.match(concurrent.message, /already in progress/i);

  release();
  await first;
});

test('background install publishes terminal progress and notifies completion callback', async () => {
  let detectCalls = 0;
  const completed = [];
  const started = startInstallMissingCoverTools({
    target: 'pdf',
    onInstalled: (result) => completed.push(result),
    _deps: {
      detectCoverRenderTools: async () => {
        detectCalls += 1;
        return detectCalls === 1
          ? { pdftoppm: null, gs: null, ddjvu: null }
          : { pdftoppm: 'pdftoppm', gs: null, ddjvu: 'ddjvu' };
      },
      detectInstallerCapability: async () => ({ canInstall: true, installer: 'winget', installHint: 'winget ...' }),
      resetCoverRenderToolsCache: () => {},
      execFileAsync: async () => {}
    }
  });
  assert.equal(started.started, true);
  const deadline = Date.now() + 3000;
  while (!completed.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0].installed, ['pdf']);
  const status = getCoverToolsStatus();
  assert.equal(status.installing, false);
  assert.equal(status.progress.running, false);
  assert.equal(status.progress.phase, 'done');
  assert.equal(status.progress.ok, true);
});

test('background start detects an in-progress install shared with another cluster worker', () => {
  const token = 'other-worker-test-token';
  setMeta('cover_tools_install_lock', JSON.stringify({ token, expiresAt: Date.now() + 60_000 }));
  setMeta('cover_tools_install_state', JSON.stringify({
    running: true,
    phase: 'installing',
    currentTool: 'poppler-utils',
    doneCount: 0,
    total: 1,
    message: '',
    ok: null,
    updatedAt: Date.now()
  }));
  try {
    const status = getCoverToolsStatus();
    assert.equal(status.installing, true, 'lease from another process is visible');
    assert.equal(status.progress.phase, 'installing');
    const attempt = startInstallMissingCoverTools({ target: 'all' });
    assert.equal(attempt.started, false, 'second worker cannot start a parallel install');
  } finally {
    deleteMeta('cover_tools_install_lock');
    deleteMeta('cover_tools_install_state');
    assert.equal(Boolean(db.prepare("SELECT 1 FROM meta WHERE key = 'cover_tools_install_lock'").get()), false);
  }
});

function seedCoverToolBooks() {
  const source = addSource({
    name: `Cover tools partial ${Date.now()}-${Math.random()}`,
    type: 'folder',
    path: `C:\\cover-tools-test-${process.pid}-${Date.now()}-${Math.random()}`,
    fastScan: true
  });
  const ids = {
    pdf: `ct-pdf-${source.id}`,
    djvu: `ct-djvu-${source.id}`,
    pdfCovered: `ct-pdf-covered-${source.id}`
  };
  const insertBook = db.prepare(`
    INSERT INTO books (id, source_id, title, file_name, ext, archive_name, deleted)
    VALUES (?, ?, ?, ?, ?, '', 0)
  `);
  insertBook.run(ids.pdf, source.id, 'PDF', 'pdf', 'pdf');
  insertBook.run(ids.djvu, source.id, 'DJVU', 'djvu', 'djvu');
  insertBook.run(ids.pdfCovered, source.id, 'PDF covered', 'pdf-covered', 'pdf');
  const insertCache = db.prepare(`
    INSERT INTO book_details_cache (book_id, title, annotation, annotation_is_html, annotation_resolved, cover_content_type, cover_data)
    VALUES (?, ?, '', 0, 1, ?, ?)
  `);
  insertCache.run(ids.pdf, 'PDF', null, null);
  insertCache.run(ids.djvu, 'DJVU', null, null);
  insertCache.run(ids.pdfCovered, 'PDF covered', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff]));
  return { source, ids };
}

function cleanupCoverToolBooks(seed) {
  for (const id of Object.values(seed.ids)) {
    db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(id);
    db.prepare('DELETE FROM books WHERE id = ?').run(id);
  }
  db.prepare('DELETE FROM sources WHERE id = ?').run(seed.source.id);
}

function partialInstallDeps() {
  let detectCalls = 0;
  let resetCalls = 0;
  const calls = [];
  return {
    calls,
    get resetCalls() { return resetCalls; },
    deps: {
      detectCoverRenderTools: async () => {
        detectCalls += 1;
        return detectCalls === 1
          ? { pdftoppm: null, gs: null, ddjvu: null }
          : { pdftoppm: 'pdftoppm', gs: null, ddjvu: null };
      },
      detectInstallerCapability: async () => ({ canInstall: true, installer: 'winget', installHint: 'winget ...' }),
      resetCoverRenderToolsCache: () => { resetCalls += 1; },
      execFileAsync: async (_cmd, args) => {
        calls.push(args);
        if (args.includes('DjVuLibre.DjView')) throw new Error('djvu package failed');
      }
    }
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

test('partial cover-tool install keeps ok:false but clears installed-format cache and publishes a revision', async () => {
  const seed = seedCoverToolBooks();
  const run = partialInstallDeps();
  try {
    const res = await installMissingCoverTools({ target: 'all', _deps: run.deps });
    assert.equal(res.ok, false);
    assert.deepEqual(res.installed, ['pdf']);
    assert.match(res.message, /DjVuLibre\.DjView: djvu package failed/);
    assert.equal(run.calls.length, 2, 'both winget package installs were attempted');
    assert.equal(run.resetCalls, 1);

    assert.equal(res.status.progress.running, false);
    assert.equal(res.status.progress.phase, 'error');
    assert.equal(res.status.progress.ok, false);
    assert.ok(res.status.progress.revision, 'partial install still has a generation');

    assert.equal(
      db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(seed.ids.pdf),
      undefined,
      'missing PDF cover cache row was cleared'
    );
    assert.ok(
      db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(seed.ids.djvu),
      'DJVU cache is untouched when its install failed'
    );
    assert.ok(
      db.prepare('SELECT cover_data FROM book_details_cache WHERE book_id = ?').get(seed.ids.pdfCovered)?.cover_data?.length,
      'rows that already carry a cover are not cleared'
    );

    const shared = JSON.parse(getMeta('cover_tools_install_state'));
    assert.equal(shared.running, false);
    assert.equal(shared.phase, 'error');
    assert.equal(shared.ok, false);
    assert.match(shared.message, /djvu package failed/);
    assert.equal(shared.revision, res.status.progress.revision);

    const status = getCoverToolsStatus();
    assert.equal(status.installing, false);
    assert.equal(status.progress.running, false);
    assert.equal(status.progress.phase, 'error');
    assert.equal(status.progress.ok, false);
    assert.equal(status.progress.revision, shared.revision);
  } finally {
    cleanupCoverToolBooks(seed);
  }
});

test('background partial install invokes completion callback and another worker applies its revision', async () => {
  const seed = seedCoverToolBooks();
  const run = partialInstallDeps();
  const completed = [];
  try {
    const started = startInstallMissingCoverTools({
      target: 'all',
      onInstalled: (result) => completed.push(result),
      _deps: run.deps
    });
    assert.equal(started.started, true);
    assert.ok(await waitFor(() => completed.length === 1), 'completion callback invoked');
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(completed[0].ok, false);
    assert.deepEqual(completed[0].installed, ['pdf']);
    assert.match(completed[0].message, /DjVuLibre\.DjView: djvu package failed/);
    assert.equal(run.resetCalls, 1);
    assert.equal(
      db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(seed.ids.pdf),
      undefined
    );
    assert.ok(db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(seed.ids.djvu));
    assert.ok(
      db.prepare('SELECT cover_data FROM book_details_cache WHERE book_id = ?').get(seed.ids.pdfCovered)?.cover_data?.length
    );

    const shared = JSON.parse(getMeta('cover_tools_install_state'));
    assert.equal(shared.running, false);
    assert.equal(shared.phase, 'error');
    assert.equal(shared.ok, false);
    assert.ok(shared.revision);
    assert.equal(getCoverToolsStatus().installing, false);
    assert.equal(getCoverToolsStatus().progress.revision, shared.revision);

    // A fresh module instance has the marker state of a different cluster worker.
    const otherWorker = await import(`../src/services/cover-tools-installer.js?other-worker=${Date.now()}-${Math.random()}`);
    assert.equal(otherWorker.applyCompletedInstallIfNew(shared), true, 'partial terminal revision is applied');
    assert.equal(otherWorker.applyCompletedInstallIfNew(shared), false, 'same revision is only applied once');
    const otherStatus = otherWorker.getCoverToolsStatus();
    assert.equal(otherStatus.installing, false);
    assert.equal(otherStatus.progress.running, false);
    assert.equal(otherStatus.progress.phase, 'error');
    assert.equal(otherStatus.progress.revision, shared.revision);
  } finally {
    cleanupCoverToolBooks(seed);
  }
});

test('completion notification fires for partial results even when ok is false', () => {
  const seen = [];
  assert.equal(notifyCoverToolsInstalled({ ok: false, installed: ['pdf'] }, (result) => seen.push(result)), true);
  assert.equal(seen.length, 1);
  assert.equal(notifyCoverToolsInstalled({ ok: false, installed: [] }, () => seen.push('no')), false);
  assert.equal(seen.length, 1);
  assert.doesNotThrow(() => notifyCoverToolsInstalled({ ok: false, installed: ['pdf'] }, () => {
    throw new Error('IPC failed');
  }));
  assert.equal(applyCompletedInstallIfNew({ phase: 'installing', running: true, revision: 'r1' }), false);
  assert.equal(applyCompletedInstallIfNew({ phase: 'error', ok: false, revision: 'partial-r2' }), true);
  assert.equal(applyCompletedInstallIfNew({ phase: 'error', ok: false, revision: 'partial-r2' }), false);
});

test('an expired install lease turns stale running progress into an interrupted retryable error', async () => {
  setMeta('cover_tools_install_lock', JSON.stringify({
    token: 'crashed-worker-token',
    expiresAt: Date.now() - 1000,
    ownerPid: 123456
  }));
  setMeta('cover_tools_install_state', JSON.stringify({
    running: true,
    phase: 'installing',
    currentTool: 'poppler-utils',
    doneCount: 0,
    total: 2,
    message: '',
    ok: null,
    revision: null,
    updatedAt: Date.now() - 120_000,
    owner: 'crashed-worker-token'
  }));
  const completed = [];
  let detectCalls = 0;
  try {
    const status = getCoverToolsStatus();
    assert.equal(status.installing, false);
    assert.equal(status.progress.running, false);
    assert.equal(status.progress.phase, 'error');
    assert.equal(status.progress.ok, false);
    assert.match(status.progress.message, /interrupted/i);
    assert.equal(status.progress.revision, null);

    const started = startInstallMissingCoverTools({
      target: 'pdf',
      onInstalled: (result) => completed.push(result),
      _deps: {
        detectCoverRenderTools: async () => {
          detectCalls += 1;
          return detectCalls === 1
            ? { pdftoppm: null, gs: null, ddjvu: null }
            : { pdftoppm: 'pdftoppm', gs: null, ddjvu: null };
        },
        detectInstallerCapability: async () => ({ canInstall: true, installer: 'winget', installHint: 'winget ...' }),
        resetCoverRenderToolsCache: () => {},
        execFileAsync: async () => {}
      }
    });
    assert.equal(started.started, true, 'retry is accepted after the dead lease expired');
    assert.ok(await waitFor(() => completed.length === 1), 'retry finished');
    assert.equal(completed[0].ok, true);
    assert.deepEqual(completed[0].installed, ['pdf']);
    await new Promise((resolve) => setImmediate(resolve));
    const afterRetry = getCoverToolsStatus();
    assert.equal(afterRetry.installing, false);
    assert.equal(afterRetry.progress.running, false);
    assert.equal(afterRetry.progress.phase, 'done');
    assert.equal(afterRetry.progress.ok, true);
  } finally {
    deleteMeta('cover_tools_install_lock');
    deleteMeta('cover_tools_install_state');
  }
});

test('cover-tools polling updates availability badges and hides the form when everything is installed', () => {
  const html = renderAdminSources({
    user: { username: 'admin', role: 'admin' },
    stats: {},
    indexStatus: {},
    csrfToken: 'test-csrf',
    coverToolsStatus: {
      pdf: { available: true, tool: 'pdftoppm' },
      djvu: { available: false, tool: null },
      allAvailable: false,
      canInstall: true,
      installing: false,
      installHint: ''
    }
  });
  assert.match(html, /data-cover-tools-badge="pdf"/);
  assert.match(html, /data-cover-tools-badge="djvu"/);
  assert.match(html, /function applyCoverStatus\(s\)/);
  assert.match(html, /applyCoverStatus\(data\)/);
  assert.match(html, /s\.allAvailable && form/);
  assert.match(html, /badge\.textContent = entry\.available/);
});
