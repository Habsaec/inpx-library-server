/**
 * book_details_cache and late-arriving book files.
 *
 * A book card can be opened BEFORE its file exists on disk (the gate prefetches files in the
 * background, one worker at a time). The details read then fails, and the old code wrote the empty
 * annotation into `book_details_cache` with `meta_version = 0`. From that moment on every read
 * answered from that row — the file was never looked at again, so the annotation stayed empty
 * forever (real cases: 3:302483, 3:240182, 3:505179, 3:385251).
 *
 * Requirement: an unfinished read must not create a cache row, and a legacy row that holds an
 * empty annotation without a «settled» marker must be re-read once the file is available.
 * A book whose file really has no <annotation> is settled by the successful read and cached, so
 * nothing is re-read on every page view.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { spawnSync } from 'node:child_process';
import { initDb, db, addSource, updateSourceFlibustaSidecar } from '../src/db.js';
import { getOrExtractBookDetails } from '../src/fb2.js';
import { getBookById } from '../src/inpx.js';
import { getSevenZipBinary } from '../src/seven-zip.js';

initDb();

function fb2Xml(title, annotation = '') {
  return `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <book-title>${title}</book-title>
    ${annotation ? `<annotation><p>${annotation}</p></annotation>` : ''}
  </title-info></description>
  <body><section><p>Текст книги.</p></section></body>
</FictionBook>`;
}

function makeSource(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const source = addSource({ name: prefix, type: 'folder', path: dir });
  return { dir, source };
}

function insertBook(id, source, { fileName, ext = 'fb2', archiveName = '' }) {
  db.prepare(`INSERT INTO books (id, title, authors, file_name, archive_name, ext, source_id, deleted)
              VALUES (?, ?, ?, ?, ?, ?, ?, 0)`)
    .run(id, 'Тестовая книга', 'a,b', fileName, archiveName, ext, source.id);
}

/** A row as written by an older version: empty annotation, `meta_version = 0`, no settled marker. */
function insertLegacyEmptyRow(id, { title = 'Тестовая книга', annotation = '', isHtml = 0, metaVersion = 0 } = {}) {
  db.prepare(`INSERT INTO book_details_cache (book_id, title, annotation, annotation_is_html, meta_version)
              VALUES (?, ?, ?, ?, ?)`)
    .run(id, title, annotation, isHtml, metaVersion);
}

function cacheRow(id) {
  /* The settled marker is new: read it only when the column exists, so on an older schema the row
     is simply «unsettled» — which is exactly what such a row means. */
  const hasResolvedColumn = db.prepare(`PRAGMA table_info(book_details_cache)`).all()
    .some((c) => c.name === 'annotation_resolved');
  const resolvedExpr = hasResolvedColumn ? 'annotation_resolved AS resolved' : '0 AS resolved';
  return db.prepare(`
    SELECT annotation, annotation_is_html AS isHtml, meta_version AS metaVersion,
           ${resolvedExpr}, cover_data IS NOT NULL AS hasCover
    FROM book_details_cache WHERE book_id = ?
  `).get(id);
}

function cleanup({ dir, source }, ids) {
  for (const id of ids) db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(id);
  db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
  db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeZip(file, entries) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    const zip = new ZipArchive();
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    for (const [name, body] of Object.entries(entries)) zip.append(body, { name });
    zip.finalize();
  });
}

test('a legacy row with an empty annotation is re-read once the fb2 file is on disk', async () => {
  const fixture = makeSource('bd-annotation-1-');
  const id = 'bd1:1';
  try {
    insertBook(id, fixture.source, { fileName: 'late' });
    insertLegacyEmptyRow(id);
    fs.writeFileSync(path.join(fixture.dir, 'late.fb2'), fb2Xml('Поздняя', 'Король горной долины жил у реки.'));

    const details = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });

    assert.match(details.annotation, /Король горной долины/, 'the file was read instead of trusting the empty row');
    assert.equal(details.annotationResolved, true, 'a successful read settles the annotation');
    const row = cacheRow(id);
    assert.match(row.annotation, /Король горной долины/, 'the cache row is replaced by the real annotation');
    assert.equal(row.resolved, 1, 'the row is marked as settled');
    assert.equal(row.metaVersion, 1, 'publish info of the parsed file is stored as before');
  } finally {
    cleanup(fixture, [id]);
  }
});

