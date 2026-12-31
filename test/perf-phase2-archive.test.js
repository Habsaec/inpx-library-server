import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import iconv from 'iconv-lite';
import unzipper from 'unzipper';
import { initDb, db, addSource } from '../src/db.js';
import {
  ARCHIVE_ENTRY_NOT_FOUND,
  trimIdleArchiveListings,
  clearArchiveReadCaches,
  readArchiveEntryBuffer,
  readFirstMatchingZipEntry
} from '../src/archives.js';
import {
  clearFlibustaLayoutCache,
  invalidateArchiveBasenameIndex,
  readFlibustaCover,
  readFlibustaIllustration,
  resolveLibraryArchiveFile,
  resolveSidecarArchivePath
} from '../src/flibusta-sidecar.js';
import {
  decodeFb2DescriptionPrefix,
  extractCover,
  extractPublishInfo,
  getBookPublishInfo,
  getOrExtractBookDetails,
  sliceFb2Description
} from '../src/fb2.js';
import { clearFsProbeCache } from '../src/utils/fs-probe.js';
import { cacheRegistry } from '../src/services/cache-registry.js';
import { TINY_JPEG } from './calibre-fixture.js';

initDb();

function writeZip(filePath, entries, level = 0) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const out = fs.createWriteStream(filePath);
    const zip = new ZipArchive({ zlib: { level } });
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      zip.append(content, { name });
    }
    zip.finalize();
  });
}

test('idle trim retains the recently touched ZIP and reloads an evicted listing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-zip-'));
  clearArchiveReadCaches();
  t.after(() => {
    clearArchiveReadCaches();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const stats = () => cacheRegistry.getStats().caches.archiveListings;
  const read = name => readArchiveEntryBuffer(path.join(dir, name), 'book.fb2');
  for (const name of ['a.zip', 'b.zip']) {
    await writeZip(path.join(dir, name), { 'book.fb2': name });
    await read(name);
  }
  await read('a.zip');
  assert.equal(stats().entries, 2);
  trimIdleArchiveListings();
  assert.equal(stats().entries, 1);
  const hits = stats().hits;
  assert.equal(String(await read('a.zip')), 'a.zip');
  assert.equal(stats().hits, hits + 1);
  assert.equal(String(await read('b.zip')), 'b.zip');
  assert.equal(stats().entries, 2);
});

