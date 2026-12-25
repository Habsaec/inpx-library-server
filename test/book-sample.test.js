import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import unzipper from 'unzipper';
import iconv from 'iconv-lite';
import { config } from '../src/config.js';
import { db, initDb } from '../src/db.js';
import { runWithLocaleLang } from '../src/i18n.js';
import { readBookSample } from '../src/services/book-sample.js';
import { sampleContentFilename, sampleFormat } from '../src/utils/book-format.js';

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PNG_1PX_BUF = Buffer.from(PNG_1PX, 'base64');

async function zip(files) {
  const archive = new ZipArchive();
  const chunks = [];
  archive.on('data', chunk => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
  });
  for (const [name, data] of Object.entries(files)) archive.append(data, { name });
  await archive.finalize();
  return done;
}

async function readZipMap(buffer) {
  const dir = await unzipper.Open.buffer(buffer);
  const map = new Map();
  const names = [];
  for (const entry of dir.files) {
    if (entry.type === 'Directory') continue;
    names.push(entry.path);
    map.set(entry.path, await entry.buffer());
  }
  return { dir, names, map };
}

function assertStrictXmlBalanced(xml, label = 'xml') {
  const src = String(xml || '');
  const stripped = src
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');
  const tagRe = /<(\/)?([A-Za-z_][\w.:-]*)((?:\s+[^>"']*(?:"[^"]*"|'[^']*'))*\s*)(\/)?>/g;
  const stack = [];
  const seenIds = new Set();
  let m;
  while ((m = tagRe.exec(stripped)) !== null) {
    const [, closing, name, attrs, selfClosing] = m;
    if (!closing) {
      const idMatch = /\b(?:xml:)?id\s*=\s*(["'])([^"']+)\1/i.exec(attrs || '');
      if (idMatch) {
        assert.ok(!seenIds.has(idMatch[2]), `${label}: duplicate id "${idMatch[2]}"`);
        seenIds.add(idMatch[2]);
      }
      if (!selfClosing) stack.push(name);
    } else {
      const open = stack.pop();
      assert.equal(open, name, `${label}: mismatched closing tag </${name}> for <${open || 'EOF'}>`);
    }
  }
  assert.deepEqual(stack, [], `${label}: unclosed XML tags`);
}

async function createSampleHelper(t) {
  initDb();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inpx-sample-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourceId = db.prepare("INSERT INTO sources(name, type, path, enabled) VALUES ('samples','folder',?,1)").run(root).lastInsertRowid;
  let seq = 0;
  return {
    root,
    sourceId,
    async sample(ext, data, extra = {}) {
      const fileName = `sample-${++seq}`;
      const fullPath = path.join(root, `${fileName}.${ext}`);
      await fs.writeFile(fullPath, data);
      const result = await readBookSample({ sourceId, fileName, ext, title: 'A & B', lang: 'ru', ...extra });
      return {
        fullPath,
        result,
        xml: result?.ext === 'fb2' ? result.buffer.toString('utf8') : null
      };
    }
  };
}

test('sampleFormat and sampleContentFilename normalize supported and unsupported extensions', () => {
  for (const [ext, expectedFmt, expectedFile] of [
    ['fb2', 'fb2', 'sample.fb2'],
    ['.FB2', 'fb2', 'sample.fb2'],
    ['fbz', 'fb2', 'sample.fb2'],
    ['fb2.zip', 'fb2', 'sample.fb2'],
    ['fbz.zip', 'fb2', 'sample.fb2'],
    ['', 'fb2', 'sample.fb2'],
    [null, 'fb2', 'sample.fb2'],
    ['epub', 'epub', 'sample.epub'],
    ['.epub.zip', 'epub', 'sample.epub'],
    ['txt', 'txt', 'sample.fb2'],
    ['txt.zip', 'txt', 'sample.fb2'],
    ['pdf', null, null],
    ['pdf.zip', null, null],
    ['djvu', null, null],
    ['mobi', null, null],
    ['azw3', null, null],
    ['rtf', null, null],
    ['docx', null, null],
    ['cbz', null, null]
  ]) {
    assert.equal(sampleFormat(ext), expectedFmt, `sampleFormat(${String(ext)})`);
    assert.equal(sampleContentFilename(ext), expectedFile, `sampleContentFilename(${String(ext)})`);
  }
});

test('native FB2 samples preserve formatting, cover, referenced images and footnotes while excluding the rest', async t => {
  const { sample } = await createSampleHelper(t);

  assert.equal((await sample('fb2', '<FictionBook><description>no body</description></FictionBook>')).result, null);

  const richFb2 = `<?xml version="1.0" encoding="windows-1251"?>
<!-- <body>COMMENT_TRAP</body> -->
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <author><first-name>Иван</first-name><last-name>Тестов</last-name></author>
      <book-title>Роман &amp; Поэма</book-title>
      <annotation><p>Оригинальная аннотация.</p></annotation>
      <coverpage><image l:href="#cover.png"/></coverpage>
      <lang>ru</lang>
    </title-info>
  </description>
  <body>
    <section>
      <title><p>Глава 1</p></title>
      <epigraph><p>Эпиграф к главе</p><text-author>Автор</text-author></epigraph>
      <poem><stanza><v>Строка <emphasis>стиха</emphasis></v></stanza></poem>
      <p>Начало <strong>текста</strong><a l:href="#n1" type="note">[1]</a> и &lt;тег&gt;.</p>
      <image l:href="#inline.png"/>
      <script>DROP_SCRIPT</script>
      <p>${'б'.repeat(3000)}<a l:href="#n2" type="note">[2]</a><image l:href="#late.png"/>SECRET_TAIL</p>
    </section>
  </body>
  <body name="notes">
    <title><p>Примечания</p></title>
    <section id="n1"><title><p>1</p></title><p>Нужная сноска</p><image l:href="#note-img.png"/></section>
    <section id="n2"><title><p>2</p></title><p>SECRET_FOOTNOTE</p></section>
  </body>
  <body name="comments">
    <section id="c1"><p>SECRET_COMMENT</p></section>
  </body>
  <binary id="cover.png" content-type="image/png">${PNG_1PX}</binary>
  <binary id="inline.png" content-type="image/png">${PNG_1PX}</binary>
  <binary id="note-img.png" content-type="image/png">${PNG_1PX}</binary>
  <binary id="late.png" content-type="image/png">LATE_BINARY_SECRET</binary>
</FictionBook>`;

  const bytes = iconv.encode(richFb2, 'win1251');
  for (const [ext, data] of [
    ['fb2', bytes],
    ['fbz', await zip({ 'sample.fb2': bytes })],
    ['fb2.zip', await zip({ 'sample.fb2': bytes })]
  ]) {
    const { result, xml, fullPath } = await sample(ext, data);
    assert.ok(result, `expected result for ${ext}`);
    assert.equal(result.ext, 'fb2');
    assert.equal(result.filename, 'sample.fb2');
    assert.equal(result.contentType, 'application/xml; charset=utf-8');
    assert.ok(Buffer.isBuffer(result.buffer));

    // Preserved native structure, metadata, formatting, referenced images & referenced footnote
    assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>/);
    assert.match(xml, /<book-title>Роман &amp; Поэма<\/book-title>/);
    assert.match(xml, /Оригинальная аннотация\./);
    assert.match(xml, /<epigraph><p>Эпиграф к главе<\/p><text-author>Автор<\/text-author><\/epigraph>/);
    assert.match(xml, /<poem><stanza><v>Строка <emphasis>стиха<\/emphasis><\/v><\/stanza><\/poem>/);
    assert.match(xml, /<strong>текста<\/strong>/);
    assert.match(xml, /<image l:href="#inline\.png"\/>/);
    assert.match(xml, /<body name="notes">[\s\S]*<section id="n1">[\s\S]*Нужная сноска[\s\S]*<\/section>[\s\S]*<\/body>/);
    assert.match(xml, /<binary id="cover\.png"/);
    assert.match(xml, /<binary id="inline\.png"/);
    assert.match(xml, /<binary id="note-img\.png"/);
    assert.match(xml, /<section id="inpx-sample-end">[\s\S]*<emphasis>(?:Конец фрагмента|End of sample)/);
    assert.match(xml, /<title><p>Глава 1<\/p><\/title>\n<subtitle id="inpx-sample-subtitle">\((?:ознакомительный фрагмент|sample excerpt)\)<\/subtitle>/);
    assert.match(xml, /<\/section>\s*<\/body>/);
    assert.match(xml, /<\/FictionBook>\s*$/);
    assertStrictXmlBalanced(xml, `richFb2 (${ext})`);

    // Zero leakage of dropped tail, unreferenced footnotes, comments, scripts, or late binaries
    assert.doesNotMatch(xml, /SECRET_TAIL|SECRET_FOOTNOTE|SECRET_COMMENT|LATE_BINARY_SECRET|late\.png|DROP_SCRIPT|COMMENT_TRAP/);
    assert.doesNotMatch(xml, /<body name="comments"/);
    assert.doesNotMatch(xml, /id="n2"/);

    // Source file on disk untouched
    assert.deepEqual(await fs.readFile(fullPath), data);
  }
});

test('native FB2 handles missing description, BOM/UTF-16/win1251, CDATA, and malformed fallback', async t => {
  const { sample } = await createSampleHelper(t);

  // Minimal declaration-less win1251 FB2 without <description>
  const fb2NoDecl = iconv.encode(
    '<FictionBook><body><section><p>Без пролога ' + 'г'.repeat(1000) + 'SECRET</p></section></body></FictionBook>',
    'win1251'
  );
  const { xml: winSample } = await sample('fb2', fb2NoDecl);
  assert.ok(winSample);
  assert.match(winSample, /xmlns="http:\/\/www\.gribuser\.ru\/xml\/fictionbook\/2\.0"/);
  assert.match(winSample, /xmlns:l="http:\/\/www\.w3\.org\/1999\/xlink"/);
  assert.match(winSample, /<book-title>A &amp; B<\/book-title>/);
  assert.match(winSample, /Без пролога/);
  assert.doesNotMatch(winSample, /\uFFFD|SECRET/);

  // BOM UTF-8, UTF-16LE, UTF-16BE
  const fb2Body = '<FictionBook><body><section><p>BOM FB2 <![CDATA[1 < 2 & 3]]> ' + 'е'.repeat(1000) + 'SECRET</p></section></body></FictionBook>';
  for (const buf of [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(fb2Body, 'utf8')]),
    Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode(fb2Body, 'utf16le')]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode(fb2Body, 'utf16-be')])
  ]) {
    const { xml } = await sample('fb2', buf);
    assert.ok(xml);
    assert.match(xml, /BOM FB2/);
    assert.match(xml, /<!\[CDATA\[1 < 2 & 3\]\]>/);
    assert.doesNotMatch(xml, /\uFEFF|SECRET/);
  }

  // Malformed FB2 missing <FictionBook> wrapper falls back cleanly
  const malformed = '<body><section><p>Fallback start ' + 'z'.repeat(1000) + 'SECRET</p></section></body>';
  const { xml: fallbackXml } = await sample('fb2', malformed);
  assert.ok(fallbackXml);
  assert.match(fallbackXml, /<FictionBook/);
  assert.match(fallbackXml, /Fallback start/);
  assert.doesNotMatch(fallbackXml, /SECRET/);
});

