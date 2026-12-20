import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import iconv from 'iconv-lite';
import { initDb, db, addSource } from '../src/db.js';
import {
  detectFormatFromBuffer,
  detectFormatFromFile,
  normalizeFormatExt,
  classifyZipEntries
} from '../src/format-sniff.js';
import { indexFolder } from '../src/folder-indexer.js';
import { getBookById } from '../src/inpx.js';
import { readBookBuffer, readBookXml } from '../src/fb2.js';

initDb();

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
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

function fb2(title = 'Test', encoding = 'utf-8') {
  return `<?xml version="1.0" encoding="${encoding}"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>${title}</book-title></title-info></description><body><section><p>Hi</p></section></body></FictionBook>`;
}

test('normalizeFormatExt normalizes dots/case and fb2.zip', () => {
  assert.equal(normalizeFormatExt('.FB2'), 'fb2');
  assert.equal(normalizeFormatExt('  HeIghT  '), 'height');
  assert.equal(normalizeFormatExt('fb2.zip'), 'fbz');
  assert.equal(normalizeFormatExt(null), '');
});

test('detectFormatFromBuffer recognizes signatures of all supported non-ZIP formats', () => {
  assert.equal(detectFormatFromBuffer(Buffer.from('%PDF-1.7\n...'), 'bin'), 'pdf');
  const djvu = Buffer.concat([Buffer.from('AT&TFORM'), Buffer.from([0, 0, 0, 4]), Buffer.from('DJVU'), Buffer.alloc(16)]);
  assert.equal(detectFormatFromBuffer(djvu, 'bin'), 'djvu');
  const djvm = Buffer.concat([Buffer.from('AT&TFORM'), Buffer.from([0, 0, 0, 4]), Buffer.from('DJVM'), Buffer.alloc(16)]);
  assert.equal(detectFormatFromBuffer(djvm, 'bin'), 'djvu');
  assert.equal(detectFormatFromBuffer(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 0]), 'bin'), '7z');
  assert.equal(detectFormatFromBuffer(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0, 0]), 'bin'), 'rar');
  assert.equal(detectFormatFromBuffer(Buffer.from([0x1f, 0x8b, 0x08, 0]), 'bin'), 'gzip');
  assert.equal(detectFormatFromBuffer(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0]), 'bin'), 'zstd');
  const mobi = Buffer.alloc(100);
  mobi.write('BOOKMOBI', 60, 'latin1');
  assert.equal(detectFormatFromBuffer(mobi, 'bin'), 'mobi');
  assert.equal(detectFormatFromBuffer(mobi, 'azw3'), 'azw3');
  assert.equal(detectFormatFromBuffer(Buffer.from('{\\rtf1 hello}'), 'bin'), 'rtf');
  assert.equal(detectFormatFromBuffer(Buffer.from(fb2()), 'bin'), 'fb2');
  assert.equal(detectFormatFromBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(fb2())]), 'bin'), 'fb2');
  const cp1251 = iconv.encode(fb2('Тест', 'windows-1251'), 'win1251');
  assert.equal(detectFormatFromBuffer(cp1251, 'bin'), 'fb2');
  assert.equal(detectFormatFromBuffer(Buffer.from('not a book'), '.TXT'), 'txt');
  assert.equal(detectFormatFromBuffer(Buffer.alloc(0), '.Bin'), 'bin');
});

test('detectFormatFromBuffer distinguishes ZIP containers', () => {
  const epub = buildZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'META-INF/container.xml', data: '<container/>' }
  ]);
  assert.equal(detectFormatFromBuffer(epub, 'zip'), 'epub');
  assert.equal(detectFormatFromBuffer(epub.subarray(0, 512), 'zip'), 'epub', 'truncated head is enough for stored mimetype');

  const docx = buildZip([
    { name: '[Content_Types].xml', data: '<Types/>' },
    { name: 'word/document.xml', data: '<document/>' }
  ]);
  assert.equal(detectFormatFromBuffer(docx, 'zip'), 'docx');

  const odt = buildZip([
    { name: 'mimetype', data: 'application/vnd.oasis.opendocument.text' },
    { name: 'content.xml', data: '<office/>' }
  ]);
  assert.equal(detectFormatFromBuffer(odt, 'zip'), 'odt');

  const fb3 = buildZip([
    { name: '[Content_Types].xml', data: '<Types/>' },
    { name: 'fb3/book.fb3', data: '<fb3/>' }
  ]);
  assert.equal(detectFormatFromBuffer(fb3, 'zip'), 'fb3');

  const fbz = buildZip([{ name: 'book.fb2', data: fb2() }]);
  assert.equal(detectFormatFromBuffer(fbz, 'zip'), 'fbz');

  const cbz = buildZip([{ name: '01.jpg', data: 'jpg' }, { name: '02.png', data: 'png' }]);
  assert.equal(detectFormatFromBuffer(cbz, 'zip'), 'cbz');

  const zip = buildZip([{ name: 'notes.txt', data: 'hello' }]);
  assert.equal(detectFormatFromBuffer(zip, 'zip'), 'zip');
  assert.equal(detectFormatFromBuffer(zip, 'bin'), 'zip');
});