test('readArchiveEntryBuffer skips linear scan on bare filenames while matching multi-segment paths', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-p2-zip-lookup-'));
  const zipPath = path.join(dir, 'books.zip');
  t.after(() => {
    clearArchiveReadCaches();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const entries = { 'a/b/book.fb2': 'NESTED-BOOK-PAYLOAD' };
  for (let i = 0; i < 64; i += 1) {
    entries[`f${i}.fb2`] = `filler-${i}`;
  }
  await writeZip(zipPath, entries);
  clearArchiveReadCaches();

  // Warm the directory cache once.
  const hitByBare = await readArchiveEntryBuffer(zipPath, 'book.fb2');
  assert.equal(hitByBare.toString('utf8'), 'NESTED-BOOK-PAYLOAD');

  // Spy on Array.prototype.find: bare-filename misses MUST NOT fall back to linear scan.
  let findCalls = 0;
  const origFind = Array.prototype.find;
  Array.prototype.find = function patchedFind(...args) {
    findCalls += 1;
    return origFind.apply(this, args);
  };
  t.after(() => {
    Array.prototype.find = origFind;
  });

  await assert.rejects(
    readArchiveEntryBuffer(zipPath, 'nonexistent.fb2'),
    (err) => err?.code === ARCHIVE_ENTRY_NOT_FOUND
  );
  assert.equal(findCalls, 0, 'bare filename miss must not linearly scan directory.files');

  // Multi-segment suffix path still falls back and matches `a/b/book.fb2`.
  const hitBySuffix = await readArchiveEntryBuffer(zipPath, 'b/book.fb2');
  assert.equal(hitBySuffix.toString('utf8'), 'NESTED-BOOK-PAYLOAD');
  assert.ok(findCalls > 0, 'multi-segment suffix path uses suffix fallback when not an exact key');

  // Multi-segment miss still rejects with ARCHIVE_ENTRY_NOT_FOUND.
  await assert.rejects(
    readArchiveEntryBuffer(zipPath, 'other/book.fb2'),
    (err) => err?.code === ARCHIVE_ENTRY_NOT_FOUND
  );
});

test('readFirstMatchingZipEntry performs O(1) multi-candidate lookup with single directory open and cached stat', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-p2-multi-zip-'));
  const zipPath = path.join(dir, 'covers.zip');
  t.after(() => {
    clearArchiveReadCaches();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await writeZip(zipPath, {
    '100.jpg': TINY_JPEG,
    'sub/200.PNG': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    '300.jpg': Buffer.from('second-choice'),
    '300.png': Buffer.from('first-choice')
  });
  clearArchiveReadCaches();

  const openSpy = t.mock.method(unzipper.Open, 'file');
  const statSpy = t.mock.method(fs, 'statSync');

  // First match in candidate order wins.
  const first = await readFirstMatchingZipEntry(zipPath, ['100', '100.jpg', '100.png']);
  assert.equal(first?.entryName, '100.jpg');
  assert.deepEqual(first?.buffer, TINY_JPEG);

  // Order matters: 300.png is listed before 300.jpg.
  const ordered = await readFirstMatchingZipEntry(zipPath, ['300', '300.png', '300.jpg']);
  assert.equal(ordered?.entryName, '300.png');
  assert.equal(ordered?.buffer.toString('utf8'), 'first-choice');

  // Case-insensitive nested basename hit.
  const nested = await readFirstMatchingZipEntry(zipPath, ['200', '200.jpg', '200.png']);
  assert.equal(nested?.entryName, 'sub/200.PNG');
  assert.equal(nested?.buffer.length, 8);

  // Full miss returns null cleanly.
  const miss = await readFirstMatchingZipEntry(zipPath, ['999', '999.jpg', '999.jpeg', '999.png', '999.webp']);
  assert.equal(miss, null);

  assert.equal(openSpy.mock.callCount(), 1, 'ZIP central directory opened only once across all multi-candidate calls');
  assert.equal(statSpy.mock.callCount(), 1, 'archiveFileFingerprint reuses statSyncCached within short TTL');
});

test('readFlibustaCover & readFlibustaIllustration use O(1) ZIP lookup, statSyncCached, and single path resolution', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-p2-sidecar-'));
  t.after(() => {
    clearArchiveReadCaches();
    clearFlibustaLayoutCache();
    invalidateArchiveBasenameIndex();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const bookArchive = path.join(dir, 'fb2-001-010.zip');
  const coversArchive = path.join(dir, 'covers', 'fb2-001-010.zip');
  const imagesArchive = path.join(dir, 'images', 'fb2-001-010.zip');
  await writeZip(bookArchive, { '1.fb2': '<FictionBook/>' });
  await writeZip(coversArchive, {
    '1.jpg': TINY_JPEG,
    '2': Buffer.from('not-an-image'),
    '2.jpg': TINY_JPEG
  });
  await writeZip(imagesArchive, {
    '1/0.jpg': TINY_JPEG
  });
  clearArchiveReadCaches();
  clearFsProbeCache();

  // Resolver caches statSync results across repeat calls.
  const statSpy = t.mock.method(fs, 'statSync');
  const firstResolved = resolveLibraryArchiveFile(dir, 'fb2-001-010.zip');
  const firstSidecar = resolveSidecarArchivePath(dir, 'covers', 'fb2-001-010.zip');
  assert.equal(firstResolved, bookArchive);
  assert.equal(firstSidecar, coversArchive);
  const statsAfterWarm = statSpy.mock.callCount();
  assert.equal(resolveLibraryArchiveFile(dir, 'fb2-001-010.zip'), bookArchive);
  assert.equal(resolveSidecarArchivePath(dir, 'covers', 'fb2-001-010.zip'), coversArchive);
  assert.equal(statSpy.mock.callCount(), statsAfterWarm, 'repeat resolver calls must hit statSyncCached');

  // Cover found via multi-candidate ZIP lookup.
  const cover1 = await readFlibustaCover(dir, 'fb2-001-010.zip', '1');
  assert.equal(cover1?.contentType, 'image/jpeg');
  assert.deepEqual(cover1?.data, TINY_JPEG);

  // Invalid first candidate (`2`) falls through to valid `2.jpg`.
  const cover2 = await readFlibustaCover(dir, 'fb2-001-010.zip', '2');
  assert.equal(cover2?.contentType, 'image/jpeg');
  assert.deepEqual(cover2?.data, TINY_JPEG);

  // Coverless book misses cleanly.
  const coverMiss = await readFlibustaCover(dir, 'fb2-001-010.zip', '9999');
  assert.equal(coverMiss, null);

  // Illustration read succeeds with single archive path resolution.
  const ill = await readFlibustaIllustration(dir, 'fb2-001-010.zip', '1', 0);
  assert.equal(ill?.contentType, 'image/jpeg');
  assert.deepEqual(ill?.data, TINY_JPEG);
});

test('extractCover handles large base64 payloads, uppercase </BINARY>, mixed-case, and self-closing tags', () => {

  for (const tag of ['Binary', 'BINARY', 'binary']) {
    const xml = '<description><coverpage><image href="#cover"/></coverpage></description>'
      + '<' + tag + ' id="cover">YWJj</' + tag + '><binary id="more">eHl6</binary>';
    assert.deepEqual(extractCover(xml)?.data, Buffer.from('abc'), tag);
  }
  // Large (~384 KB raw -> ~512 KB base64) payload with whitespace line breaks.
  const largePayload = Buffer.alloc(384 * 1024, 0xab);
  largePayload[0] = 0xff;
  largePayload[1] = 0xd8;
  largePayload[2] = 0xff;
  const b64 = largePayload.toString('base64');
  const wrappedB64 = b64.match(/.{1,76}/g).join('\n');

  const xmlLower = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook>
  <description><title-info><coverpage><image l:href="#cover.jpg"/></coverpage></title-info></description>
  <body><section><p>Text</p></section></body>
  <binary id="cover.jpg" content-type="image/jpeg">${wrappedB64}</binary>
</FictionBook>`;
  const extractedLower = extractCover(xmlLower);
  assert.equal(extractedLower?.contentType, 'image/jpeg');
  assert.deepEqual(extractedLower?.data, largePayload);

  // Uppercase </BINARY> and uppercase tags.
  const xmlUpper = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook>
  <DESCRIPTION><TITLE-INFO><COVERPAGE><IMAGE xlink:href="#COV1"/></COVERPAGE></TITLE-INFO></DESCRIPTION>
  <BODY/>
  <BINARY content-type="image/jpeg" id="COV1">${TINY_JPEG.toString('base64')}</BINARY>
</FictionBook>`;
  const extractedUpper = extractCover(xmlUpper);
  assert.equal(extractedUpper?.contentType, 'image/jpeg');
  assert.deepEqual(extractedUpper?.data, TINY_JPEG);

  // Mixed-case closing tag with whitespace.
  const xmlMixed = `<FictionBook><description><title-info><coverpage><image href="#c2"/></coverpage></title-info></description><Binary id="c2" content-type="image/jpeg">${TINY_JPEG.toString('base64')}</Binary ></FictionBook>`;
  const extractedMixed = extractCover(xmlMixed);
  assert.equal(extractedMixed?.contentType, 'image/jpeg');
  assert.deepEqual(extractedMixed?.data, TINY_JPEG);

  // Self-closing binary tag must not swallow a subsequent binary element.
  const xmlSelfClosing = `<FictionBook><description><title-info><coverpage><image l:href="#empty"/></coverpage></title-info></description><binary id="empty" content-type="image/jpeg"/><binary id="other" content-type="image/jpeg">${TINY_JPEG.toString('base64')}</binary></FictionBook>`;
  assert.equal(extractCover(xmlSelfClosing), null);

  // Missing closing tag returns null.
  const xmlUnclosed = `<FictionBook><description><title-info><coverpage><image l:href="#c"/></coverpage></title-info></description><binary id="c" content-type="image/jpeg">${TINY_JPEG.toString('base64')}`;
  assert.equal(extractCover(xmlUnclosed), null);
});

test('sliceFb2Description & extractBookDetails scope metadata regexes to </description> with fallback', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-p2-details-'));
  const source = addSource({ name: 'Perf P2 Details', type: 'folder', path: dir, fastScan: true });
  const bookId = `${source.id}:decoy-body`;
  t.after(() => {
    db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Fallback when </description> is missing.
  const noClose = '<FictionBook><title-info><book-title>No Close</book-title></title-info></FictionBook>';
  assert.equal(sliceFb2Description(noClose), noClose);

  // Case-insensitive slice stops right after </DESCRIPTION>.
  const upperXml = '<FictionBook><DESCRIPTION><title-info><book-title>Real</book-title></title-info></DESCRIPTION><body><book-title>Decoy</book-title></body></FictionBook>';
  assert.equal(sliceFb2Description(upperXml).endsWith('</DESCRIPTION>'), true);
  assert.equal(sliceFb2Description(upperXml).includes('Decoy'), false);

  // End-to-end extractBookDetails: decoy metadata tags inside <body> must be ignored.
  const fb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook>
  <description>
    <title-info>
      <book-title>True Title</book-title>
      <date value="1984-01-01">1984</date>
    </title-info>
    <publish-info>
      <year>2011</year>
      <isbn>978-5-17-012345-6</isbn>
    </publish-info>
  </description>
  <body>
    <section>
      <annotation><p>Body decoy annotation</p></annotation>
      <publish-info><year>1999</year><isbn>0-00-000000-0</isbn></publish-info>
      <coverpage><image l:href="#decoy.jpg"/></coverpage>
    </section>
  </body>
  <binary id="decoy.jpg" content-type="image/jpeg">${TINY_JPEG.toString('base64')}</binary>
</FictionBook>`;
  fs.writeFileSync(path.join(dir, 'decoy-body.fb2'), fb2, 'utf8');

  const details = await getOrExtractBookDetails(
    { id: bookId, sourceId: source.id, title: 'Fallback', fileName: 'decoy-body', ext: 'fb2', archiveName: '' },
    { skipCoverAugment: true }
  );
  assert.equal(details.title, 'True Title');
  assert.equal(details.annotation, '', 'decoy <annotation> in <body> must not match');
  assert.equal(details.publishYear, 2011);
  assert.equal(details.isbn, '978-5-17-012345-6');
  assert.equal(details.cover, null, 'decoy <coverpage> in <body> must not match');

  // extractPublishInfo also slices to </description>.
  assert.deepEqual(extractPublishInfo(fb2), { publishYear: 2011, isbn: '978-5-17-012345-6' });
});

test('getBookPublishInfo & decodeFb2DescriptionPrefix handle UTF-8, CP1251, UTF-16 BOM, and prefix overflow', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-p2-pubinfo-'));
  const source = addSource({ name: 'Perf P2 PubInfo', type: 'folder', path: dir, fastScan: true });
  const createdIds = [];
  t.after(() => {
    for (const id of createdIds) {
      db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(id);
      db.prepare('DELETE FROM books WHERE id = ?').run(id);
    }
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const bigBody = `<body><section>${'<p>Много текста книги для проверки префикса 📚</p>'.repeat(8000)}</section></body>`;

  // 1. UTF-8 with BOM + uppercase </DESCRIPTION> + multi-byte Cyrillic/emoji before boundary.
  const utf8Xml = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook>
  <DESCRIPTION>
    <title-info><book-title>Книга УТФ-8 📖</book-title><date>2001</date></title-info>
    <publish-info><year>2019</year><isbn>978-5-389-07435-4</isbn></publish-info>
  </DESCRIPTION>
  ${bigBody}
</FictionBook>`;
  const utf8Buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(utf8Xml, 'utf8')]);
  const utf8Prefix = decodeFb2DescriptionPrefix(utf8Buf);
  assert.ok(utf8Prefix !== null && utf8Prefix.includes('Книга УТФ-8 📖'));
  assert.equal(utf8Prefix.includes('Много текста книги'), false, 'body must not be decoded for prefix');

  const idUtf8 = `${source.id}:pub-utf8`;
  createdIds.push(idUtf8);
  fs.writeFileSync(path.join(dir, 'pub-utf8.fb2'), utf8Buf);
  assert.deepEqual(
    await getBookPublishInfo({ id: idUtf8, sourceId: source.id, title: 'UTF8', fileName: 'pub-utf8', ext: 'fb2', archiveName: '' }),
    { publishYear: 2019, isbn: '978-5-389-07435-4' }
  );

  // 2. Windows-1251 (CP1251) with Cyrillic inside <description> and large body.
  const cp1251Xml = `<?xml version="1.0" encoding="windows-1251"?>
<FictionBook>
  <description>
    <title-info><book-title>Книга в вин1251</book-title><date>около 1977 года</date></title-info>
    <publish-info><isbn>5-17-012345-6</isbn></publish-info>
  </description>
  <body><section>${'<p>Большой текст на русском языке.</p>'.repeat(10000)}</section></body>
</FictionBook>`;
  const cp1251Buf = iconv.encode(cp1251Xml, 'win1251');
  const cp1251Prefix = decodeFb2DescriptionPrefix(cp1251Buf);
  assert.ok(cp1251Prefix !== null && cp1251Prefix.includes('Книга в вин1251'));
  assert.equal(cp1251Prefix.includes('Большой текст'), false);

  const idCp1251 = `${source.id}:pub-cp1251`;
  createdIds.push(idCp1251);
  fs.writeFileSync(path.join(dir, 'pub-cp1251.fb2'), cp1251Buf);
  assert.deepEqual(
    await getBookPublishInfo({ id: idCp1251, sourceId: source.id, title: 'CP1251', fileName: 'pub-cp1251', ext: 'fb2', archiveName: '' }),
    { publishYear: 1977, isbn: '5-17-012345-6' }
  );

  // 3. UTF-16 LE BOM (0xFF 0xFE) & UTF-16 BE BOM (0xFE 0xFF): prefix helper MUST return null,
  // and getBookPublishInfo MUST fall back cleanly to full decode.
  const utf16Xml = `<?xml version="1.0" encoding="utf-16"?>
<FictionBook>
  <description>
    <title-info><book-title>Книга UTF-16</book-title></title-info>
    <publish-info><year>2022</year><isbn>978-5-04-112233-1</isbn></publish-info>
  </description>
  <body><section><p>Текст</p></section></body>
</FictionBook>`;
  const utf16LeBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode(utf16Xml, 'utf16le')]);
  const utf16BeBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode(utf16Xml, 'utf16-be')]);
  assert.equal(decodeFb2DescriptionPrefix(utf16LeBuf), null, 'UTF-16 LE BOM must fall back to full decode');
  assert.equal(decodeFb2DescriptionPrefix(utf16BeBuf), null, 'UTF-16 BE BOM must fall back to full decode');

  const idUtf16Le = `${source.id}:pub-utf16le`;
  const idUtf16Be = `${source.id}:pub-utf16be`;
  createdIds.push(idUtf16Le, idUtf16Be);
  fs.writeFileSync(path.join(dir, 'pub-utf16le.fb2'), utf16LeBuf);
  fs.writeFileSync(path.join(dir, 'pub-utf16be.fb2'), utf16BeBuf);
  assert.deepEqual(
    await getBookPublishInfo({ id: idUtf16Le, sourceId: source.id, title: 'UTF16LE', fileName: 'pub-utf16le', ext: 'fb2', archiveName: '' }),
    { publishYear: 2022, isbn: '978-5-04-112233-1' }
  );
  assert.deepEqual(
    await getBookPublishInfo({ id: idUtf16Be, sourceId: source.id, title: 'UTF16BE', fileName: 'pub-utf16be', ext: 'fb2', archiveName: '' }),
    { publishYear: 2022, isbn: '978-5-04-112233-1' }
  );

  // 4. Huge <description> exceeding the 256 KB prefix window falls back cleanly to full decode.
  const hugeDescXml = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook>
  <description>
    <title-info>
      <book-title>Huge Description</book-title>
      <annotation><p>${'А'.repeat(160_000)}</p></annotation>
    </title-info>
    <publish-info><year>2024</year><isbn>978-5-00-123456-7</isbn></publish-info>
  </description>
  <body><section><p>End</p></section></body>