test('native EPUB samples produce valid ZIPs with formatting, CSS, cover, referenced assets, and pruned TOC', async t => {
  const { sample } = await createSampleHelper(t);

  const epub = await zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OPS/main.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
    'OPS/main.opf': `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Native EPUB</dc:title>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/main.css" media-type="text/css"/>
    <item id="css-imp" href="styles/extra.css" media-type="text/css"/>
    <item id="font" href="fonts/book.woff2" media-type="font/woff2"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="img1" href="images/kept.png" media-type="image/png"/>
    <item id="img2" href="images/late.png" media-type="image/png"/>
    <item id="a" media-type="application/xhtml+xml" href="first%20page.xhtml"/>
    <item id="b" media-type="application/xhtml+xml" href="second.xhtml"/>
    <item id="c" media-type="application/xhtml+xml" href="third.xhtml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="a"/>
    <itemref idref="b"/>
    <itemref idref="c"/>
  </spine>
  <guide>
    <reference type="text" title="Start" href="first%20page.xhtml"/>
    <reference type="notes" title="End" href="third.xhtml"/>
  </guide>
</package>`,
    'OPS/styles/main.css': `@import "extra.css"; body { font-family: Book; }`,
    'OPS/styles/extra.css': `@font-face { font-family: Book; src: url("../fonts/book.woff2"); }`,
    'OPS/fonts/book.woff2': Buffer.from('WOFF2_DATA'),
    'OPS/images/cover.png': PNG_1PX_BUF,
    'OPS/images/kept.png': PNG_1PX_BUF,
    'OPS/images/late.png': Buffer.from('LATE_IMAGE_SECRET'),
    'OPS/toc.ncx': `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
  <navMap>
    <navPoint id="part1" playOrder="1">
      <navLabel><text>Part One</text></navLabel>
      <content src="third.xhtml"/>
      <navPoint id="np1" playOrder="2">
        <navLabel><text>Chapter 1</text></navLabel>
        <content src="first%20page.xhtml"/>
      </navPoint>
      <navPoint id="np3" playOrder="3">
        <navLabel><text>Chapter 3 SECRET</text></navLabel>
        <content src="third.xhtml"/>
      </navPoint>
    </navPoint>
    <navPoint id="np-drop" playOrder="4">
      <navLabel><text>Epilogue SECRET</text></navLabel>
      <content src="third.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`,
    'OPS/nav.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol>
  <li><a href="third.xhtml">Part One</a><ol>
    <li><a href="first%20page.xhtml">Chapter 1</a></li>
    <li><a href="third.xhtml">Chapter 3 SECRET</a></li>
  </ol></li>
  <li><a href="third.xhtml">Epilogue SECRET</a></li>
</ol></nav></body></html>`,
    'OPS/first page.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Ch 1</title><link rel="stylesheet" href="styles/main.css"/><script>HEAD_SCRIPT</script></head>
<body><script>JS_ONLY</script><h1>Chapter <em>One</em></h1><p>OPENING</p><img src="images/kept.png" alt="ok"/></body>
</html>`,
    'OPS/second.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><link rel="stylesheet" href="styles/main.css"/></head>
<body><p>${'x'.repeat(1000)}<img src="images/late.png"/>SECRET_SECOND</p></body>
</html>`,
    'OPS/third.xhtml': `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body><p>${'y'.repeat(1000)}SECRET_THIRD</p><img src="images/late.png"/></body>
</html>`,
    'OPS/unlisted.xhtml': '<html><body>HIDDEN_UNLISTED</body></html>'
  });

  const { result } = await sample('epub', epub);
  assert.ok(result);
  assert.equal(result.ext, 'epub');
  assert.equal(result.filename, 'sample.epub');
  assert.equal(result.contentType, 'application/epub+zip');
  assert.ok(Buffer.isBuffer(result.buffer));

  // Verify entry #1 is uncompressed `mimetype` per EPUB OCF spec
  // Local file header: bytes 8..9 = compression method (0 = STORE), filename starts at byte 30
  assert.equal(result.buffer.readUInt16LE(8), 0, 'mimetype must be stored uncompressed (method 0)');
  assert.equal(result.buffer.subarray(30, 38).toString('ascii'), 'mimetype');

  const { names, map } = await readZipMap(result.buffer);
  assert.equal(names[0], 'mimetype');
  assert.equal(map.get('mimetype').toString('ascii'), 'application/epub+zip');
  assert.ok(map.has('META-INF/container.xml'));
  assert.ok(map.has('OPS/main.opf'));
  assert.ok(map.has('OPS/first page.xhtml'));
  assert.ok(map.has('OPS/second.xhtml'));
  assert.ok(map.has('OPS/styles/main.css'));
  assert.ok(map.has('OPS/styles/extra.css'));
  assert.ok(map.has('OPS/fonts/book.woff2'));
  assert.ok(map.has('OPS/images/cover.png'));
  assert.ok(map.has('OPS/images/kept.png'));

  // Dropped chapters, late images, and unlisted files MUST NOT be present
  assert.ok(!map.has('OPS/third.xhtml'));
  assert.ok(!map.has('OPS/images/late.png'));
  assert.ok(!map.has('OPS/unlisted.xhtml'));

  const ch1 = map.get('OPS/first page.xhtml').toString('utf8');
  assert.match(ch1, /<h1>Chapter <em>One<\/em><\/h1>\n<p class="inpx-sample-subtitle" style="[^"]*">\((?:ознакомительный фрагмент|sample excerpt)\)<\/p><p>OPENING<\/p>/);
  assert.match(ch1, /<link rel="stylesheet" href="styles\/main\.css"\/>/);
  assert.doesNotMatch(ch1, /JS_ONLY|HEAD_SCRIPT/);
  assertStrictXmlBalanced(ch1, 'epub ch1');

  const ch2 = map.get('OPS/second.xhtml').toString('utf8');
  assert.match(ch2, /<p>x+<\/p>/);
  assert.match(ch2, /class="inpx-sample-end"/);
  assert.doesNotMatch(ch2, /class="inpx-sample-subtitle"/);
  assert.doesNotMatch(ch2, /SECRET_SECOND|late\.png/);
  assertStrictXmlBalanced(ch2, 'epub ch2');

  const opf = map.get('OPS/main.opf').toString('utf8');
  assert.match(opf, /idref="a"/);
  assert.match(opf, /idref="b"/);
  assert.doesNotMatch(opf, /idref="c"|third\.xhtml|late\.png/);

  const ncx = map.get('OPS/toc.ncx').toString('utf8');
  assert.match(ncx, /Part One/);
  assert.match(ncx, /Chapter 1/);
  assert.doesNotMatch(ncx, /third\.xhtml|Chapter 3 SECRET|Epilogue SECRET/);

  const nav = map.get('OPS/nav.xhtml').toString('utf8');
  assert.match(nav, /<span>Part One<\/span>/);
  assert.match(nav, /Chapter 1/);
  assert.doesNotMatch(nav, /third\.xhtml|Chapter 3 SECRET|Epilogue SECRET/);
});

test('TXT samples keep UTF-8 FB2 wrapper with title, subtitle, cap, and encoding handling', async t => {
  const { sample } = await createSampleHelper(t);

  assert.equal((await sample('txt', 'tiny')).result, null);
  assert.equal((await sample('txt', '123456789')).result, null);
  assert.equal((await sample('pdf', '%PDF-1.0')).result, null);

  const unicode = await sample('txt', '😀'.repeat(1000));
  assert.equal(unicode.result.ext, 'fb2');
  assert.equal(unicode.result.filename, 'sample.fb2');
  assert.ok(unicode.xml.includes('<p>' + '😀'.repeat(100) + '</p>'));

  const long = (await sample('txt', 'a'.repeat(300000))).xml;
  assert.ok(long.includes('<p>' + 'a'.repeat(25000) + '</p>'));
  assert.ok(!long.includes('a'.repeat(25001)));

  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('BOMSTART ' + 'a'.repeat(1000), 'utf8')]);
  const bomSample = (await sample('txt', utf8Bom)).xml;
  assert.ok(bomSample);
  assert.match(bomSample, /<p>BOMSTART a+/);
  assert.ok(!bomSample.includes('\uFEFF'), 'UTF-8 BOM must be stripped');

  const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode('Привет UTF16LE ' + 'б'.repeat(1000) + 'SECRET', 'utf16le')]);
  const leSample = (await sample('txt', utf16Le)).xml;
  assert.ok(leSample);
  assert.match(leSample, /Привет UTF16LE/);
  assert.doesNotMatch(leSample, /SECRET/);

  const utf16Be = Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode('Привет UTF16BE ' + 'в'.repeat(1000) + 'SECRET', 'utf16-be')]);
  const beSample = (await sample('txt', utf16Be)).xml;
  assert.ok(beSample);
  assert.match(beSample, /Привет UTF16BE/);
  assert.doesNotMatch(beSample, /SECRET/);

  const binary = Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44, ...Array(1000).fill(0x41)]);
  assert.equal((await sample('txt', binary)).result, null);
});

test('txt.zip and epub.zip wrappers unwrap cleanly without writing to conversion cache', async t => {
  const { sample } = await createSampleHelper(t);

  const txtZip = await zip({
    '__MACOSX/._book.txt': Buffer.from([0, 1, 2, 3]),
    'book.fbd': '<FictionBook/>',
    'nested/story.txt': iconv.encode('Начало рассказа ' + 'а'.repeat(1000) + 'SECRET', 'win1251')
  });
  const txtSample = (await sample('txt.zip', txtZip)).xml;
  assert.ok(txtSample);
  assert.match(txtSample, /Начало рассказа/);
  assert.doesNotMatch(txtSample, /SECRET/);

  const innerEpub = await zip({
    mimetype: 'application/epub+zip',
    'FLibraryImageIndex.json': JSON.stringify([{ id: 'OEBPS/cover.jpg', num: -1 }]),
    'META-INF/container.xml': '<container><rootfile full-path="OEBPS/content.opf"/></container>',
    'OEBPS/content.opf': '<package><manifest><item id="c1" media-type="application/xhtml+xml" href="ch1.xhtml"/></manifest>' +
      '<spine><itemref idref="c1"/></spine></package>',
    'OEBPS/ch1.xhtml': '<html><body><p>INNER EPUB TEXT ' + 'z'.repeat(1000) + 'SECRET</p></body></html>'
  });
  const beforeCache = await fs.readdir(config.conversionCacheDir).catch(() => []);
  const epubZip = await zip({
    'meta.fbd': '<FictionBook/>',
    'book.epub': innerEpub
  });
  const epubZipRes = (await sample('epub.zip', epubZip, { id: 's1:999' })).result;
  assert.ok(epubZipRes);
  assert.equal(epubZipRes.ext, 'epub');
  const { map: zipMap } = await readZipMap(epubZipRes.buffer);
  const innerCh1 = zipMap.get('OEBPS/ch1.xhtml').toString('utf8');
  assert.match(innerCh1, /INNER EPUB TEXT/);
  assert.doesNotMatch(innerCh1, /SECRET/);

  // Direct Flibusta-style EPUB with FLibraryImageIndex.json must also skip conversionCacheDir writes.
  const directRes = (await sample('epub', innerEpub, { id: 's1:1000' })).result;
  assert.ok(directRes);
  const { map: directMap } = await readZipMap(directRes.buffer);
  assert.match(directMap.get('OEBPS/ch1.xhtml').toString('utf8'), /INNER EPUB TEXT/);
  const afterCache = await fs.readdir(config.conversionCacheDir).catch(() => []);
  assert.deepEqual(
    afterCache.filter(f => f.startsWith('epub-restore-')),
    beforeCache.filter(f => f.startsWith('epub-restore-'))
  );
});

test('EPUB encoding rewrite and resilience: HTML5 win1251, subfolder root, unencoded %, Windows paths, missing/oversized chapters', async t => {
  const { sample } = await createSampleHelper(t);

  const html5Ch = iconv.encode(
    '<!DOCTYPE html><html><head><meta charset="windows-1251"></head><body><p>Глава первая ' + 'д'.repeat(1000) + 'SECRET</p></body></html>',
    'win1251'
  );
  const winEpub = await zip({
    mimetype: 'application/epub+zip',
    'book/META-INF/container.xml': '<container><rootfile full-path="content.opf"/></container>',
    'book/content.opf': '<package><manifest><item id="c1" media-type="text/html" href="ch1.html"/></manifest>' +
      '<spine><itemref idref="c1"/></spine></package>',
    'book/ch1.html': html5Ch
  });
  const winRes = (await sample('epub', winEpub)).result;
  assert.ok(winRes);
  const { map: winMap } = await readZipMap(winRes.buffer);
  const winHtml = winMap.get('ch1.html').toString('utf8');
  assert.match(winHtml, /charset="utf-8"/i);
  assert.match(winHtml, /Глава первая/);
  assert.doesNotMatch(winHtml, /\uFFFD|SECRET/);

  const resilientEpub = await zip({
    mimetype: 'application/epub+zip',
    'META-INF\\container.xml': '<!-- <rootfile full-path="BAD/wrong.opf"/> --><container><rootfile full-path="./OPS/MAIN.OPF"/></container>',
    'OPS\\main.opf': '<package><manifest>' +
      '<item id="bad" media-type="application/xhtml+xml" href="missing.xhtml"/>' +
      '<item id="pct" media-type="application/xhtml+xml" href="100%_intro.xhtml?v=1#top"/>' +
      '<item id="huge" media-type="application/xhtml+xml" href="huge.xhtml"/>' +
      '<item id="ch2" media-type="application/xhtml+xml" href="Ch2.xhtml"/>' +
      '</manifest><spine>' +
      '<itemref idref="bad"/>' +
      '<itemref idref="pct"/>' +
      '<itemref idref="huge"/>' +
      '<itemref idref="ch2"/>' +
      '</spine></package>',
    'OPS\\100%_intro.xhtml': '<html><body><p>PERCENT OK</p></body></html>',
    'OPS\\huge.xhtml': '<html><body><p>' + 'H'.repeat(8 * 1024 * 1024 + 512) + '</p></body></html>',
    'OPS\\ch2.xhtml': '<html><body><p>' + 'k'.repeat(1000) + 'SECRET</p></body></html>'
  });

  const res = (await sample('epub', resilientEpub)).result;
  assert.ok(res);
  const { map: resMap } = await readZipMap(res.buffer);
  assert.match(resMap.get('OPS/100%_intro.xhtml').toString('utf8'), /<p>PERCENT OK<\/p>/);
  assert.ok(!resMap.has('OPS/huge.xhtml'));
  assert.doesNotMatch(resMap.get('OPS/Ch2.xhtml').toString('utf8'), /SECRET|HHHH/);
});

test('queued sample requests preserve each caller AsyncLocalStorage locale', async t => {
  const { sample } = await createSampleHelper(t);
  const body = 'Locale check ' + 'z'.repeat(2000);
  const locales = ['ru', 'en', 'ru', 'en', 'ru', 'en'];

  const results = await Promise.all(
    locales.map(locale => runWithLocaleLang(locale, async () => {
      const { xml } = await sample('txt', body);
      return { locale, xml };
    }))
  );

  for (const { locale, xml } of results) {
    assert.ok(xml);
    assert.match(xml, /<title><p>A &amp; B<\/p><\/title>/);
    assert.doesNotMatch(xml, /<title><p>(?:Фрагмент|Book sample)<\/p><\/title>/);
    if (locale === 'ru') {
      assert.match(xml, /<title><p>A &amp; B<\/p><\/title>\n<subtitle>\(ознакомительный фрагмент\)<\/subtitle>/);
      assert.match(xml, /Конец фрагмента/);
    } else {
      assert.match(xml, /<title><p>A &amp; B<\/p><\/title>\n<subtitle>\(sample excerpt\)<\/subtitle>/);
      assert.match(xml, /End of sample/);
    }
  }

  const untitledRu = await runWithLocaleLang('ru', async () => (await sample('txt', body, { title: '   ' })).xml);
  assert.match(untitledRu, /<book-title>Без названия<\/book-title>/);
  assert.match(untitledRu, /<title><p>Без названия<\/p><\/title>\n<subtitle>\(ознакомительный фрагмент\)<\/subtitle>/);

  const untitledEn = await runWithLocaleLang('en', async () => (await sample('txt', body, { title: '' })).xml);
  assert.match(untitledEn, /<book-title>Untitled<\/book-title>/);
  assert.match(untitledEn, /<title><p>Untitled<\/p><\/title>\n<subtitle>\(sample excerpt\)<\/subtitle>/);
});

test('size guards reject oversized inputs', async t => {
  const { sample } = await createSampleHelper(t);

  assert.equal((await sample('txt', 'a'.repeat(1000), { size: 33 * 1024 * 1024 })).result, null);
  assert.equal((await sample('fb2', '<FictionBook><body><p>' + 'a'.repeat(1000) + '</p></body></FictionBook>', { size: 33 * 1024 * 1024 })).result, null);
  assert.equal((await sample('epub', 'not-even-read', { size: 101 * 1024 * 1024 })).result, null);
});

test('EPUB exact chapter boundary, 0-char SVG cover page, and empty NCX pruning; nested FB2 footnote section', async t => {
  const { sample } = await createSampleHelper(t);

  // 100 chars in ch1 + 900 chars in ch2 = 1000 chars total -> limit = 100 (exact ch1 boundary!)
  const exactEpub = await zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfile full-path="OEBPS/content.opf"/></container>',
    'OEBPS/content.opf': `<package version="2.0" xmlns="http://www.idpf.org/2007/opf">
      <metadata><meta name="cover" content="cov"/></metadata>
      <manifest>
        <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
        <item id="cov" href="cover.png" media-type="image/png"/>
        <item id="p0" href="cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="p2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine toc="ncx">
        <itemref idref="p0"/>
        <itemref idref="p1"/>
        <itemref idref="p2"/>
      </spine>
    </package>`,
    'OEBPS/cover.png': PNG_1PX_BUF,
    'OEBPS/cover.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="cover.png"/></svg></body></html>',
    'OEBPS/ch1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'a'.repeat(100)}</p></body></html>`,
    'OEBPS/ch2.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'b'.repeat(900)}</p></body></html>`,
    'OEBPS/toc.ncx': '<ncx><navMap><navPoint id="only2"><navLabel><text>Ch2</text></navLabel><content src="ch2.xhtml"/></navPoint></navMap></ncx>'
  });
  const exactRes = (await sample('epub', exactEpub)).result;
  assert.ok(exactRes);
  const { map } = await readZipMap(exactRes.buffer);
  assert.ok(map.has('OEBPS/cover.xhtml'));
  assert.ok(map.has('OEBPS/cover.png'));
  assert.ok(map.has('OEBPS/ch1.xhtml'));
  assert.ok(!map.has('OEBPS/ch2.xhtml'));
  assert.ok(!map.has('OEBPS/toc.ncx'), 'NCX with zero kept navPoints should be omitted');
  assert.doesNotMatch(map.get('OEBPS/cover.xhtml').toString('utf8'), /inpx-sample-subtitle/, 'cover page with 0 text chars should stay clean');
  const exactCh1 = map.get('OEBPS/ch1.xhtml').toString('utf8');
  assert.match(exactCh1, /<body><p class="inpx-sample-subtitle" style="[^"]*">\((?:ознакомительный фрагмент|sample excerpt)\)<\/p>\n<p>a+<\/p>/);
  assert.match(exactCh1, /class="inpx-sample-end"/);
  assertStrictXmlBalanced(exactCh1, 'exactEpub ch1');
  assert.doesNotMatch(map.get('OEBPS/content.opf').toString('utf8'), /toc="ncx"/);

  // Nested <section> inside kept FB2 footnote must be preserved completely
  const nestedFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <body><section><p>Start<a l:href="#n1" type="note">1</a> ${'x'.repeat(500)}SECRET</p></section></body>
  <body name="notes">
    <section id="n1"><p>Outer</p><section><p>Inner nested</p></section><p>After inner</p></section>
    <section id="n2"><p>DROP_NOTE</p></section>
  </body>
