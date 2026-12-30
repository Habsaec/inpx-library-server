import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import iconv from 'iconv-lite';
import { initDb, db } from '../src/db.js';
import { resolveDownload, resolveDownloadStream } from '../src/conversion.js';
import { getBookById, updateBookMetadata } from '../src/inpx.js';
import { readBookBuffer } from '../src/fb2.js';
import { zipBuffers } from '../src/utils/zip-buffers.js';
import { readZipEntryFromBuffer, readArchiveEntryBuffer } from '../src/archives.js';
import { getSevenZipBinary } from '../src/seven-zip.js';
import { recoverBookFileSwaps, editBookFile, startBookWrite, bookWriteStatus } from '../src/services/book-file-edit.js';
import { makeEditedBook } from '../src/services/book-edit-worker.js';
import { getSharp } from '../src/services/sharp-loader.js';

const fields = { title: 'Книга & <текст>', authors: 'Иванов,Иван:Петров', genres: 'sf:detective',
  workTitles: ['Рассказ'], series: ['Серия','Цикл'], seriesNo: ['3','7'], lang: 'ru', date: '2021', keywords: 'мир', libRate: '4' };
const body = '<body><section><p>Текст &amp; ещё</p></section></body>';
const fb = '<FictionBook><description><title-info><book-title>Source</book-title></title-info></description>' + body + '</FictionBook>';
const fb2 = Buffer.from(fb);
const zip = files => zipBuffers(Object.entries(files).map(([name,data]) => ({ name, data: Buffer.from(data) })));
const chapter = '<p>Глава 1</p>';
const epub = version => zip({
  mimetype: 'application/epub+zip',
  'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
  'OPS/book.opf': '<package xmlns="http://www.idpf.org/2007/opf" version="' + version + '"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Source</dc:title><dc:identifier>id</dc:identifier></metadata><manifest><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>',
  'OPS/c.xhtml': chapter
});

test('FB2 preserves old encodings, body, escaped titles and one embedded cover on repeated edits', async () => {
  const sharp = await getSharp();
  const cover = sharp && await sharp({ create: {width: 3, height: 5, channels: 3, background: 'red'} }).png().toBuffer();
  let bytes = iconv.encode('<?xml version="1.0" encoding="windows-1251"?>' + fb, 'win1251');
  for (let i = 0; i < 2; i++) bytes = await makeEditedBook(bytes, 'fb2', { ...fields, cover });
  const result = iconv.decode(bytes, 'win1251');
  assert.ok(result.includes(body));
  assert.match(result, /Книга &amp; &lt;текст&gt;/);
  assert.match(result, /<sequence name="Цикл" number="7"/);
  assert.match(result, /custom-info info-type="inpx:work">Рассказ/);
  if (cover) assert.equal(result.split('id="inpx-editor-cover.jpg"').length, 2);
  await assert.rejects(makeEditedBook(fb2.subarray(0,-8), 'fb2', fields));
});

for (const version of ['2.0','3.0']) test('EPUB ' + version + ' edits preserve spine, identifier, chapter and cover', async () => {
  const sharp = await getSharp();
  const cover = sharp && await sharp({ create: {width: 3, height: 5, channels: 3, background: 'blue'} }).png().toBuffer();
  let bytes = await epub(version);
  for (let i = 0; i < 2; i++) bytes = await makeEditedBook(bytes, 'epub', { ...fields, cover });
  assert.equal(bytes.readUInt16LE(8), 0);
  assert.equal(bytes.subarray(30,38).toString(), 'mimetype');
  assert.equal((await readZipEntryFromBuffer(bytes, 'OPS/c.xhtml')).toString(), chapter);
  const opf = (await readZipEntryFromBuffer(bytes, 'OPS/book.opf')).toString();
  assert.match(opf, /dc:identifier>id/);
  assert.match(opf, /itemref idref="c"/);
  assert.match(opf, /Книга &amp; &lt;текст&gt;/);
  assert.match(opf, /Рассказ/);
  assert.doesNotMatch(opf, /Source/);
  if (cover) assert.equal((await readZipEntryFromBuffer(bytes, 'OPS/inpx-cover.jpg')).readUInt16BE(), 0xffd8);
});