test('FB2 text decodes numeric entities once', async () => {
  const fixture = makeSource('bd-annotation-entities-');
  const id = 'bd1:entities';
  try {
    insertBook(id, fixture.source, { fileName: 'entities' });
    fs.writeFileSync(
      path.join(fixture.dir, 'entities.fb2'),
      fb2Xml('A &amp;lt; B &#8212; C', '&#171;привет&#187;')
    );
    const details = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(details.title, 'A &lt; B — C');
    assert.equal(details.annotation, '«привет»');
  } finally {
    cleanup(fixture, [id]);
  }
});

test('a folder EPUB is not decoded as FB2 and does not poison the details cache', async () => {
  const fixture = makeSource('bd-epub-no-fb2-');
  const id = 'bd1:epub';
  try {
    insertBook(id, fixture.source, { fileName: 'not-fb2', ext: 'epub' });
    fs.writeFileSync(path.join(fixture.dir, 'not-fb2.epub'), 'PK not really an EPUB');
    const details = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(details.annotation, '');
    assert.equal(cacheRow(id), undefined, 'non-FB2 bytes must not be cached as a settled annotation');
  } finally {
    cleanup(fixture, [id]);
  }
});

test('a read that could not open the file writes no cache row (even when a cover is found)', async () => {
  const fixture = makeSource('bd-annotation-2-');
  const id = 'bd2:1';
  try {
    insertBook(id, fixture.source, { fileName: 'not-yet' });
    // A cover next to the book exists, so the old code did reach saveCachedBookDetails().
    fs.writeFileSync(path.join(fixture.dir, 'cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

    const details = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });

    assert.equal(details.annotation, '');
    assert.equal(details.annotationResolved, false, 'nothing was read, so nothing is settled');
    assert.ok(details.cover, 'a cover next to the book is still served');
    assert.equal(cacheRow(id), undefined, 'no row: an empty annotation must not poison the cache');

    fs.unlinkSync(path.join(fixture.dir, 'cover.jpg'));
    const retry = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(retry.cover, null, 'a failed book read does not retain the removed cover');
  } finally {
    cleanup(fixture, [id]);
  }
});

test('a card opened before the file lands shows the annotation on the next request', async () => {
  const fixture = makeSource('bd-annotation-3-');
  const id = 'bd3:1';
  try {
    insertBook(id, fixture.source, { fileName: 'downloading' });
    fs.writeFileSync(path.join(fixture.dir, 'cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

    const before = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(before.annotation, '');
    assert.equal(cacheRow(id), undefined);

    fs.writeFileSync(path.join(fixture.dir, 'downloading.fb2'), fb2Xml('Докачалась', 'Толстяк Чарли Нанси молчал.'));
    const after = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });

    assert.match(after.annotation, /Чарли Нанси/, 'the retry reads the file that has just appeared');
    const row = cacheRow(id);
    assert.match(row.annotation, /Чарли Нанси/);
    assert.equal(row.resolved, 1);
    assert.equal(row.hasCover, 1, 'the cover found earlier is kept');
  } finally {
    cleanup(fixture, [id]);
  }
});

test('a book without <annotation> is settled by the read and is not re-read on every request', async () => {
  const fixture = makeSource('bd-annotation-4-');
  const id = 'bd4:1';
  try {
    insertBook(id, fixture.source, { fileName: 'plain' });
    fs.writeFileSync(path.join(fixture.dir, 'plain.fb2'), fb2Xml('Без аннотации'));

    const first = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(first.annotation, '');
    assert.equal(first.annotationResolved, true, 'the file was read and holds no annotation');
    const row = cacheRow(id);
    assert.equal(row.annotation, '');
    assert.equal(row.resolved, 1, 'an empty annotation from a successful read is a settled answer');

    // The file changes, but a settled row is a cache hit: no re-read, no churn (this is the guard
    // against «just re-read anything with an empty annotation» turning every page view into disk I/O).
    fs.writeFileSync(path.join(fixture.dir, 'plain.fb2'), fb2Xml('Без аннотации', 'Появилась позже.'));
    const second = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(second.annotation, '');
    assert.equal(cacheRow(id).resolved, 1);
  } finally {
    cleanup(fixture, [id]);
  }
});

test('a cached annotation is served without opening the file', async () => {
  const fixture = makeSource('bd-annotation-5-');
  const id = 'bd5:1';
  try {
    insertBook(id, fixture.source, { fileName: 'gone' });
    fs.writeFileSync(path.join(fixture.dir, 'gone.fb2'), fb2Xml('Уже в кэше', 'Аннотация из файла.'));

    const first = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.match(first.annotation, /Аннотация из файла/);

    fs.rmSync(path.join(fixture.dir, 'gone.fb2'));
    const second = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.match(second.annotation, /Аннотация из файла/, 'a complete row answers without the file');
    assert.equal(cacheRow(id).annotation.match(/Аннотация из файла/) !== null, true);
  } finally {
    cleanup(fixture, [id]);
  }
});

