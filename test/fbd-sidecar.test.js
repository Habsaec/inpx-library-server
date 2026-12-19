import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import iconv from 'iconv-lite';
import { initDb, db, addSource } from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { getBookById } from '../src/inpx.js';
import { getOrExtractBookDetails } from '../src/fb2.js';
import {
  decodeXmlBuffer,
  parseSidecarFbd,
  pickSidecarFbdName,
  readSidecarFbd
} from '../src/folder-sidecar-meta.js';
import { TINY_JPEG } from './calibre-fixture.js';

initDb();

function fbdXml({ title = 'FBD Title', encoding = 'utf-8', withSeries = true, withCover = true, annotation = 'Описание из FBD' } = {}) {
  const cover = withCover
    ? `<coverpage><image l:href="#cover.jpg"/></coverpage>`
    : '';
  const binary = withCover
    ? `<binary id="cover.jpg" content-type="image/jpeg">${TINY_JPEG.toString('base64')}</binary>`
    : '';
  return `<?xml version="1.0" encoding="${encoding}"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <genre>sf</genre>
      <genre>detective</genre>
      <author><first-name>Иван</first-name><middle-name>Петрович</middle-name><last-name>Петров</last-name></author>
      <author><nickname>Второй Автор</nickname></author>
      <book-title>${title}</book-title>
      <annotation><p>${annotation}</p><p>Второй абзац.</p></annotation>
      <date value="2004-05-06">2004</date>
      ${withSeries ? '<sequence name="Хроники" number="7"/>' : ''}
      <lang>ru</lang>
    </title-info>
  </description>
  <body><section><p>body</p></section></body>
  ${cover}
  ${binary}
</FictionBook>`;
}

test('pickSidecarFbdName matches the book basename case-insensitively', () => {
  assert.equal(pickSidecarFbdName(['book.FBD', 'other.pdf', 'Book.fbd'], 'Book.pdf'), 'book.FBD');
  assert.equal(pickSidecarFbdName(['Book.fbd.bak', 'Book2.fbd'], 'Book.pdf'), null);
  assert.equal(pickSidecarFbdName(['metadata.fbd'], 'Book.pdf'), null);
  assert.equal(pickSidecarFbdName([], 'Book.pdf'), null);
});

test('parseSidecarFbd extracts title-info fields, annotation and embedded cover (UTF-8)', () => {
  const parsed = parseSidecarFbd(fbdXml());
  assert.equal(parsed.title, 'FBD Title');
  assert.equal(parsed.authors, 'Петров Иван Петрович:Второй Автор');
  assert.equal(parsed.genres, 'sf:detective');
  assert.equal(parsed.series, 'Хроники');
  assert.equal(parsed.seriesNo, '7');
  assert.equal(parsed.lang, 'ru');
  assert.equal(parsed.year, 2004);
  assert.equal(parsed.publishYear, 2004);
  assert.match(parsed.date, /^2004/);
  assert.match(parsed.annotation, /Описание из FBD/);
  assert.match(parsed.annotation, /Второй абзац/);
  assert.equal(parsed.annotationIsHtml, false);
  assert.equal(parsed.cover?.contentType, 'image/jpeg');
  assert.deepEqual(parsed.cover?.data, TINY_JPEG);
});

test('parseSidecarFbd handles a missing series and missing cover', () => {
  const parsed = parseSidecarFbd(fbdXml({ withSeries: false, withCover: false, title: 'No Series' }));
  assert.equal(parsed.title, 'No Series');
  assert.equal(parsed.series, '');
  assert.equal(parsed.seriesNo, '');
  assert.equal(parsed.cover, null);
  assert.equal(parsed.authors, 'Петров Иван Петрович:Второй Автор');
});

test('readSidecarFbd decodes Windows-1251 with the XML declaration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-fbd-unit-'));
  try {
    const file = path.join(dir, 'Book.fbd');
    const encoded = iconv.encode(fbdXml({
      title: 'Русская книга', encoding: 'windows-1251', annotation: 'Аннотация в кодировке'
    }), 'win1251');
    fs.writeFileSync(file, encoded);
    assert.match(decodeXmlBuffer(encoded), /<FictionBook/);
    const parsed = await readSidecarFbd(file);
    assert.equal(parsed.title, 'Русская книга');
    assert.equal(parsed.authors, 'Петров Иван Петрович:Второй Автор');
    assert.match(parsed.annotation, /Аннотация в кодировке/);
    // Malformed / foreign XML is ignored rather than throwing.
    assert.equal(parseSidecarFbd('not xml at all'), null);
    assert.equal(parseSidecarFbd('<FictionBook><description>'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('folder indexing uses a .fbd sidecar for a PDF and details expose its annotation/year/cover', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-fbd-index-'));
  const source = addSource({ name: 'FBD folder', type: 'folder', path: dir });
  try {
    fs.writeFileSync(path.join(dir, 'Author - FileName.pdf'), Buffer.from('%PDF-1.4\nfake pdf\n%%EOF'));
    // Case-insensitive mixed-case sidecar name.
    fs.writeFileSync(path.join(dir, 'Author - FileName.FbD'), iconv.encode(
      fbdXml({ title: 'Метаданные из FBD', encoding: 'windows-1251' }), 'win1251'
    ));
    await indexFolder(source, { incremental: false });
    const rows = db.prepare('SELECT id, title, authors, series, series_no AS seriesNo, genres, lang, ext FROM books WHERE source_id = ?').all(source.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'Метаданные из FBD');
    assert.equal(rows[0].authors, 'Петров Иван Петрович:Второй Автор');
    assert.equal(rows[0].series, 'Хроники');
    assert.equal(rows[0].seriesNo, '7');
    assert.equal(rows[0].genres, 'sf:detective');
    assert.equal(rows[0].lang, 'ru');
    assert.equal(rows[0].ext, 'pdf');

    const book = getBookById(rows[0].id);
    assert.equal(book.date, '2004-05-06');
    const details = await getOrExtractBookDetails(book);
    assert.match(details.annotation, /Описание из FBD/);
    assert.equal(details.publishYear, 2004);
    assert.deepEqual(details.cover?.data, TINY_JPEG);

    // Changing the sidecar alone invalidates the incremental fingerprint and refreshes the row.
    fs.writeFileSync(path.join(dir, 'Author - FileName.FbD'), fbdXml({ title: 'Обновлённый FBD', encoding: 'windows-1251' }));
    // Ensure a different mtime (filesystems with coarse timestamps).
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, 'Author - FileName.FbD'), future, future);
    await indexFolder(source, { incremental: true });
    assert.equal(getBookById(rows[0].id).title, 'Обновлённый FBD');
  } finally {
    for (const table of ['book_details_cache', 'book_authors', 'book_series', 'book_genres']) {
      db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(source.id);
    }
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
