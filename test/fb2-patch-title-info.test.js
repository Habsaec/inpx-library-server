import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import iconv from 'iconv-lite';
import unzipper from 'unzipper';
import { initDb, db, addSource, getSetting, setSetting } from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { getBookById } from '../src/inpx.js';
import { patchFb2TitleInfo, getStoredBookAnnotation, getStoredBookAnnotationInfo } from '../src/fb2.js';
import { resolveDownload } from '../src/conversion.js';

initDb();

function makeFb2({ encoding = 'utf-8', title = 'Старое название', annotation = '<p>Старая аннотация</p>' } = {}) {
  return `<?xml version="1.0" encoding="${encoding}"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <genre>oldgenre</genre>
      <author><first-name>Старый</first-name><last-name>Автор</last-name></author>
      <book-title>${title}</book-title>
      <annotation>${annotation}</annotation>
      <sequence name="Старая серия" number="1"/>
      <lang>ru</lang>
    </title-info>
    <publish-info><year>1999</year></publish-info>
  </description>
  <body><section><title><p>Тело книги</p></title><p>Текст, который нельзя менять.</p></section></body>
  <binary id="cover.jpg" content-type="image/jpeg">AQIDBA==</binary>
</FictionBook>`;
}

test('patchFb2TitleInfo updates title-info fields in UTF-8 and escapes XML values', () => {
  const original = Buffer.from(makeFb2(), 'utf8');
  const patched = patchFb2TitleInfo(original, {
    title: 'A & B <C> "D" \'E\'',
    authors: 'Asimov,Isaac:Doe,Jane',
    series: 'Foundation & Empire',
    seriesNo: '2',
    genres: 'sf:detective',
    lang: 'en',
    annotation: 'Ann <b>&</b>'
  });
  const xml = patched.toString('utf8');
  assert.match(xml, /<book-title>A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;<\/book-title>/);
  assert.match(xml, /<author><last-name>Asimov<\/last-name><first-name>Isaac<\/first-name><\/author>/);
  assert.match(xml, /<author><last-name>Doe<\/last-name><first-name>Jane<\/first-name><\/author>/);
  assert.match(xml, /<sequence name="Foundation &amp; Empire" number="2"\/>/);
  assert.match(xml, /<genre>sf<\/genre><genre>detective<\/genre>/);
  assert.match(xml, /<lang>en<\/lang>/);
  assert.match(xml, /<annotation><p>Ann &lt;b&gt;&amp;&lt;\/b&gt;<\/p><\/annotation>/);
  assert.ok(!xml.includes('<book-title>A & B'));
  // Only title-info changes: body, binary and publish-info remain byte-for-byte.
  const bodyOf = (s) => s.slice(s.indexOf('<body>'));
  assert.equal(bodyOf(xml), bodyOf(original.toString('utf8')));
  assert.ok(xml.includes('<binary id="cover.jpg" content-type="image/jpeg">AQIDBA==</binary>'));
  assert.ok(xml.includes('<publish-info><year>1999</year></publish-info>'));
  // A second patch does not duplicate authors/genres/sequences.
  const twice = patchFb2TitleInfo(patched, {
    title: 'Second', authors: 'One,Two', genres: 'sf', series: 'S', seriesNo: '3'
  }).toString('utf8');
  assert.equal((twice.match(/<author>/g) || []).length, 1);
  assert.equal((twice.match(/<genre>/g) || []).length, 1);
  assert.equal((twice.match(/<sequence\b/g) || []).length, 1);
  assert.match(twice, /<book-title>Second<\/book-title>/);
});

test('patchFb2TitleInfo changes only fields present in bookMeta', () => {
  const original = Buffer.from(makeFb2(), 'utf8');
  const patched = patchFb2TitleInfo(original, { title: 'Только название' }).toString('utf8');
  assert.match(patched, /<book-title>Только название<\/book-title>/);
  assert.match(patched, /<last-name>Автор<\/last-name>/);
  assert.match(patched, /<sequence name="Старая серия" number="1"\/>/);
  assert.match(patched, /<genre>oldgenre<\/genre>/);
  assert.match(patched, /<lang>ru<\/lang>/);
  assert.match(patched, /<annotation><p>Старая аннотация<\/p><\/annotation>/);
  assert.equal(patchFb2TitleInfo(original, {}), original);
});

test('prefixed FB2 keeps its namespace and Unicode titles in Windows-1251', () => {
  const xml = '<?xml version="1.0" encoding="windows-1251"?><f:FictionBook xmlns:f="urn:fb2"><f:description><f:title-info><f:book-title>Old</f:book-title></f:title-info></f:description></f:FictionBook>';
  const patched = patchFb2TitleInfo(Buffer.from(xml), { title: 'Книга 日' });
  assert.ok(iconv.decode(patched, 'win1251').includes('<f:book-title>Книга &#26085;</f:book-title>'));
});

