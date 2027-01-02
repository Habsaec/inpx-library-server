import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { addSource, db, getMeta, initDb, setMeta } from '../src/db.js';
import { indexFolder, parseFilenameMetadata } from '../src/folder-indexer.js';
import {
  cleanPdfTitle,
  isGarbageOpfTitle,
  isGarbagePdfText,
  parseSidecarOpf,
  sanitizeOpfXml,
  splitPdfAuthors
} from '../src/folder-sidecar-meta.js';

/** Minimal uncompressed (STORE) ZIP builder for tests — no external tools needed. */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = zlib.crc32(body) >>> 0;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, body);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + body.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

test('sanitizeOpfXml strips illegal XML 1.0 control chars in memory', () => {
  const dirty = '<package>\x00<metadata><dc:title>Clean\x07\x0B\x0C\x1F Title\uFFFE</dc:title>\n\t</metadata></package>';
  const cleaned = sanitizeOpfXml(dirty);
  assert.equal(cleaned.includes('\x00'), false);
  assert.equal(cleaned.includes('\x07'), false);
  assert.equal(cleaned.includes('\x0B'), false);
  assert.equal(cleaned.includes('\uFFFE'), false);
  assert.equal(cleaned.includes('\n\t'), true);

  const parsed = parseSidecarOpf(dirty);
  assert.equal(parsed.title, 'Clean Title');
  assert.equal(parsed.garbageTitle, false);
  assert.equal(parsed.brokenOpf, false);
});

test('isGarbageOpfTitle & parseSidecarOpf reject garbage OPF titles and flag garbageTitle', () => {
  for (const bad of ['CH01', 'Chap12', 'AppA', 'Appendix', 'INDEX', 'TOC', 'Preface', 'Biblio', 'DEFAULT', '---']) {
    assert.equal(isGarbageOpfTitle(bad), true, `expected garbage: ${bad}`);
  }
  for (const valid of ['It', 'Us', '1984', '300', 'Approach', 'Apprentice', 'A.I.', '1234']) {
    assert.equal(isGarbageOpfTitle(valid), false, `expected real title: ${valid}`);
  }
  assert.equal(isGarbageOpfTitle('Dune'), false);
  assert.equal(isGarbageOpfTitle(''), false);

  const parsed = parseSidecarOpf('<package><metadata><dc:title>CH01</dc:title><dc:creator>Asimov</dc:creator></metadata></package>');
  assert.equal(parsed.title, '');
  assert.equal(parsed.garbageTitle, true);
  assert.equal(parsed.authors, 'Asimov');
});