test('a legacy HTML annotation row is a cache hit and is not overwritten', async () => {
  const fixture = makeSource('bd-annotation-6-');
  const id = 'bd6:1';
  try {
    insertBook(id, fixture.source, { fileName: 'html' });
    insertLegacyEmptyRow(id, { annotation: '<p>Готовая аннотация</p>', isHtml: 1, metaVersion: 1 });

    const details = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });

    assert.equal(details.annotation, '<p>Готовая аннотация</p>');
    assert.equal(details.annotationIsHtml, true);
    assert.equal(details.annotationResolved, true, 'a non-empty annotation is a settled answer');
    const row = cacheRow(id);
    assert.equal(row.annotation, '<p>Готовая аннотация</p>', 'the row is left as it was');
    assert.equal(row.isHtml, 1);
  } finally {
    cleanup(fixture, [id]);
  }
});

test('archive books: a missing archive writes no row, a legacy empty row is re-read when it appears', async () => {
  const fixture = makeSource('bd-annotation-7-');
  const id = 'bd7:1';
  try {
    insertBook(id, fixture.source, { fileName: '42', archiveName: 'pack.zip' });

    const missing = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(missing.annotation, '');
    assert.equal(missing.annotationResolved, false);
    assert.equal(cacheRow(id), undefined, 'a missing archive must not create a cache row');

    await writeZip(path.join(fixture.dir, 'pack.zip'), { '42.fb2': fb2Xml('В архиве', 'Аннотация из архива.') });
    insertLegacyEmptyRow(id);
    const details = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });

    assert.match(details.annotation, /Аннотация из архива/);
    assert.equal(cacheRow(id).resolved, 1);
    assert.match(cacheRow(id).annotation, /Аннотация из архива/);
  } finally {
    cleanup(fixture, [id]);
  }
});

test('document formats: a loose PDF that is not on disk yet is not cached as «no annotation»', async () => {
  const fixture = makeSource('bd-annotation-8-');
  const id = 'bd8:1';
  try {
    insertBook(id, fixture.source, { fileName: 'Manual', ext: 'pdf' });

    const missing = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(missing.annotation, '');
    assert.equal(missing.annotationResolved, false, 'the OPF / PDF itself may still arrive');
    assert.equal(cacheRow(id), undefined);
  } finally {
    cleanup(fixture, [id]);
  }
});

test('a corrupt file that is already on disk is not re-read on every request', async () => {
  const fixture = makeSource('bd-annotation-9-');
  const id = 'bd9:1';
  try {
    insertBook(id, fixture.source, { fileName: '42', archiveName: 'broken.zip' });
    // The archive exists but is not a zip — reading it throws although the file is there.
    fs.writeFileSync(path.join(fixture.dir, 'broken.zip'), 'not a zip at all');

    const first = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(first.annotationResolved, false);
    assert.equal(cacheRow(id), undefined, 'still no row: the answer is not settled');

    /*
     * The read path is unzipper.Open.file → graceful-fs.createReadStream, NOT fs.promises.readFile
     * (that is only used for loose files). Hooking fs.promises.readFile here used to pass while the
     * archive was opened on every single request — a blind test. Count the real open.
     */
    const gf = await import('graceful-fs');
    let opens = 0;
    const original = gf.default.createReadStream;
    gf.default.createReadStream = function (...args) {
      opens += 1;
      return original.apply(this, args);
    };
    try {
      const second = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
      assert.equal(second.annotation, '');
      assert.equal(cacheRow(id), undefined);
    } finally {
      gf.default.createReadStream = original;
    }
    assert.equal(opens, 0, 'the in-memory failure is served: a broken archive is not re-opened every time');
  } finally {
    cleanup(fixture, [id]);
  }
});

/** etc/annotations.7z with one shard whose internal name is the book archive («fb2-1.zip»). */
function writeAnnotationsShard(dir, { internalName, xml }) {
  const bin = getSevenZipBinary();
  const etcDir = path.join(dir, 'etc');
  const staging = path.join(dir, '__ann_staging');
  fs.mkdirSync(etcDir, { recursive: true });
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, internalName), xml, 'utf8');
  const annPath = path.join(etcDir, 'annotations.7z');
  const res = spawnSync(bin, ['a', '-t7z', annPath, internalName], { cwd: staging, windowsHide: true });
  assert.equal(res.status, 0, String(res.stderr || res.stdout));
  return annPath;
}