</FictionBook>`;
  const { xml } = await sample('fb2', nestedFb2);
  assert.match(xml, /<section id="n1"><p>Outer<\/p><section><p>Inner nested<\/p><\/section><p>After inner<\/p><\/section>/);
  assert.doesNotMatch(xml, /DROP_NOTE|SECRET/);
});

test('EPUB XML safety regressions: meta http-equiv charset, NCX $ expansion, paired OPF tags, paired XHTML void tags', async t => {
  const { sample } = await createSampleHelper(t);

  const ch1Win = iconv.encode(
    `<?xml version="1.0" encoding="windows-1251"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="application/xhtml+xml; charset=windows-1251"/>
</head>
<body>
  <p>Глава 1<br></br>Строка 2<img src="a.png"></img></p>
</body>
</html>`,
    'win1251'
  );
  const ch2Utf8 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="application/xhtml+xml; charset=utf-8"/>
</head>
<body>
  <p>${'x'.repeat(1000)}DROPPED_BODY</p>
</body>
</html>`;

  const epub = await zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OEBPS/content.opf': `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>XML Regressions</dc:title></metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"></item>
    <item id="imgA" href="a.png" media-type="image/png"></item>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"></item>
    <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"></item>
    <item id="c3" href="ch3.xhtml" media-type="application/xhtml+xml"></item>
  </manifest>
  <spine toc="ncx">
    <itemref idref="c1"></itemref>
    <itemref idref="c2"></itemref>
    <itemref idref="c3"></itemref>
  </spine>
  <guide>
    <reference type="text" title="Start" href="ch1.xhtml"></reference>
    <reference type="notes" title="End" href="ch3.xhtml"></reference>
  </guide>