</FictionBook>`;
  const hugeDescBuf = Buffer.from(hugeDescXml, 'utf8');
  assert.equal(decodeFb2DescriptionPrefix(hugeDescBuf), null, 'description past prefix cap must trigger full fallback');

  const idHuge = `${source.id}:pub-huge`;
  createdIds.push(idHuge);
  fs.writeFileSync(path.join(dir, 'pub-huge.fb2'), hugeDescBuf);
  assert.deepEqual(
    await getBookPublishInfo({ id: idHuge, sourceId: source.id, title: 'Huge', fileName: 'pub-huge', ext: 'fb2', archiveName: '' }),
    { publishYear: 2024, isbn: '978-5-00-123456-7' }
  );
});

test('sliceFb2Description and decodeFb2DescriptionPrefix stop at earliest mixed-case or namespaced </Description>', () => {
  const mixedXml = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook>
  <Description>
    <title-info><book-title>True Mixed</book-title></title-info>
    <publish-info><year>2015</year></publish-info>
  </Description>
  <body><section><p>Decoy body</p><publish-info><year>1999</year></publish-info></description></section></body>
</FictionBook>`;
  const sliced = sliceFb2Description(mixedXml);
  assert.equal(sliced.endsWith('</Description>'), true);
  assert.equal(sliced.includes('Decoy body'), false);

  const prefixed = decodeFb2DescriptionPrefix(Buffer.from(mixedXml, 'utf8'));
  assert.ok(prefixed && prefixed.endsWith('</Description>'));
  assert.equal(prefixed.includes('Decoy body'), false);
  assert.deepEqual(extractPublishInfo(mixedXml), { publishYear: 2015, isbn: '' });

  const nsXml = '<fb:FictionBook><fb:Description><title-info><book-title>NS</book-title></title-info></fb:Description ><body>decoy</description></body></fb:FictionBook>';
  assert.equal(sliceFb2Description(nsXml).endsWith('</fb:Description >'), true);
  assert.equal(sliceFb2Description(nsXml).includes('decoy'), false);
  const nsPrefixed = decodeFb2DescriptionPrefix(Buffer.from(nsXml, 'utf8'));
  assert.ok(nsPrefixed && nsPrefixed.endsWith('</fb:Description >'));
  assert.equal(nsPrefixed.includes('decoy'), false);
});