test('parseFilenameMetadata strips format tags, extracts year, and formats magazine issues', () => {
  const tagged = parseFilenameMetadata('Isaac Asimov - Foundation (1951) [EPUB].epub');
  assert.equal(tagged.authors, 'Isaac Asimov');
  assert.equal(tagged.title, 'Foundation');
  assert.equal(tagged.publishYear, 1951);
  assert.equal(tagged.date, '1951');
  assert.equal(tagged.unparseableName, false);

  const bareTag = parseFilenameMetadata('Author Name - Book Title PDF.pdf');
  assert.equal(bareTag.authors, 'Author Name');
  assert.equal(bareTag.title, 'Book Title');

  const mag = parseFilenameMetadata('Авиамастер 2003 - 04.djvu');
  assert.equal(mag.title, 'Авиамастер - №04 (2003)');
  assert.equal(mag.authors, '');
  assert.equal(mag.publishYear, 2003);

  const magRange = parseFilenameMetadata('Техника молодёжи - 1-2 (1985) DJVU.djvu');
  assert.equal(magRange.title, 'Техника молодёжи - №1-2 (1985)');
  assert.equal(magRange.publishYear, 1985);

  const yearTitle = parseFilenameMetadata('George Orwell - 1984.epub');
  assert.equal(yearTitle.title, '1984');
  assert.equal(yearTitle.publishYear, 1984);

  const spacedYearTitle = parseFilenameMetadata('Author - 2001 A Space Odyssey.pdf');
  assert.equal(spacedYearTitle.authors, 'Author');
  assert.equal(spacedYearTitle.title, '2001 A Space Odyssey');
  assert.equal(spacedYearTitle.publishYear, null);

  const colonYearTitle = parseFilenameMetadata('Arthur C. Clarke - 2001: A Space Odyssey.epub');
  assert.equal(colonYearTitle.authors, 'Arthur C. Clarke');
  assert.equal(colonYearTitle.title, '2001: A Space Odyssey');
  assert.equal(colonYearTitle.publishYear, null);

  const numberedTitle = parseFilenameMetadata('Author - Title - 02 (2010).pdf');
  assert.equal(numberedTitle.authors, 'Author');
  assert.equal(numberedTitle.title, 'Title - 02');
  assert.equal(numberedTitle.publishYear, 2010);

  const yearInsideTitle = parseFilenameMetadata('Author - 1984 - 2.pdf');
  assert.equal(yearInsideTitle.authors, 'Author');
  assert.equal(yearInsideTitle.title, '1984 - 2');
  assert.equal(yearInsideTitle.publishYear, null);

  const tailYear = parseFilenameMetadata('Author - Moscow 2042.epub');
  assert.equal(tailYear.title, 'Moscow 2042');
  assert.equal(tailYear.publishYear, null);

  const annualYear = parseFilenameMetadata('Author - The 2001 Annual Report.epub');
  assert.equal(annualYear.title, 'The 2001 Annual Report');
  assert.equal(annualYear.publishYear, null);

  const junk = parseFilenameMetadata('001.pdf');
  assert.equal(junk.unparseableName, true);

  const seriesBook = parseFilenameMetadata('1 - Stephen King - The Gunslinger - 1982 (Expanded).pdf');
  assert.equal(seriesBook.authors, 'Stephen King');
  assert.equal(seriesBook.title, 'The Gunslinger (Expanded)');
  assert.equal(seriesBook.seriesNo, '1');
  assert.equal(seriesBook.publishYear, 1982);
  assert.equal(seriesBook.authorFromFilename, true);

  const cycleBook = parseFilenameMetadata('#English/Stephen King/Циклы/The Talisman/1 - Stephen King & Peter Straub - The Talisman - 1984.pdf');
  assert.equal(cycleBook.authors, 'Stephen King & Peter Straub');
  assert.equal(cycleBook.title, 'The Talisman');
  assert.equal(cycleBook.series, 'The Talisman');
  assert.equal(cycleBook.seriesNo, '1');
  assert.equal(cycleBook.publishYear, 1984);

  const longTitleYear = parseFilenameMetadata('Янссон Туве - Собрание/Комиксы/Том 1. 01. Муми-тролль и разбойники (пер. Курышева А.) - 2010.pdf');
  assert.equal(longTitleYear.authors, 'Янссон Туве');
  assert.equal(longTitleYear.title, 'Том 1. 01. Муми-тролль и разбойники (пер. Курышева А.)');
  assert.equal(longTitleYear.publishYear, 2010);
});

test('PDF metadata rejects binary/garbage text', () => {
  for (const bad of ['\x03Garbage\x04', 'âK«íw§', '\\376\\377\\000S', '<CFF0EEE3F0E0ECECE8>', 'ab\uFFFD']) {
    assert.equal(isGarbagePdfText(bad), true, `expected garbage: ${JSON.stringify(bad)}`);
    assert.equal(cleanPdfTitle(bad), '');
    assert.deepEqual(splitPdfAuthors(bad), []);
  }
  for (const good of ['Carrie', 'Stephen King', 'Сонеты', 'Café Society', 'Java 8. Полное руководство']) {
    assert.equal(isGarbagePdfText(good), false, `expected real text: ${good}`);
    assert.equal(cleanPdfTitle(good), good);
  }
  assert.equal(cleanPdfTitle('Subject:'), '');
  assert.deepEqual(splitPdfAuthors('Falkner and Jones'), ['Falkner', 'Jones']);
});

test('PDF metadata preserves accented Latin words and names', () => {
  assert.equal(cleanPdfTitle('Étés'), 'Étés');
  assert.deepEqual(splitPdfAuthors('Ádám'), ['Ádám']);
});