test('patchFb2TitleInfo preserves Windows-1251 encoding and BOM', () => {
  const cp = iconv.encode(makeFb2({ encoding: 'windows-1251', title: 'Старое название' }), 'win1251');
  const patched = patchFb2TitleInfo(cp, {
    title: 'Новое название', authors: 'Толстой,Лев', series: 'Война и мир', seriesNo: '1',
    genres: 'prose', lang: 'ru', annotation: 'Аннотация'
  });
  const xml = iconv.decode(patched, 'win1251');
  assert.match(xml, /encoding="windows-1251"/);
  assert.match(xml, /<book-title>Новое название<\/book-title>/);
  assert.match(xml, /<last-name>Толстой<\/last-name><first-name>Лев<\/first-name>/);
  assert.match(xml, /<lang>ru<\/lang>/);
  assert.match(xml, /Текст, который нельзя менять\./);
  assert.ok(!xml.includes('\uFFFD'));
  assert.equal(patched.includes(Buffer.from('Новое название', 'utf8')), false, 'not re-encoded as UTF-8');

  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(makeFb2(), 'utf8')]);
  const patchedBom = patchFb2TitleInfo(withBom, { title: 'BOM title' });
  assert.deepEqual(patchedBom.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  assert.match(patchedBom.toString('utf8'), /<book-title>BOM title<\/book-title>/);
});

test('patchFb2TitleInfo returns the original buffer unchanged for broken XML or missing title-info', () => {
  const broken = Buffer.from('<FictionBook><description><title-info><book-title>X</book-title></description></FictionBook>', 'utf8');
  assert.equal(patchFb2TitleInfo(broken, { title: 'New' }), broken);
  const notXml = Buffer.from('this is not xml <<<', 'utf8');
  assert.equal(patchFb2TitleInfo(notXml, { title: 'New' }), notXml);
  const noTitleInfo = Buffer.from('<FictionBook><description></description><body/></FictionBook>', 'utf8');
  assert.equal(patchFb2TitleInfo(noTitleInfo, { title: 'New' }), noTitleInfo);
  assert.equal(patchFb2TitleInfo(Buffer.alloc(0), { title: 'New' }).length, 0);
  assert.equal(patchFb2TitleInfo(Buffer.from(makeFb2()), null).length > 0, true);
});

