import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-async-fs-stage1-'));
const libDir = path.join(tmpDir, 'library');
fs.mkdirSync(libDir, { recursive: true });
process.env.DATA_DIR = path.join(tmpDir, 'data');
process.env.LIBRARY_PATH = libDir;
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });

const { db, initDb, addSource } = await import('../src/db.js');
const {
  statCached,
  existsCached,
  invalidateFsProbe,
  clearFsProbeCache
} = await import('../src/utils/fs-probe.js');
const {
  resolveLibraryArchiveFileAsync,
  resolveLibraryArchiveRelPathAsync,
  resolveSidecarArchivePathAsync,
  invalidateArchiveBasenameIndex
} = await import('../src/flibusta-sidecar.js');
const {
  resolveBookArchivePathAsync,
  findRangeArchiveAsync,
  findNearFileCoverAsync,
  isBookFileMissingError
} = await import('../src/fb2.js');
const { cacheRegistry } = await import('../src/services/cache-registry.js');

initDb();

test.after(() => {
  clearFsProbeCache();
  invalidateArchiveBasenameIndex();
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('fs-probe statCached and existsCached deduplicate concurrent probes and honor invalidation', async () => {
  clearFsProbeCache();
  const sampleFile = path.join(tmpDir, 'probe-sample.txt');
  fs.writeFileSync(sampleFile, 'hello');

  let statCalls = 0;
  let accessCalls = 0;
  const origStat = fs.promises.stat;
  const origAccess = fs.promises.access;

  fs.promises.stat = async (...args) => {
    statCalls++;
    await new Promise((r) => setTimeout(r, 15));
    return origStat.apply(fs.promises, args);
  };
  fs.promises.access = async (...args) => {
    accessCalls++;
    await new Promise((r) => setTimeout(r, 15));
    return origAccess.apply(fs.promises, args);
  };

  try {
    const [s1, s2, s3] = await Promise.all([
      statCached(sampleFile, 10_000),
      statCached(sampleFile, 10_000),
      statCached(sampleFile, 10_000)
    ]);
    assert.equal(statCalls, 1, 'concurrent statCached calls should coalesce into one fs.promises.stat');
    assert.ok(s1?.isFile() && s2?.isFile() && s3?.isFile());

    const [e1, e2] = await Promise.all([
      existsCached(sampleFile, 10_000),
      existsCached(sampleFile, 10_000)
    ]);
    assert.equal(accessCalls, 1, 'concurrent existsCached calls should coalesce into one fs.promises.access');
    assert.equal(e1, true);
    assert.equal(e2, true);

    // Cache hit avoids extra syscalls
    assert.equal(await existsCached(sampleFile, 10_000), true);
    assert.equal(accessCalls, 1);

    // Invalidation forces re-probe
    fs.unlinkSync(sampleFile);
    invalidateFsProbe(sampleFile);
    assert.equal(await existsCached(sampleFile, 10_000), false);
    assert.equal(await statCached(sampleFile, 10_000), null);
    assert.equal(accessCalls, 2);
    assert.equal(statCalls, 2);
  } finally {
    fs.promises.stat = origStat;
    fs.promises.access = origAccess;
  }
});

test('flibusta-sidecar resolveLibraryArchiveFileAsync uses single-flight async basename walk', async () => {
  const root = path.join(tmpDir, 'sidecar-async-root');
  const subDir = path.join(root, 'nested-mirror');
  const coversDir = path.join(root, 'covers');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(coversDir, { recursive: true });

  const archiveFile = path.join(subDir, 'fb2-1000-2000.zip');
  const coverArchive = path.join(coversDir, 'fb2-1000-2000.zip');
  fs.writeFileSync(archiveFile, 'PK\x05\x06' + '\x00'.repeat(18));
  fs.writeFileSync(coverArchive, 'PK\x05\x06' + '\x00'.repeat(18));

  invalidateArchiveBasenameIndex(root);

  let readdirCalls = 0;
  const origReaddir = fs.promises.readdir;
  fs.promises.readdir = async (...args) => {
    if (String(args[0] || '').startsWith(root)) {
      readdirCalls++;
      await new Promise((r) => setTimeout(r, 15));
    }
    return origReaddir.apply(fs.promises, args);
  };

  try {
    const [r1, r2, r3] = await Promise.all([
      resolveLibraryArchiveFileAsync(root, 'fb2-1000-2000.zip'),
      resolveLibraryArchiveFileAsync(root, 'fb2-1000-2000.zip'),
      resolveLibraryArchiveFileAsync(root, 'fb2-1000-2000.zip')
    ]);
    assert.equal(r1, archiveFile);
    assert.equal(r2, archiveFile);
    assert.equal(r3, archiveFile);
    // Walk touches root + nested-mirror once (single-flight shared by all 3 concurrent callers)
    assert.equal(readdirCalls, 2, `expected single-flight walk (2 dirs), got ${readdirCalls} readdir calls`);

    const rel = await resolveLibraryArchiveRelPathAsync(root, 'fb2-1000-2000.zip');
    assert.equal(rel, 'nested-mirror/fb2-1000-2000.zip');

    const resolvedCover = await resolveSidecarArchivePathAsync(root, 'covers', rel);
    assert.equal(resolvedCover, coverArchive);
  } finally {
    fs.promises.readdir = origReaddir;
  }
});

test('flibustaAuthorExtras and flibustaSidecarCover expose hits/misses stats in cacheRegistry', () => {
  const stats = cacheRegistry.getStats();
  assert.ok(stats.caches.flibustaAuthorExtras, 'flibustaAuthorExtras must be registered');
  assert.equal(typeof stats.caches.flibustaAuthorExtras.hits, 'number');
  assert.equal(typeof stats.caches.flibustaAuthorExtras.misses, 'number');

  assert.ok(stats.caches.flibustaSidecarCover, 'flibustaSidecarCover must be registered');
  assert.equal(typeof stats.caches.flibustaSidecarCover.hits, 'number');
  assert.equal(typeof stats.caches.flibustaSidecarCover.misses, 'number');
});

test('fb2 async resolvers: resolveBookArchivePathAsync, findRangeArchiveAsync, and findNearFileCoverAsync', async () => {
  const rangeRoot = path.join(tmpDir, 'range-root');
  const rangeSub = path.join(rangeRoot, 'books');
  fs.mkdirSync(rangeSub, { recursive: true });
  const rangeZip = path.join(rangeSub, 'f.fb2-500-600.zip');
  fs.writeFileSync(rangeZip, 'PK\x05\x06' + '\x00'.repeat(18));

  const inpxFile = path.join(rangeRoot, 'test.inpx');
  fs.writeFileSync(inpxFile, '');
  const inpxSource = addSource({ name: 'Range Test', type: 'inpx', path: inpxFile });
  const book = {
    id: `${inpxSource.id}:555`,
    sourceId: inpxSource.id,
    archiveName: 'missing-declared.zip',
    fileName: '555',
    libId: '555',
    ext: 'fb2'
  };

  const foundRange = await findRangeArchiveAsync(rangeRoot, book);
  assert.equal(foundRange, rangeZip);

  const resolvedArchive = await resolveBookArchivePathAsync(book);
  assert.equal(resolvedArchive, rangeZip);

  // Missing archive throws BOOK_FILE_MISSING
  await assert.rejects(
    resolveBookArchivePathAsync({ ...book, fileName: '99999', libId: '99999' }),
    (err) => isBookFileMissingError(err)
  );

  // Path traversal throws Invalid archive path
  await assert.rejects(
    resolveBookArchivePathAsync({ ...book, archiveName: '../../outside.zip', libId: '99999' }),
    /Invalid archive path/
  );

  // Loose book near-file cover discovery
  const folderRoot = path.join(tmpDir, 'folder-books');
  fs.mkdirSync(folderRoot, { recursive: true });
  const bookFile = path.join(folderRoot, 'novel.fb2');
  const coverFile = path.join(folderRoot, 'novel.jpg');
  fs.writeFileSync(bookFile, '<FictionBook/>');
  // Minimal JPEG magic bytes
  fs.writeFileSync(coverFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]));

  const folderSource = addSource({ name: 'Folder Test', type: 'folder', path: folderRoot });
  const looseBook = {
    id: `${folderSource.id}:novel`,
    sourceId: folderSource.id,
    archiveName: '',
    fileName: 'novel',
    ext: 'fb2'
  };
  const nearCover = await findNearFileCoverAsync(looseBook);
  assert.ok(nearCover, 'should find adjacent JPEG cover asynchronously');
  assert.equal(nearCover.contentType, 'image/jpeg');
  assert.ok(nearCover.data.length > 0);
});

test('HTTP write routes use runWriteWithRetry and admin sources edit uses async fs.promises.access', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const writeRoutes = [
    'src/routes/kosync.js',
    'src/routes/profile-api.js',
    'src/routes/auth-routes.js',
    'src/routes/collections.js',
    'src/routes/lite.js'
  ];
  for (const rel of writeRoutes) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.match(src, /runWriteWithRetry/, `${rel} must use runWriteWithRetry for DB writes`);
  }

  const sourcesSrc = fs.readFileSync(path.join(repoRoot, 'src/routes/admin/sources.js'), 'utf8');
  const editBlock = sourcesSrc.slice(
    sourcesSrc.indexOf("'/api/admin/sources/:id/edit'"),
    sourcesSrc.indexOf("'/api/admin/sources/:id/check-path'")
  );
  assert.doesNotMatch(editBlock, /fs\.existsSync/, 'sources edit route must not call fs.existsSync');
  assert.match(editBlock, /fs\.promises\.access/, 'sources edit route must use fs.promises.access');
});