test('indexFolder keeps separate PDF authors and refreshes legacy PDFs once', async (t) => {
  initDb();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-pdf-refresh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'CodeName.pdf'),
    '%PDF-1.4\n1 0 obj\n<< /Title (Some Title) /Author (Alice Smith & Bob Jones) >>\nendobj\ntrailer\n<< /Info 1 0 R >>\n%%EOF\n');
  const source = addSource({ name: 'PDF refresh', path: root, type: 'folder' });
  await indexFolder(source, { incremental: false });
  const row = db.prepare('SELECT authors FROM books WHERE source_id = ?');
  const initial = row.get(source.id).authors;
  const key = `folder_index_${source.id}`;
  const files = JSON.parse(getMeta(key));
  files['CodeName.pdf'].documentVersion = 1;
  setMeta(key, JSON.stringify(files));
  db.prepare("UPDATE books SET authors = 'Old' WHERE source_id = ?").run(source.id);
  await indexFolder(source, { incremental: true });
  assert.equal(row.get(source.id).authors, 'Alice Smith:Bob Jones');
  assert.equal(initial, 'Alice Smith:Bob Jones');
  assert.equal((await indexFolder(source, { incremental: true })).unchanged, true);
});

test('indexFolder: PDF filename metadata wins over garbage/wrong PDF Info', async (t) => {
  initDb();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-pdf-info-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pdfWithInfo = (titleBytes, authorBytes) => Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Title (', 'latin1'),
    Buffer.isBuffer(titleBytes) ? titleBytes : Buffer.from(titleBytes, 'latin1'),
    Buffer.from(') /Author (', 'latin1'),
    Buffer.isBuffer(authorBytes) ? authorBytes : Buffer.from(authorBytes, 'latin1'),
    Buffer.from(') >>\nendobj\ntrailer\n<< /Info 1 0 R >>\n%%EOF\n', 'latin1')
  ]);
  fs.writeFileSync(path.join(root, 'Real Author - Real Title.pdf'), pdfWithInfo('Wrong PDF Title', 'PDF Uploader'));
  fs.writeFileSync(path.join(root, 'Broken Author - Broken Title.pdf'), pdfWithInfo('\x03Garbage\x04', '\x01Bad\x02'));
  fs.writeFileSync(path.join(root, 'Latin Author - Latin Title.pdf'), pdfWithInfo(Buffer.from([0xe2, 0x4b, 0xab, 0xed, 0x77, 0xa7]), Buffer.from([0xf2, 0x5e, 0xbc, 0xef])));
  fs.writeFileSync(path.join(root, 'CodeName.pdf'), pdfWithInfo('\x03Garbage\x04', '\x01Bad\x02'));
  const source = addSource({ name: 'PDF Info Test', path: root, type: 'folder' });
  await indexFolder(source, { incremental: false });
  const rows = db.prepare('SELECT title, authors, file_name AS fileName FROM books WHERE source_id = ? ORDER BY file_name').all(source.id);
  const byFile = new Map(rows.map((r) => [r.fileName, r]));
  assert.equal(byFile.get('Real Author - Real Title').title, 'Real Title');
  assert.equal(byFile.get('Real Author - Real Title').authors, 'Real Author');
  assert.equal(byFile.get('Broken Author - Broken Title').title, 'Broken Title');
  assert.equal(byFile.get('Broken Author - Broken Title').authors, 'Broken Author');
  assert.equal(byFile.get('Latin Author - Latin Title').title, 'Latin Title');
  assert.equal(byFile.get('Latin Author - Latin Title').authors, 'Latin Author');
  assert.equal(byFile.get('CodeName').title, 'CodeName');
  assert.equal(byFile.get('CodeName').authors, '');
  for (const row of rows) {
    assert.doesNotMatch(`${row.title} ${row.authors}`, /[\x00-\x1F\x7F\uFFFD]/);
  }
});

