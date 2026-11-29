import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipArchive } from 'archiver';

const [directory] = process.argv.slice(2);
if (!directory) throw new Error('Usage: node scripts/reader-sync-fixtures.mjs <empty-fixture-directory>');
await fs.promises.mkdir(directory, { recursive: true });

const chapters = ['First checkpoint', 'Web checkpoint', 'Android checkpoint'];
const paragraph = (index) => `This is the unique paragraph for checkpoint ${index + 1}.`;
// The chapters must span more than one screen so the reader can land on each anchor.
const content = (index) => `<p>${paragraph(index)}</p>${Array.from({ length: 60 }, (_, line) =>
  `<p>Checkpoint ${index + 1}, paragraph ${line + 2}. This filler gives the chapter enough pages for the navigation check.</p>`).join('')}`;
const fb2 = `<?xml version="1.0" encoding="UTF-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info><genre>sf</genre><author><first-name>Sync</first-name><last-name>Fixture</last-name></author>
  <book-title>Cross Device FB2</book-title><lang>en</lang></title-info></description>
  <body>${chapters.map((title, i) => `<section id="chapter-${i}"><title><p>${title}</p></title>${content(i)}</section>`).join('')}</body>
</FictionBook>`;
await fs.promises.writeFile(path.join(directory, 'Cross Device FB2.fb2'), fb2, { flag: 'wx' });

const zip = new ZipArchive();
const stream = pipeline(zip, fs.createWriteStream(path.join(directory, 'Cross Device EPUB.epub'), { flags: 'wx' }));
const add = (name, content, store = false) => zip.append(content, { name, store });
add('mimetype', 'application/epub+zip', true);
add('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
add('book.opf', `<?xml version="1.0"?><package version="3.0" unique-identifier="id" xmlns="http://www.idpf.org/2007/opf">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">reader-sync-fixture-epub</dc:identifier><dc:title>Cross Device EPUB</dc:title><dc:creator>Sync Fixture</dc:creator><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${chapters.map((_, i) => `<item id="chapter-${i}" href="chapter-${i}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest>
<spine>${chapters.map((_, i) => `<itemref idref="chapter-${i}"/>`).join('')}</spine></package>`);
const xhtml = (title, body) => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title></head><body>${body}</body></html>`;
add('nav.xhtml', xhtml('Contents', `<nav epub:type="toc"><ol>${chapters.map((title, i) => `<li><a href="chapter-${i}.xhtml">${title}</a></li>`).join('')}</ol></nav>`));
for (const [i, title] of chapters.entries()) {
  add(`chapter-${i}.xhtml`, xhtml(title, `<h1>${title}</h1>${content(i)}`));
}
await Promise.all([zip.finalize(), stream]);