test('INPX direct ZIP, solid 7z and nested ZIP edits preserve neighbours without leaving extra files', async t => {
  initDb();
  const dir = await fs.mkdtemp(path.resolve('.test-archive-edit-'));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  db.prepare("INSERT INTO sources(id,name,type,path,enabled) VALUES(788,'edit','inpx',?,1)").run(path.join(dir,'library.inpx'));
  for (const [name,member,original,ext] of [
    ['books.zip','книги/123.fb2',fb2,'fb2'],
    ['separate.7z','123.fb2',fb2,'fb2'],
    ['set.7z','123.epub',await epub('3.0'),'epub'],
    ['range.zip','123.zip',await zip({'single.fb2':fb2}),'fb2']
  ]) {
    const file = path.join(dir,name);
    if (name.endsWith('.7z')) {
      await fs.writeFile(path.join(dir,member), original);
      await fs.writeFile(path.join(dir,'other.fb2'), fb2);
      execFileSync(getSevenZipBinary(), ['a', name === 'separate.7z' ? '-ms=off' : '-ms=on', name, member, 'other.fb2'], {cwd:dir, windowsHide:true});
    } else await fs.writeFile(file, await zip({ [member]: original, 'other.fb2': fb2 }));
    const id = '788:123\0' + name + '\0' + '123\0' + ext;
    db.prepare("INSERT INTO books(id,title,file_name,archive_name,ext,source_id,deleted) VALUES(?,'Old','123',?,?,788,0)").run(id,name,ext);
    const book = getBookById(id);
    assert.equal(book.id, id);
    const before = await fs.readFile(file);
    const copy = await editBookFile(book, fields, false);
    assert.ok(copy.length);
    assert.deepEqual(await fs.readFile(file), before);
    assert.equal(getBookById(id).title, 'Old');
    assert.ok(updateBookMetadata(id, { ...fields, title: 'Только каталог' }));
    const download = await resolveDownloadStream(book, ext);
    try {
      assert.equal(download.streamed, false);
      const xml = ext === 'fb2' ? download.content : await readZipEntryFromBuffer(download.content, 'OPS/book.opf');
      assert.match(xml.toString(), /Только каталог/);
      assert.match(xml.toString(), /Рассказ/);
      assert.match(xml.toString(), /Цикл/);
    } finally { download.release(); }
    assert.deepEqual(await fs.readFile(file), before);
    if (name === 'books.zip') {
      const wrapped = await resolveDownload(book, 'fb2zip');
      assert.equal(wrapped.format, 'fb2zip');
      const inside = await readZipEntryFromBuffer(wrapped.content, wrapped.fileName.slice(0, -4));
      assert.match(inside.toString(), /Только каталог/);
      const link = path.join(dir,'linked.zip');
      await fs.link(file,link);
      await assert.rejects(editBookFile(book, fields, true));
      await fs.unlink(link);
      assert.deepEqual(await fs.readFile(file), before);
    }
    const entries = await fs.readdir(dir);
    const stages = [];
    const writing = editBookFile(book, fields, true, stage => stages.push(stage));
    const retry = editBookFile(book, structuredClone(fields), true);
    await assert.rejects(editBookFile(book, { ...fields, title: 'Conflicting' }, true), { code: 'EDIT_IN_PROGRESS' });
    await Promise.all([writing, retry]);
    assert.ok(stages.includes('checking'));
    assert.equal(stages.at(-1), 'saving');
    assert.equal(retry, writing, 'identical retries share the pending archive write');
    assert.deepEqual((await fs.readdir(dir)).sort(), entries.sort());
    assert.deepEqual(await readArchiveEntryBuffer(file,'other.fb2'), fb2);
    assert.equal(getBookById(id).title, fields.title);
    if (name === 'books.zip') assert.match((await readArchiveEntryBuffer(file, member)).toString(), /Книга/);
    const changed = await readBookBuffer(book);
    const xml = ext === 'fb2' ? changed : await readZipEntryFromBuffer(changed, 'OPS/book.opf');
    assert.match(xml.toString(), /Книга &amp; &lt;текст&gt;/);
    if (name === 'books.zip') {
      // A deferred FK fails COMMIT after the real archive rename has succeeded.
      db.exec(`CREATE TABLE swap_parent (id INTEGER PRIMARY KEY);
        CREATE TABLE swap_fail (id INTEGER REFERENCES swap_parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER reject_swap AFTER UPDATE OF size ON books
          BEGIN INSERT INTO swap_fail VALUES (1); END;`);
      await assert.rejects(editBookFile(book, { ...fields, title: 'After crash' }, true), /FOREIGN KEY/);
      db.exec('DROP TRIGGER reject_swap');
      assert.equal(getBookById(id).title, fields.title);
      assert.match((await readArchiveEntryBuffer(file, member)).toString(), /After crash/);
      assert.equal(await recoverBookFileSwaps(), 1);
      assert.equal(getBookById(id).title, 'After crash');
      assert.equal(await recoverBookFileSwaps(), 0);

      // Kill a separate writer between rename and COMMIT, without running finally.
      const crash = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { initDb } from './src/db.js';
        import { getBookById } from './src/inpx.js';
        import { editBookFile } from './src/services/book-file-edit.js';
        initDb();
        const rename = fs.renameSync;
        fs.renameSync = (src, dest) => {
          rename(src, dest);
          if (dest === ${JSON.stringify(file)}) process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();
        await editBookFile(getBookById(${JSON.stringify(id)}), ${JSON.stringify({ ...fields, title: 'Killed' })}, true);
      `], { windowsHide: true, timeout: 30000, encoding: 'utf8' });
      assert.ifError(crash.error);
      assert.notEqual(crash.status, 0);
      assert.equal(getBookById(id).title, 'After crash');
      assert.match((await readArchiveEntryBuffer(file, member)).toString(), /Killed/, crash.stderr);
      assert.equal(await recoverBookFileSwaps(), 1);
      assert.equal(getBookById(id).title, 'Killed');
      assert.deepEqual(await readArchiveEntryBuffer(file, 'other.fb2'), fb2);
    }
    if (name === 'separate.7z') {
      const titleBefore = getBookById(id).title;
      const job = startBookWrite(book, { ...fields, title: 'Snapshot' }, 'editor');
      // Stage 4: DB metadata is NOT mutated before file staging & swap succeed (no DB-before-disk divergence).
      assert.equal(getBookById(id).title, titleBefore);
      assert.equal(bookWriteStatus('editor', { id: job.id }).done, false);
      assert.equal(bookWriteStatus('someone-else', { id: job.id }), null);
      assert.throws(() => startBookWrite(book, fields, 'editor'), { code: 'EDIT_IN_PROGRESS' });
      await job.task;
      assert.equal(bookWriteStatus('editor', { bookId: id }).stage, 'written');
      assert.equal(getBookById(id).title, 'Snapshot');
      assert.match((await readBookBuffer(book)).toString(), /Snapshot/);
      const conflict = startBookWrite(book, { ...fields, title: 'Queued' }, 'editor');
      updateBookMetadata(id, { ...fields, title: 'Newer catalog edit' });
      await assert.rejects(conflict.task, /Book changed/);
      assert.equal(getBookById(id).title, 'Newer catalog edit');
      assert.match((await readBookBuffer(book)).toString(), /Snapshot/);
      updateBookMetadata(id, { ...fields, title: 'Snapshot' });
      const stale = startBookWrite(book, { ...fields, title: 'Interrupted' }, 'editor');
      db.prepare('UPDATE book_file_writes SET touched = ? WHERE id = ?').run(Date.now() - 180000, stale.id);
      await assert.rejects(stale.task);
      assert.equal(bookWriteStatus('editor', { id: stale.id }).stage, 'disconnected');
      // Interrupted write never diverges DB from the file on disk.
      assert.equal(getBookById(id).title, 'Snapshot');
      assert.match((await readBookBuffer(book)).toString(), /Snapshot/);
      assert.deepEqual(await readArchiveEntryBuffer(file, 'other.fb2'), fb2);
    }
  }
});