test('indexFolder: fbz, cb7, zip-inner OPF, archive basename fallback, and folder_attention_<id>', async (t) => {
  initDb();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-heuristics-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Loose .fbz (zipped FB2)
  const fb2Xml = '<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><book-title>FBZ Book</book-title><author><first-name>Ivan</first-name><last-name>Petrov</last-name></author></title-info></description></FictionBook>';
  fs.writeFileSync(path.join(root, 'sample.fbz'), buildZip([{ name: 'sample.fb2', data: fb2Xml }]));

  // 2. Loose .cb7
  fs.writeFileSync(path.join(root, 'Comic Author - Issue One.cb7'), Buffer.from('7z-placeholder'));

  // 3. Loose PDF with garbage OPF title -> falls back to filename & records garbage_title
  fs.writeFileSync(path.join(root, 'Real Author - Real Title.pdf'), Buffer.from('%PDF-1.4\n%%EOF'));
  fs.writeFileSync(
    path.join(root, 'Real Author - Real Title.opf'),
    '<package><metadata><dc:title>INDEX</dc:title></metadata></package>'
  );

  // 4. Loose PDF with broken OPF -> records broken_opf
  fs.writeFileSync(path.join(root, 'Good Author - Broken Opf Book.pdf'), Buffer.from('%PDF-1.4\n%%EOF'));
  fs.writeFileSync(path.join(root, 'Good Author - Broken Opf Book.opf'), 'NOT XML AT ALL $$$');

  // 5. Unparseable filename -> records unparseable_name
  fs.writeFileSync(path.join(root, '001.pdf'), Buffer.from('%PDF-1.4\n%%EOF'));

  // 6. ZIP container with inner OPF + generic inner file needing archive basename context
  const zipBuf = buildZip([
    { name: 'book1.fb2', data: '<FictionBook><description><title-info></title-info></description></FictionBook>' },
    { name: 'book1.opf', data: '<package><metadata><dc:title>Inner OPF Title</dc:title><dc:creator>Inner Author</dc:creator></metadata></package>' },
    { name: '01.fb2', data: '<FictionBook><description><title-info></title-info></description></FictionBook>' }
  ]);
  fs.writeFileSync(path.join(root, 'My Anthology.zip'), zipBuf);
  // ZIP built from a directory: entries are prefixed with "./" (zip -r archive.zip .).
  const dotZipBuf = buildZip([
    { name: './dotbook.fb2', data: '<FictionBook><description><title-info><book-title>Embedded Dot Title</book-title></title-info></description></FictionBook>' },
    { name: './dotbook.opf', data: '<package><metadata><dc:title>Dot OPF Title</dc:title><dc:creator>Dot OPF Author</dc:creator></metadata></package>' }
  ]);
  fs.writeFileSync(path.join(root, 'Dot Prefix.zip'), dotZipBuf);

  const source = addSource({ name: 'Heuristics Test', path: root, type: 'folder' });
  await indexFolder(source, { incremental: false });

  const books = db.prepare('SELECT title, authors, ext, file_name AS fileName FROM books WHERE source_id = ?').all(source.id);
  const byTitle = new Map(books.map((b) => [b.title, b]));

  assert.ok(byTitle.has('FBZ Book'), 'fbz should be indexed with embedded FB2 title');
  assert.equal(byTitle.get('FBZ Book').ext, 'fbz');

  assert.ok(byTitle.has('Issue One'), 'cb7 should be indexed');
  assert.equal(byTitle.get('Issue One').ext, 'cb7');

  assert.ok(byTitle.has('Real Title'), 'garbage OPF title should fall back to filename');
  assert.ok(byTitle.has('Inner OPF Title'), 'OPF inside .zip container should be read');
  assert.ok(byTitle.has('Dot OPF Title'), 'OPF beside a ./ prefixed ZIP entry should be read');
  assert.equal(byTitle.get('Dot OPF Title').authors, 'Dot OPF Author');
  assert.ok(byTitle.has('My Anthology - 01'), 'generic inner zip book should prepend archive basename');

  const rawAttention = getMeta(`folder_attention_${source.id}`);
  assert.ok(rawAttention, 'folder_attention meta should be persisted');
  const report = JSON.parse(rawAttention);
  assert.equal(report.truncated, false);
  const reasons = new Set(report.items.map((i) => i.reason));
  assert.ok(reasons.has('garbage_title'), 'should record garbage_title');
  assert.ok(reasons.has('broken_opf'), 'should record broken_opf');
  assert.ok(reasons.has('unparseable_name'), 'should record unparseable_name');

  // Incremental scan with no changes must preserve existing folder_attention_<sourceId>
  const noop = await indexFolder(source, { incremental: true });
  assert.equal(noop.unchanged, true);
  const afterNoop = JSON.parse(getMeta(`folder_attention_${source.id}`) || 'null');
  assert.ok(afterNoop && afterNoop.total > 0, 'incremental no-op scan must preserve existing attention items');
  assert.ok(afterNoop.items.some((i) => i.reason === 'broken_opf'), 'broken_opf should still be present');

  // Removing the unparseable file and running incremental scan should drop only its entry
  fs.unlinkSync(path.join(root, '001.pdf'));
  const removed = await indexFolder(source, { incremental: true });
  assert.equal(removed.unchanged, false);
  const afterDelete = JSON.parse(getMeta(`folder_attention_${source.id}`) || 'null');
  assert.ok(afterDelete && afterDelete.items.every((i) => i.path !== '001.pdf'), 'deleted file should be dropped from attention');
  assert.ok(afterDelete.items.some((i) => i.reason === 'broken_opf'), 'untouched broken_opf should remain');

  // Clean source should delete folder_attention_<sourceId>
  const cleanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-clean-'));
  t.after(() => fs.rmSync(cleanRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cleanRoot, 'Clean Author - Clean Book.pdf'), Buffer.from('%PDF-1.4\n%%EOF'));
  const cleanSource = addSource({ name: 'Clean Test', path: cleanRoot, type: 'folder' });
  await indexFolder(cleanSource, { incremental: false });
  // Simulate a crash after the destructive phase and before the first insert.
  db.prepare("INSERT INTO index_previous_dates SELECT source_id, id, '2001-02-03 04:05:06' FROM books WHERE source_id = ?").run(cleanSource.id);
  db.prepare('DELETE FROM books WHERE source_id = ?').run(cleanSource.id);
  await indexFolder(cleanSource, { incremental: false });
  assert.equal(db.prepare('SELECT created_at FROM books WHERE source_id = ?').get(cleanSource.id).created_at, '2001-02-03 04:05:06');
  assert.equal(db.prepare('SELECT count(*) AS n FROM index_previous_dates WHERE source_id = ?').get(cleanSource.id).n, 0);
  assert.equal(getMeta(`folder_attention_${cleanSource.id}`), null);
});