test('detectFormatFromFile reads a large EPUB by central directory without loading the whole file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-sniff-'));
  try {
    const file = path.join(dir, 'book.zip');
    const big = buildZip([
      { name: 'mimetype', data: 'application/epub+zip' },
      { name: 'META-INF/container.xml', data: '<container/>' },
      { name: 'big.bin', data: Buffer.alloc(20_000, 7) }
    ]);
    fs.writeFileSync(file, big);
    assert.equal(await detectFormatFromFile(file, 'zip'), 'epub');
    const pdf = path.join(dir, 'book.bin');
    fs.writeFileSync(pdf, Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(10_000)]));
    assert.equal(await detectFormatFromFile(pdf, 'bin'), 'pdf');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyZipEntries handles __MACOSX junk and auxiliary entries', () => {
  assert.equal(classifyZipEntries(['__MACOSX/._book.fb2', 'book.fb2'], ''), 'fbz');
  assert.equal(classifyZipEntries(['book.fb2', 'book.opf'], ''), 'zip', 'an OPF sidecar means a library archive, not FB2.ZIP');
  assert.equal(classifyZipEntries(['ComicInfo.xml', '001.JPG'], ''), 'cbz');
  assert.equal(classifyZipEntries([], ''), 'zip');
});

test('folder indexing and reading use real magic bytes for misnamed FB2 and EPUB', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-sniff-index-'));
  const cp1251Fb2 = iconv.encode(fb2('Подменённый FB2', 'windows-1251'), 'win1251');
  const utf8Fb2 = Buffer.from(fb2('FB2 без расширения'), 'utf8');
  fs.writeFileSync(path.join(folder, 'wrong.bin'), cp1251Fb2);
  fs.writeFileSync(path.join(folder, 'noext'), utf8Fb2);
  fs.writeFileSync(path.join(folder, 'noext.fb2'), fb2('Sibling'));
  for (const endian of ['le', 'be']) {
    const raw = Buffer.from('\uFEFF' + fb2('UTF16-' + endian, 'utf-16'), 'utf16le');
    fs.writeFileSync(path.join(folder, endian + '.bin'), endian === 'le' ? raw : raw.swap16());
  }
  const epubBuffer = buildZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'META-INF/container.xml', data: '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>' },
    { name: 'OEBPS/content.opf', data: '<?xml version="1.0"?><package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB как ZIP</dc:title><dc:creator>Автор</dc:creator></metadata></package>' }
  ]);
  fs.writeFileSync(path.join(folder, 'wrong.zip'), epubBuffer);
  fs.writeFileSync(path.join(folder, 'cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  fs.writeFileSync(path.join(folder, 'notes.fbd'), '<FictionBook><description><title-info><book-title>Не книга</book-title></title-info></description></FictionBook>');
  const source = addSource({ name: 'Sniff folder', type: 'folder', path: folder });
  try {
    await indexFolder(source, { incremental: false });
    const books = db.prepare('SELECT id, title, ext, file_name AS fileName FROM books WHERE source_id = ? ORDER BY ext, title').all(source.id);
    const plain = getBookById(books.find((b) => b.title === 'FB2 без расширения').id);
    assert.deepEqual(await readBookBuffer(plain), utf8Fb2);
    fs.unlinkSync(path.join(folder, 'noext'));
    await assert.rejects(readBookBuffer(plain), { code: 'BOOK_FILE_MISSING' });
    for (const endian of ['le', 'be']) {
      const row = books.find((b) => b.fileName === endian + '.bin');
      assert.equal(row.title, 'UTF16-' + endian);
      assert.ok((await readBookXml(getBookById(row.id))).includes(row.title));
    }
    assert.deepEqual(books.map((b) => [b.ext, b.title]), [
      ['epub', 'EPUB как ZIP'],
      ['fb2', 'FB2 без расширения'],
      ['fb2', 'Sibling'],
      ['fb2', 'UTF16-be'],
      ['fb2', 'UTF16-le'],
      ['fb2', 'Подменённый FB2']
    ]);
    // The original on-disk names are preserved for path resolution; no .fbd/.jpg books leak.
    assert.ok(books.some((b) => b.fileName === 'wrong.bin'));
    assert.ok(books.some((b) => b.fileName === 'noext'));
    const wrongBook = getBookById(books.find((b) => b.title === 'Подменённый FB2').id);
    assert.equal(wrongBook.ext, 'fb2');
    const buffer = await readBookBuffer(wrongBook);
    assert.deepEqual(buffer, cp1251Fb2);
    const xml = await readBookXml(wrongBook);
    assert.match(xml, /Подменённый FB2/);
    const epubBook = getBookById(books.find((b) => b.ext === 'epub').id);
    assert.equal(epubBook.fileName, 'wrong.zip');
    assert.deepEqual(await readBookBuffer(epubBook), epubBuffer);
  } finally {
    for (const table of ['book_details_cache', 'book_authors', 'book_series', 'book_genres']) {
      db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(source.id);
    }
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