</package>`,
    'OEBPS/a.png': PNG_1PX_BUF,
    'OEBPS/ch1.xhtml': ch1Win,
    'OEBPS/ch2.xhtml': ch2Utf8,
    'OEBPS/ch3.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>' + 'y'.repeat(1000) + 'CH3_SECRET</p></body></html>',
    'OEBPS/toc.ncx': `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
  <navMap>
    <navPoint id="np-parent" playOrder="1">
      <navLabel><text>Part $&amp; $1</text></navLabel>
      <content src="ch3.xhtml"/>
      <navPoint id="np1" playOrder="2">
        <navLabel><text>Chapter 1: $300 Deal $&amp; $'</text></navLabel>
        <content src="ch1.xhtml"/>
      </navPoint>
    </navPoint>
    <navPoint id="np3" playOrder="3">
      <navLabel><text>DROPPED_SECRET_TITLE</text></navLabel>
      <content src="ch3.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`
  });

  const { result } = await sample('epub', epub);
  assert.ok(result);
  const { map } = await readZipMap(result.buffer);

  // 1. meta http-equiv charset rewritten cleanly without nested quotes
  const outCh1 = map.get('OEBPS/ch1.xhtml').toString('utf8');
  assert.ok(
    outCh1.includes('<meta http-equiv="Content-Type" content="application/xhtml+xml; charset=utf-8"/>'),
    `ch1 meta corrupted: ${outCh1}`
  );
  assert.match(outCh1, /Глава 1/);
  // 4. paired XHTML void tags normalized to self-closing XML syntax
  assert.match(outCh1, /<br\s*\/>/);
  assert.match(outCh1, /<img src="a\.png"\s*\/>/);
  assert.doesNotMatch(outCh1, /<\/br>|<\/img>/);

  const outCh2 = map.get('OEBPS/ch2.xhtml').toString('utf8');
  assert.ok(
    outCh2.includes('<meta http-equiv="Content-Type" content="application/xhtml+xml; charset=utf-8"/>'),
    `ch2 meta corrupted: ${outCh2}`
  );
  assert.doesNotMatch(outCh2, /DROPPED_BODY/);

  // 2. NCX $3 / $& / $' titles do not expand or leak dropped chapters
  const outNcx = map.get('OEBPS/toc.ncx').toString('utf8');
  assert.ok(outNcx.includes('Chapter 1: $300 Deal $&amp; $\''), `NCX $ title corrupted: ${outNcx}`);
  assert.ok(outNcx.includes('Part $&amp; $1'));
  assert.doesNotMatch(outNcx, /DROPPED_SECRET_TITLE|ch3\.xhtml/);

  // 3. Paired OPF <item>, <itemref>, <reference> normalized to self-closing XML tags
  const outOpf = map.get('OEBPS/content.opf').toString('utf8');
  assert.match(outOpf, /<item id="c1"[^>]*\/>/);
  assert.match(outOpf, /<itemref idref="c1"[^>]*\/>/);
  assert.match(outOpf, /<reference type="text"[^>]*href="ch1\.xhtml"[^>]*\/>/);
  assert.doesNotMatch(outOpf, /<item\b[^>]*[^/]>/);
  assert.doesNotMatch(outOpf, /<itemref\b[^>]*[^/]>/);
  assert.doesNotMatch(outOpf, /<reference\b[^>]*[^/]>/);
  assert.doesNotMatch(outOpf, /ch3\.xhtml|idref="c3"/);
});

