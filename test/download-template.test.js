import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import unzipper from 'unzipper';
import { initDb, db, addSource, setSetting, getSetting } from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { getBookById } from '../src/inpx.js';
import {
  renderDownloadTemplate,
  uniqueTemplateArchivePath,
  sanitizeTemplateSegment,
  normalizeDownloadFilenameTemplate,
  MAX_DOWNLOAD_TEMPLATE_SEGMENT_LENGTH
} from '../src/download-formats.js';
import { resolveDownload } from '../src/conversion.js';
import { renderAdminDeliveryCard } from '../src/templates/admin.js';

initDb();

const BOOK = {
  id: '42',
  title: 'Foundation',
  authors: 'Asimov,Isaac:Clarke,Arthur',
  series: 'Galactic Empire',
  seriesNo: '2',
  date: '1951-06-01',
  lang: 'en',
  ext: 'fb2'
};

test('renderDownloadTemplate substitutes all placeholders and author list format', () => {
  const out = renderDownloadTemplate(
    '[%Series%/][%SeriesNo% - ]%Author% - %Title% (%Year%) (%Lang%) (%Id%) %Ext%',
    BOOK
  );
  assert.equal(out, 'Galactic Empire/2 - Asimov Isaac, Clarke Arthur - Foundation (1951) (en) (42) fb2');
  assert.equal(renderDownloadTemplate('%Title%.%Ext%', BOOK, { ext: 'epub' }), 'Foundation.epub');
  assert.equal(renderDownloadTemplate('%Year%-%Title%', { title: 'No date' }), '-No date');
  assert.equal(renderDownloadTemplate('%Year%-%Title%', { title: 'X', publishYear: 2001 }), '2001-X');
});

test('renderDownloadTemplate pads SeriesNo with %SeriesNoN% digits', () => {
  assert.equal(renderDownloadTemplate('%SeriesNo2%', { seriesNo: '7' }), '07');
  assert.equal(renderDownloadTemplate('%SeriesNo3%', { seriesNo: '7' }), '007');
  assert.equal(renderDownloadTemplate('%SeriesNo4%', { seriesNo: '2.5' }), '02.5');
  assert.equal(renderDownloadTemplate('%SeriesNo2% - %Title%', { title: 'T' }), '- T');
});

test('conditional blocks vanish entirely when any field inside is empty, including nested cases', () => {
  const tpl = '[%Series%/][%SeriesNo% - ]%Title%';
  assert.equal(renderDownloadTemplate(tpl, { title: 'Dune' }), 'Dune');
  assert.equal(renderDownloadTemplate(tpl, { title: 'Dune', series: 'Saga' }), 'Saga/Dune');
  assert.equal(renderDownloadTemplate(tpl, { title: 'Dune', seriesNo: '5' }), '5 - Dune');
  assert.equal(renderDownloadTemplate(tpl, { title: 'Dune', series: 'Saga', seriesNo: '5' }), 'Saga/5 - Dune');
  assert.equal(renderDownloadTemplate('[%Series% - [%SeriesNo%]]%Title%', { title: 'T' }), 'T');
  assert.equal(renderDownloadTemplate('[%Series% - [%SeriesNo%]]%Title%', { title: 'T', series: 'S', seriesNo: '3' }), 'S - 3T');
  assert.equal(renderDownloadTemplate('[Only literal]', {}), 'Only literal');
  assert.equal(renderDownloadTemplate('[%Unknown%]%Title%', { title: 'T' }), '%Unknown%T');
});

test('path traversal, absolute paths and injected slashes are neutralized', () => {
  const traversal = renderDownloadTemplate('%Title%', { title: '../../etc/passwd' });
  assert.ok(!traversal.includes('..'));
  assert.ok(!traversal.includes('/'));
  assert.ok(!traversal.startsWith('.'));
  const mixed = renderDownloadTemplate('%Author% - %Title%', { authors: '../evil', title: '..\\..\\x' });
  assert.ok(!mixed.includes('..'));
  assert.ok(!mixed.includes('\\'));
  assert.equal(renderDownloadTemplate('/etc/%Title%', { title: 'passwd' }), 'etc/passwd');
  assert.equal(renderDownloadTemplate('../../%Title%', { title: 'safe' }), 'safe');
  const dotsOnly = renderDownloadTemplate('%Title%', { title: '../..' });
  assert.ok(dotsOnly && !dotsOnly.includes('..') && dotsOnly !== '.' && dotsOnly !== '..');
  assert.equal(renderDownloadTemplate('..\\..\\%Title%', { title: 'safe' }), 'safe');
});