test('getBookPublishInfo does not invoke allowRead for zero-I/O archive non-FB2 or cached loose non-FB2 books', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-p2-pubinfo-zeroio-'));
  const source = addSource({ name: 'Perf P2 ZeroIO', type: 'folder', path: dir, fastScan: true });
  const ids = [
    `${source.id}:arch-epub`,
    `${source.id}:cached-loose-pdf`,
    `${source.id}:cold-loose-fb2`,
    `${source.id}:cold-loose-epub`
  ];
  t.after(() => {
    for (const id of ids) {
      db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(id);
      db.prepare('DELETE FROM books WHERE id = ?').run(id);
    }
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(dir, 'cached-loose.pdf'), '%PDF-1.4\n%%EOF', 'utf8');
  fs.writeFileSync(path.join(dir, 'cold-loose.fb2'), '<FictionBook><description><publish-info><year>2020</year></publish-info></description></FictionBook>', 'utf8');
  fs.writeFileSync(path.join(dir, 'cold-loose.epub'), 'not-a-zip', 'utf8');
  // Seed a details cache row with meta_version = 0 (unsettled publish-info) for cached loose non-FB2.
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'Cached PDF', '', '', '', '', 'cached pdf', '', '', 0,
      'cached pdf', '', '', '', '', 'cached-loose', '', 16, 'cached-pdf', 0, 'pdf', '2025-01-01', 'en', '', 0, ?)
  `).run(ids[1], source.id);
  db.prepare(`
    INSERT INTO book_details_cache (book_id, title, annotation, annotation_is_html, annotation_resolved, meta_version)
    VALUES (?, 'Cached PDF', 'ann', 0, 1, 0)
  `).run(ids[1]);

  let allowCalls = 0;
  const deny = () => { allowCalls += 1; return false; };

  // 1. Archive non-FB2: zero I/O -> returns empty WITHOUT invoking allowRead.
  assert.deepEqual(
    await getBookPublishInfo({ id: ids[0], sourceId: source.id, title: 'Arch EPUB', fileName: 'book.epub', ext: 'epub', archiveName: 'pack.zip' }, { allowRead: deny }),
    { publishYear: null, isbn: '' }
  );
  assert.equal(allowCalls, 0, 'archive non-FB2 must not call allowRead');

  // 2. Cached loose non-FB2: zero I/O -> returns empty WITHOUT invoking allowRead.
  assert.deepEqual(
    await getBookPublishInfo({ id: ids[1], sourceId: source.id, title: 'Cached PDF', fileName: 'cached-loose', ext: 'pdf', archiveName: '' }, { allowRead: deny }),
    { publishYear: null, isbn: '' }
  );
  assert.equal(allowCalls, 0, 'cached loose non-FB2 must not call allowRead');

  // 3. Cold loose EPUB (would read OPF/disk): invokes allowRead and returns null when denied.
  assert.equal(
    await getBookPublishInfo({ id: ids[3], sourceId: source.id, title: 'Cold EPUB', fileName: 'cold-loose', ext: 'epub', archiveName: '' }, { allowRead: deny }),
    null
  );
  assert.equal(allowCalls, 1, 'cold loose non-FB2 must check allowRead before disk I/O');

  // 4. Cold FB2: invokes allowRead and returns null when denied.
  assert.equal(
    await getBookPublishInfo({ id: ids[2], sourceId: source.id, title: 'Cold FB2', fileName: 'cold-loose', ext: 'fb2', archiveName: '' }, { allowRead: deny }),
    null
  );
  assert.equal(allowCalls, 2, 'cold FB2 must check allowRead before reading description XML');
});

test('FB2 description skips comments and CDATA', () => {
  const desc = '<description><!-- </description> --><![CDATA[</description>]]>Я</description>';
  const bytes = Buffer.from(desc + '<body/>');
  assert.equal(sliceFb2Description(bytes.toString()), desc);
  assert.equal(decodeFb2DescriptionPrefix(bytes), desc);
  assert.equal(decodeFb2DescriptionPrefix(bytes, 35), null);
});

test('corrupt deflate stream does not hide a second cover in the same ZIP', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-deflate-'));
  t.after(() => {
    clearArchiveReadCaches();
    clearFlibustaLayoutCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const name = 'fb2-001-010.zip';
  const zip = path.join(dir, 'covers', name);
  await writeZip(path.join(dir, name), { '3.fb2': '<FictionBook/>' });
  await writeZip(zip, { '3': TINY_JPEG, '3.jpg': TINY_JPEG }, 6);
  const bytes = fs.readFileSync(zip);
  assert.equal(bytes.readUInt16LE(8), 8);
  bytes[30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28)] = 7; // reserved deflate block type
  fs.writeFileSync(zip, bytes);
  await assert.rejects(readFirstMatchingZipEntry(zip, ['3']), { code: 'Z_DATA_ERROR' });
  assert.deepEqual((await readFlibustaCover(dir, name, '3'))?.data, TINY_JPEG);
});