test('sample subtitle renders right below title across all FB2 and EPUB opening structures in RU and EN', async t => {
  const { sample } = await createSampleHelper(t);

  // 1. FB2 with book-level <body><title>...</title><section><title>...</title>...
  const bodyTitleFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info><book-title>Война и мир</book-title><lang>ru</lang></title-info></description>
  <body>
    <title><p>Война и мир</p></title>
    <section><title><p>Глава 1</p></title><p>${'а'.repeat(1200)}SECRET</p></section>
  </body>
</FictionBook>`;
  for (const [locale, expected] of [['ru', '(ознакомительный фрагмент)'], ['en', '(sample excerpt)']]) {
    const { xml } = await runWithLocaleLang(locale, () => sample('fb2', bodyTitleFb2));
    assert.ok(xml);
    const esc = expected.replace(/[()]/g, '\\$&');
    assert.match(
      xml,
      new RegExp(`<title><p>Война и мир</p></title>\\n<section id="inpx-sample-subtitle-wrap"><subtitle id="inpx-sample-subtitle">${esc}</subtitle></section>`)
    );
    assertStrictXmlBalanced(xml, `bodyTitleFb2 ${locale}`);
  }

  // 2. FB2 with opening <section><title>...</title> and duplicate-id guard
  const sectionTitleFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <body>
    <section>
      <title><p>Prologue</p></title>
      <p id="inpx-sample-subtitle">Existing id paragraph ${'b'.repeat(1000)}SECRET</p>
    </section>
  </body>
</FictionBook>`;
  const { xml: secXml } = await runWithLocaleLang('en', () => sample('fb2', sectionTitleFb2));
  assert.match(secXml, /<title><p>Prologue<\/p><\/title>\n<subtitle>\(sample excerpt\)<\/subtitle>/);
  assertStrictXmlBalanced(secXml, 'sectionTitleFb2 dup-id');

  // 3. Title-less FB2 (<section><p>...) and epigraph-first FB2 (<body><epigraph>...)
  const titlelessSecFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <body><section><p>Начало без заголовка ${'в'.repeat(1000)}SECRET</p></section></body>
</FictionBook>`;
  const { xml: titlelessSecXml } = await runWithLocaleLang('ru', () => sample('fb2', titlelessSecFb2));
  assert.match(titlelessSecXml, /<section>\n<subtitle id="inpx-sample-subtitle">\(ознакомительный фрагмент\)<\/subtitle><p>Начало без заголовка/);
  assertStrictXmlBalanced(titlelessSecXml, 'titlelessSecFb2');

  const epigraphFirstFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <body><epigraph><p>Цитата</p></epigraph><section><p>${'г'.repeat(1000)}SECRET</p></section></body>
</FictionBook>`;
  const { xml: epigraphXml } = await runWithLocaleLang('ru', () => sample('fb2', epigraphFirstFb2));
  assert.match(epigraphXml, /<body>\n<section id="inpx-sample-subtitle-wrap"><subtitle id="inpx-sample-subtitle">\(ознакомительный фрагмент\)<\/subtitle><\/section>\n<epigraph>/);
  assertStrictXmlBalanced(epigraphXml, 'epigraphFirstFb2');

  // 4. EPUB with cover-first + <div class="title"> and with <div class="titlepage"><h1>...</h1>
  const epubDivTitle = await zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Div Title</dc:title></metadata>
      <manifest>
        <item id="cov" href="cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine><itemref idref="cov"/><itemref idref="c1"/><itemref idref="c2"/></spine>
    </package>`,
    'OEBPS/cover.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="c.png" alt=""/></body></html>',
    'OEBPS/ch1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><div class="title-block"><p>Book Heading</p></div><p>First body line.</p></body></html>',
    'OEBPS/ch2.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'x'.repeat(1200)}SECRET</p></body></html>`
  });
  for (const [locale, expected] of [['ru', '(ознакомительный фрагмент)'], ['en', '(sample excerpt)']]) {
    const { result } = await runWithLocaleLang(locale, () => sample('epub', epubDivTitle));
    assert.ok(result);
    const { map } = await readZipMap(result.buffer);
    assert.doesNotMatch(map.get('OEBPS/cover.xhtml').toString('utf8'), /inpx-sample-subtitle/);
    const ch1 = map.get('OEBPS/ch1.xhtml').toString('utf8');
    const esc = expected.replace(/[()]/g, '\\$&');
    assert.match(
      ch1,
      new RegExp(`<div class="title-block"><p>Book Heading</p></div>\\n<p class="inpx-sample-subtitle" style="[^"]*">${esc}</p><p>First body line\\.</p>`)
    );
    assertStrictXmlBalanced(ch1, `epubDivTitle ${locale}`);
  }

  const epubTitlepageH1 = await zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Titlepage H1</dc:title></metadata>
      <manifest>
        <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
    </package>`,
    'OEBPS/ch1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><div class="titlepage"><h1>Main Title</h1><p>Opening paragraph.</p></div></body></html>',
    'OEBPS/ch2.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'y'.repeat(1200)}SECRET</p></body></html>`
  });
  const { result: tpRes } = await runWithLocaleLang('en', () => sample('epub', epubTitlepageH1));
  assert.ok(tpRes);
  const { map: tpMap } = await readZipMap(tpRes.buffer);
  const tpCh1 = tpMap.get('OEBPS/ch1.xhtml').toString('utf8');
  assert.match(tpCh1, /<h1>Main Title<\/h1>\n<p class="inpx-sample-subtitle" style="[^"]*">\(sample excerpt\)<\/p><p>Opening paragraph\.<\/p>/);
  assertStrictXmlBalanced(tpCh1, 'epubTitlepageH1');
});