test('resolveDownload applies OverwriteFB2Info in memory for FB2 and FB2.ZIP without touching the source file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-overwrite-'));
  const source = addSource({ name: 'Overwrite folder', type: 'folder', path: root });
  const previous = getSetting('overwrite_fb2_info');
  try {
    const file = path.join(root, 'Old Author - Old Title.fb2');
    const original = Buffer.from(makeFb2({ title: 'Старое название' }), 'utf8');
    fs.writeFileSync(file, original);
    await indexFolder(source, { incremental: false });
    const book = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    const bookRow = getBookById(book.id);
    db.prepare('UPDATE books SET title = ?, authors = ?, series = ?, series_no = ?, genres = ?, lang = ? WHERE id = ?')
      .run('SQL Title & More', 'Asimov,Isaac', 'SQL Series', '4', 'sf', 'en', book.id);
    const updatedBook = getBookById(book.id);

    setSetting('overwrite_fb2_info', '0');
    const plain = await resolveDownload(updatedBook, 'fb2');
    assert.deepEqual(plain.content, original, 'disabled setting keeps original bytes');

    setSetting('overwrite_fb2_info', '1');
    const patched = await resolveDownload(updatedBook, 'fb2');
    const xml = patched.content.toString('utf8');
    assert.match(xml, /<book-title>SQL Title &amp; More<\/book-title>/);
    assert.match(xml, /<last-name>Asimov<\/last-name><first-name>Isaac<\/first-name>/);
    assert.match(xml, /<sequence name="SQL Series" number="4"\/>/);
    assert.match(xml, /<genre>sf<\/genre>/);
    assert.match(xml, /<lang>en<\/lang>/);
    assert.match(xml, /Текст, который нельзя менять\./);

    const zipDownload = await resolveDownload(updatedBook, 'fb2zip');
    const dir = await unzipper.Open.buffer(zipDownload.content);
    const entry = dir.files.find((f) => f.type !== 'Directory');
    const zippedXml = (await entry.buffer()).toString('utf8');
    assert.match(zippedXml, /<book-title>SQL Title &amp; More<\/book-title>/);
    assert.deepEqual(fs.readFileSync(file), original, 'the archive/file on disk is untouched');
  } finally {
    setSetting('overwrite_fb2_info', previous || '0');
    for (const table of ['book_details_cache', 'book_authors', 'book_series', 'book_genres']) {
      db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(source.id);
    }
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('FB2 patch ignores comments, CDATA and processing instructions', () => {
  const xml = '<FictionBook><description><title-info><!-- <book-title>draft -->' +
    '<book-title>Old</book-title><annotation><![CDATA[</title-info><lang>]]></annotation>' +
    '<?test <lang> ?><lang>ru</lang></title-info></description></FictionBook>';
  assert.equal(patchFb2TitleInfo(Buffer.from(xml), { title: 'New', lang: 'en' }).toString(),
    xml.replace('Old', 'New').replace('>ru<', '>en<'));
});

test('patchFb2TitleInfo converts HTML annotations into clean FB2 paragraphs without leaking raw tags', () => {
  const original = Buffer.from(makeFb2(), 'utf8');

  const htmlPatched = patchFb2TitleInfo(original, {
    annotation: '<p>First <b>bold</b> &amp; <i>italic</i></p>' +
      '<p>Second<br/>Third &mdash; &laquo;quote&raquo;&nbsp;1</p>' +
      '<div><script>alert(1)</script><!-- comment --><a title="a > b" href="https://x">Link</a> &lt;tag&gt;</div>',
    annotationIsHtml: true
  }).toString('utf8');
  assert.match(
    htmlPatched,
    /<annotation><p>First bold &amp; italic<\/p><p>Second<\/p><p>Third — «quote» 1<\/p><p>Link &lt;tag&gt;<\/p><\/annotation>/
  );
  assert.doesNotMatch(htmlPatched, /&lt;p&gt;|&lt;b&gt;|alert\(1\)|comment/);

  // Entity-encoded HTML annotation (Flibusta sidecar style)
  const encodedPatched = patchFb2TitleInfo(original, {
    annotation: '&lt;p&gt;Encoded &lt;b&gt;one&lt;/b&gt;&lt;/p&gt;&lt;p&gt;Two&lt;/p&gt;',
    annotationIsHtml: true
  }).toString('utf8');
  assert.match(encodedPatched, /<annotation><p>Encoded one<\/p><p>Two<\/p><\/annotation>/);

  // Tag-only / empty HTML annotation keeps the existing FB2 annotation untouched
  const emptyHtmlPatched = patchFb2TitleInfo(original, {
    annotation: '<p><br/>&nbsp;</p>',
    annotationIsHtml: true
  });
  assert.equal(emptyHtmlPatched, original);

  // Multiline plain text splits into separate <p> elements while keeping XML escaping
  const plainMultiline = patchFb2TitleInfo(original, {
    annotation: 'Line 1 & <raw>\n\nLine 2\r\nLine 3'
  }).toString('utf8');
  assert.match(
    plainMultiline,
    /<annotation><p>Line 1 &amp; &lt;raw&gt;<\/p><p>Line 2<\/p><p>Line 3<\/p><\/annotation>/
  );
});

test('resolveDownload cleans cached HTML annotations (annotation_is_html = 1) when overwrite_fb2_info is enabled', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-overwrite-html-ann-'));
  const source = addSource({ name: 'Overwrite HTML ann folder', type: 'folder', path: root });
  const previous = getSetting('overwrite_fb2_info');
  try {
    const file = path.join(root, 'Book.fb2');
    fs.writeFileSync(file, Buffer.from(makeFb2(), 'utf8'));
    await indexFolder(source, { incremental: false });
    const book = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    const htmlAnn = '<p>Первый <b>абзац</b></p><p>Второй<br>абзац &amp; &laquo;цитата&raquo;</p>';
    db.prepare(`
      INSERT OR REPLACE INTO book_details_cache (book_id, title, annotation, annotation_is_html, annotation_resolved, updated_at)
      VALUES (?, ?, ?, 1, 1, strftime('%s','now'))
    `).run(book.id, 'Старое название', htmlAnn);

    // Backward-compatible string return from getStoredBookAnnotation + structured info helper
    assert.equal(getStoredBookAnnotation(book.id), htmlAnn);
    assert.deepEqual(getStoredBookAnnotationInfo(book.id), { annotation: htmlAnn, annotationIsHtml: true });

    setSetting('overwrite_fb2_info', '1');
    const row = getBookById(book.id);
    const patched = await resolveDownload(row, 'fb2');
    const xml = patched.content.toString('utf8');
    assert.match(xml, /<annotation><p>Первый абзац<\/p><p>Второй<\/p><p>абзац &amp; «цитата»<\/p><\/annotation>/);
    assert.doesNotMatch(xml, /&lt;p&gt;|&lt;br&gt;|&lt;b&gt;/);
  } finally {
    setSetting('overwrite_fb2_info', previous || '0');
    for (const table of ['book_details_cache', 'book_authors', 'book_series', 'book_genres']) {
      db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(source.id);
    }
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