test('download filenames preserve titles, hyphenated surnames and omit provider ids', () => {
  const slug = parseFilenameMetadata('just-english-anglijskij-dlya-yuristov_RuLit_Me_382566.djvu');
  assert.equal(slug.title, 'Just english anglijskij dlya yuristov');
  assert.equal(slug.authors, '');
  assert.equal(parseFilenameMetadata('heir_RuLit_Me_1158110.pdf').title, 'Heir');
  const book = parseFilenameMetadata('Garin-Mihailovskii_Nikolai_Tema_i_CHuchka_Litmir.net_bid235345_original_4334d.djvu');
  assert.equal(book.authors, 'Garin-Mihailovskii Nikolai');
  assert.equal(book.title, 'Tema i CHuchka');
  assert.equal(parseFilenameMetadata('Saint-Exupéry - Le Petit Prince.pdf').authors, 'Saint-Exupéry');
});

test('DjVuLibre metadata retains UTF-8 titles, authors and plain text descriptions', async () => {
  const { parseDjvuMetadata } = await import('../src/folder-sidecar-meta.js');
  const data = parseDjvuMetadata([
    '\uFEFFTitle\t"Сонеты 26, 27, 28, 29"',
    'Author\t"Иванов Иван;Свами Ранинанда;Иванов Иван"',
    'Subject\t"Перевод \\"Сонетов\\""',
    'Keywords\t"сонет;поэзия"'
  ].join('\r\n'));
  assert.equal(data.title, 'Сонеты 26, 27, 28, 29');
  assert.equal(data.authors, 'Иванов Иван:Свами Ранинанда');
  assert.equal(data.annotation, 'Перевод "Сонетов"');
  assert.equal(data.keywords, 'сонет,поэзия');
  assert.equal(parseDjvuMetadata('Title\t"Untitled"\nAuthor\t"Admin"'), null);
});

test('XMP uses the book description, never the outer RDF container', async t => {
  const { readPdfMetadata } = await import('../src/folder-sidecar-meta.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xmp-fields-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'sample.pdf');
  const write = description => fs.writeFileSync(file, '%PDF-1.6\n<x:xmpmeta><rdf:Description>' +
    '<pdf:Producer>iLovePDF</pdf:Producer><dc:title>Book title</dc:title>' + description +
    '</rdf:Description></x:xmpmeta>');
  write('');
  assert.equal((await readPdfMetadata(file)).annotation, '');
  write('<dc:description><rdf:Alt><rdf:li>Сонеты</rdf:li></rdf:Alt></dc:description>');
  assert.equal((await readPdfMetadata(file)).annotation, 'Сонеты');
});