const annotationShardXml = (archiveName, fileBase, html) =>
  `<annotations><folder name="${archiveName}"><file name="${fileBase}.fb2">${html}</file></folder></annotations>`;

test('Flibusta SSR: a mirror with covers/ but no etc/annotations.7z does not poison the row', async () => {
  const fixture = makeSource('bd-annotation-flib-1-');
  const id = 'bdflib1:1';
  try {
    updateSourceFlibustaSidecar(fixture.source.id, 1);
    fs.mkdirSync(path.join(fixture.dir, 'covers'), { recursive: true });
    fs.writeFileSync(path.join(fixture.dir, 'covers', 'fb2-1.zip'), 'placeholder');
    insertBook(id, fixture.source, { fileName: '7', archiveName: 'fb2-1.zip' });

    // SSR path: skipCoverAugment → the book archive is never opened, the annotation only comes from
    // etc/annotations.7z. There is no such archive here, so nothing was read: the answer is unsettled.
    const first = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(first.annotation, '');
    assert.equal(first.annotationResolved, false, 'no etc/annotations.7z → the annotation was never read');
    assert.equal(cacheRow(id), undefined, 'an unproven «no annotation» must not create a row');

    // The mirror finishes syncing etc/annotations.7z: the next request reads it.
    writeAnnotationsShard(fixture.dir, {
      internalName: 'fb2-1.zip',
      xml: annotationShardXml('fb2-1.zip', '7', '&lt;p&gt;Аннотация из шарда&lt;/p&gt;')
    });
    const second = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.match(second.annotation, /Аннотация из шарда/);
    assert.equal(second.annotationResolved, true);
    const row = cacheRow(id);
    assert.match(row.annotation, /Аннотация из шарда/);
    assert.equal(row.resolved, 1, 'now the row may be settled: the shard was actually read');
  } finally {
    cleanup(fixture, [id]);
  }
});

test('Flibusta SSR: a read shard without this book settles the annotation, a missing shard does not', async () => {
  const fixture = makeSource('bd-annotation-flib-2-');
  const withShard = 'bdflib2:1';
  const missingShard = 'bdflib2:2';
  try {
    updateSourceFlibustaSidecar(fixture.source.id, 1);
    insertBook(withShard, fixture.source, { fileName: '9', archiveName: 'fb2-2.zip' });
    insertBook(missingShard, fixture.source, { fileName: '9', archiveName: 'fb2-9.zip' });
    // Only one shard is present: fb2-2.zip. fb2-9.zip has no shard at all.
    writeAnnotationsShard(fixture.dir, {
      internalName: 'fb2-2.zip',
      xml: annotationShardXml('fb2-2.zip', '9', '')
    });

    const read = await getOrExtractBookDetails(getBookById(withShard), { skipCoverAugment: true });
    assert.equal(read.annotation, '', 'the shard has no text for this book');
    assert.equal(read.annotationResolved, true, 'the shard was read: «no annotation» is a real answer');
    assert.equal(cacheRow(withShard)?.resolved, 1);

    const absent = await getOrExtractBookDetails(getBookById(missingShard), { skipCoverAugment: true });
    assert.equal(absent.annotation, '');
    assert.equal(absent.annotationResolved, false, 'no shard for this archive → nothing was read');
    assert.equal(cacheRow(missingShard), undefined);
  } finally {
    cleanup(fixture, [withShard, missingShard]);
  }
});

test('document formats: a PDF that is on disk is settled («no annotation» is final) and cached', async () => {
  const fixture = makeSource('bd-annotation-10-');
  const id = 'bd10:1';
  try {
    insertBook(id, fixture.source, { fileName: 'Manual', ext: 'pdf' });
    fs.writeFileSync(path.join(fixture.dir, 'Manual.pdf'), '%PDF-1.4\n%fake pdf without Info or OPF\n%%EOF\n');

    const details = await getOrExtractBookDetails(getBookById(id), { skipCoverAugment: true });
    assert.equal(details.annotation, '', 'no OPF / ComicInfo / Info dict next to it');
    assert.equal(details.annotationResolved, true, 'the file is on disk, so the answer is final');
    const row = cacheRow(id);
    assert.equal(row.annotation, '');
    assert.equal(row.resolved, 1, 'a settled document row is cached — no re-read on every request');
  } finally {
    cleanup(fixture, [id]);
  }
});