test('segments are sanitized: forbidden Windows chars, controls, reserved names, length limits', () => {
  const out = renderDownloadTemplate('%Title%', { title: 'a<b>c:d"e|f?g*h\u0001i' });
  assert.ok(!/[<>:"|?*\u0000-\u001f]/.test(out));
  assert.equal(out, 'a_b_c_d_e_f_g_h i');
  assert.equal(sanitizeTemplateSegment('CON'), 'CON_');
  assert.equal(sanitizeTemplateSegment('CON.fb2'), 'CON_.fb2');
  assert.doesNotThrow(() => encodeURIComponent(sanitizeTemplateSegment('a'.repeat(115) + '📖.fb2')));
  assert.equal(sanitizeTemplateSegment('nul.txt'), 'nul_.txt');
  assert.equal(sanitizeTemplateSegment('LPT1'), 'LPT1_');
  assert.equal(sanitizeTemplateSegment('  trailing. . '), 'trailing');
  assert.equal(sanitizeTemplateSegment('..'), '');
  const long = renderDownloadTemplate('%Title%.%Ext%', { title: 'A'.repeat(400), ext: 'fb2' });
  assert.ok(long.length <= MAX_DOWNLOAD_TEMPLATE_SEGMENT_LENGTH);
  assert.ok(long.endsWith('.fb2'));
  const longFolder = renderDownloadTemplate('%Series%/%Title%', { series: 'S'.repeat(300), title: 'T' });
  assert.equal(longFolder.split('/')[0].length, MAX_DOWNLOAD_TEMPLATE_SEGMENT_LENGTH);
  assert.equal(normalizeDownloadFilenameTemplate('  %Title%  '), '%Title%');
  assert.equal(normalizeDownloadFilenameTemplate('x'.repeat(900)).length, 500);
});

test('uniqueTemplateArchivePath deduplicates collisions with (2), (3) while preserving folders/extensions', () => {
  const used = new Set();
  assert.equal(uniqueTemplateArchivePath(used, 'Shelf/Book.fb2'), 'Shelf/Book.fb2');
  assert.equal(uniqueTemplateArchivePath(used, 'Shelf/Book.fb2'), 'Shelf/Book (2).fb2');
  assert.equal(uniqueTemplateArchivePath(used, 'Shelf/Book.fb2'), 'Shelf/Book (3).fb2');
  assert.equal(uniqueTemplateArchivePath(used, 'Book.fb2'), 'Book.fb2');
  assert.equal(uniqueTemplateArchivePath(used, 'Book.fb2'), 'Book (2).fb2');
  assert.equal(uniqueTemplateArchivePath(used, 'shelf/BOOK.fb2'), 'shelf/BOOK (4).fb2');
  const occupied = new Set(['d/Book (2).fb2']);
  assert.equal(uniqueTemplateArchivePath(occupied, 'd/Book.fb2'), 'd/Book.fb2');
  assert.equal(uniqueTemplateArchivePath(occupied, 'd/Book.fb2'), 'd/Book (3).fb2');
  assert.equal(uniqueTemplateArchivePath(occupied, 'd/Book.fb2'), 'd/Book (4).fb2');
});

test('resolveDownload uses template for single fileName (last segment) and full relativePath for ZIP', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-template-'));
  const source = addSource({ name: 'Template folder', type: 'folder', path: root });
  const previous = getSetting('download_filename_template');
  try {
    const fb2 = '<?xml version="1.0"?><FictionBook><description><title-info><book-title>Original</book-title></title-info></description><body><section><p>body</p></section></body></FictionBook>';
    fs.writeFileSync(path.join(root, 'original.fb2'), fb2);
    await indexFolder(source, { incremental: false });
    const row = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    db.prepare('UPDATE books SET title = ?, authors = ?, series = ?, series_no = ?, date = ?, lang = ? WHERE id = ?')
      .run('Final Title', 'Asimov,Isaac', 'My Series', '3', '1951-01-01', 'en', row.id);
    const book = getBookById(row.id);

    setSetting('download_filename_template', '[%Series%/][%SeriesNo2% - ]%Title% - %Author%');
    const single = await resolveDownload(book, 'fb2');
    assert.equal(single.fileName, '03 - Final Title - Asimov Isaac.fb2');
    assert.equal(single.relativePath, 'My Series/03 - Final Title - Asimov Isaac.fb2');

    const zipDownload = await resolveDownload(book, 'fb2zip');
    assert.equal(zipDownload.fileName, '03 - Final Title - Asimov Isaac.fb2.zip');
    assert.equal(zipDownload.relativePath, 'My Series/03 - Final Title - Asimov Isaac.fb2.zip');
    const directory = await unzipper.Open.buffer(zipDownload.content);
    assert.equal(directory.files[0].path, '03 - Final Title - Asimov Isaac.fb2');

    setSetting('download_filename_template', '%Title%.%Ext%');
    const withExt = await resolveDownload(book, 'fb2');
    assert.equal(withExt.fileName, 'Final Title.fb2');

    setSetting('download_filename_template', '');
    const legacy = await resolveDownload(book, 'fb2');
    assert.ok(!legacy.relativePath);
    assert.ok(legacy.fileName.endsWith('.fb2'));
  } finally {
    setSetting('download_filename_template', previous || '');
    for (const table of ['book_details_cache', 'book_authors', 'book_series', 'book_genres']) {
      db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(source.id);
    }
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('admin delivery card renders the template field, placeholder hint and live preview', () => {
  const html = renderAdminDeliveryCard({ downloadFilenameTemplate: '%Title%.%Ext%', csrfToken: 'tok' });
  assert.ok(html.includes('name="download_filename_template"'));
  assert.ok(html.includes('value="%Title%.%Ext%"'));
  assert.ok(html.includes('id="download-filename-template-preview"'));
  assert.ok(html.includes('%SeriesNo2%'));
  assert.ok(html.includes('%Author%'));
  assert.ok(html.includes('initFilenameTemplatePreview'));
});