test('EPUB and FB2 guest samples strip <script> tags nested inside <svg>', async t => {
  const { sample } = await createSampleHelper(t);

  const svgScriptEpub = await zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>SVG Script Test</dc:title></metadata>
      <manifest>
        <item id="img" href="fig.png" media-type="image/png"/>
        <item id="js" href="evil.js" media-type="application/javascript"/>
        <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
    </package>`,
    'OEBPS/fig.png': PNG_1PX_BUF,
    'OEBPS/evil.js': Buffer.from('alert(2)'),
    'OEBPS/ch1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><body>
      <svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><script xlink:href="evil.js"/><script/><image xlink:href="fig.png"/><text>ok</text></svg>
      <p>Safe opening text.</p>
    </body></html>`,
    'OEBPS/ch2.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'x'.repeat(1200)}SECRET</p></body></html>`
  });

  const epubRes = (await sample('epub', svgScriptEpub)).result;
  assert.ok(epubRes);
  const { map } = await readZipMap(epubRes.buffer);
  const ch1 = map.get('OEBPS/ch1.xhtml').toString('utf8');
  assert.match(ch1, /<svg[^>]*><image xlink:href="fig\.png"\/><text>ok<\/text><\/svg>/);
  assert.doesNotMatch(ch1, /<script|alert\(1\)|evil\.js/i);
  assert.ok(map.has('OEBPS/fig.png'), 'legitimate SVG image asset must be preserved');
  assert.ok(!map.has('OEBPS/evil.js'), 'script asset referenced inside SVG must not be bundled');
  assertStrictXmlBalanced(ch1, 'svgScriptEpub ch1');

  const svgScriptFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <body><section><svg><script>alert(1)</script><script/><text>ok</text></svg><p>Start ${'a'.repeat(1000)}SECRET</p></section></body>
</FictionBook>`;
  const { xml: fb2Xml } = await sample('fb2', svgScriptFb2);
  assert.ok(fb2Xml);
  assert.match(fb2Xml, /<svg><text>ok<\/text><\/svg>/);
  assert.doesNotMatch(fb2Xml, /<script|alert\(1\)|SECRET/i);
  assertStrictXmlBalanced(fb2Xml, 'svgScriptFb2');
});
