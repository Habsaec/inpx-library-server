import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { db, initDb } from '../src/db.js';
import {
  computeCoverTone, setCoverTone, getCoverTones, attachCoverTones, deleteCoverTone, hasCoverTone,
  scheduleCoverTone, clearCoverToneMissing, deleteCoverTones
} from '../src/services/cover-tones.js';
import { renderCover, coverToneStyle } from '../src/templates/shared.js';

async function sampleCover() {
  /* mostly deep red with a light band: the dominant color must be the red */
  return sharp({ create: { width: 220, height: 320, channels: 3, background: { r: 150, g: 20, b: 30 } } })
    .composite([{ input: { create: { width: 220, height: 60, channels: 3, background: { r: 240, g: 230, b: 210 } } }, top: 20, left: 0 }])
    .webp({ quality: 62 })
    .toBuffer();
}

test('computeCoverTone: dominant color and a small WebP placeholder', async () => {
  const tone = await computeCoverTone(await sampleCover());
  assert.match(tone.color, /^#[0-9a-f]{6}$/);
  const r = parseInt(tone.color.slice(1, 3), 16);
  const g = parseInt(tone.color.slice(3, 5), 16);
  assert.ok(r > 100 && g < 80, `dominant is the red: ${tone.color}`);
  assert.match(tone.lqip, /^data:image\/webp;base64,/);
  assert.ok(tone.lqip.length < 400, `placeholder stays tiny: ${tone.lqip.length} chars`);
  assert.equal(await computeCoverTone(Buffer.from('not an image')), null);
});

test('stored tones ride on book payloads and cover markup; invalidation drops them', async () => {
  const id = 'tone-test-book';
  initDb();
  db.pragma('foreign_keys = OFF'); // no source row needed for this fixture
  db.prepare(`
    INSERT OR IGNORE INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'T', 'A', '', '', '', 't', 'a', '', 0, 't', 'a', '', '', '', 'f.fb2', 'a.zip', 1, ?, 0, 'fb2', '', 'ru', '', 0, 1)
  `).run(id, id);
  db.pragma('foreign_keys = ON');
  const tone = await computeCoverTone(await sampleCover());
  setCoverTone(id, tone.color, tone.lqip);
  assert.equal(hasCoverTone(id), true);
  assert.equal(getCoverTones([id, 'missing']).size, 1);

  const books = [{ id, title: 'T', authors: 'A' }, { id: 'missing', title: 'M', authors: 'B' }];
  attachCoverTones(books);
  assert.equal(books[0].coverColor, tone.color);
  assert.equal(books[0].coverLqip, tone.lqip);
  assert.equal(books[1].coverColor, undefined);

  const html = renderCover(books[0]);
  assert.match(html, /--cover-tone:#[0-9a-f]{6}/);
  assert.ok(html.includes('cover-fallback'), 'the leather fallback is the loading placeholder');
  assert.doesNotMatch(html, /cover-lqip/);
  assert.doesNotMatch(renderCover(books[1]), /--cover-tone|cover-lqip/);
  assert.equal(coverToneStyle({ coverColor: 'red;}' }), '');

  setCoverTone(id, 'not-a-color');
  assert.equal(getCoverTones([id]).get(id).color, tone.color, 'invalid color ignored');
  deleteCoverTone(id);
  assert.equal(hasCoverTone(id), false);
  db.prepare('DELETE FROM books WHERE id = ?').run(id);
});

test('author cover fan: books with a known tone first, at most five, safe styles only', async () => {
  const { renderAuthorCoverFan } = await import('../src/templates/library.js');
  assert.equal(renderAuthorCoverFan([]), '');
  const books = Array.from({ length: 8 }, (_, i) => ({ id: `fan-${i}`, title: `B${i}` }));
  books[6].coverColor = '#336699';
  books[7].coverColor = 'red;}';
  const html = renderAuthorCoverFan(books);
  assert.equal((html.match(/author-cover-fan-item/g) || []).length, 5);
  assert.ok(html.indexOf('fan-6') < html.indexOf('fan-0'), 'the book with a tone leads');
  assert.match(html, /background-color:#336699/);
  assert.doesNotMatch(html, /red;\}/);
});

test('API tone hook also covers the author grouped shape', async () => {
  const { attachCoverTonesToBody } = await import('../src/services/cover-tones.js');
  const body = { series: [{ name: 's', books: [{ id: 'x1', title: 'a' }] }], standaloneBooks: [{ id: 'x2', title: 'b' }] };
  assert.doesNotThrow(() => attachCoverTonesToBody(body));
  assert.doesNotThrow(() => attachCoverTonesToBody(null));
  assert.doesNotThrow(() => attachCoverTonesToBody({ items: 'nope' }));
});

test('a transient cached-thumb miss is cleared when fresh thumb bytes arrive', async () => {
  const id = 'tone-cold-thumb-book';
  initDb();
  db.pragma('foreign_keys = OFF');
  db.prepare(`
    INSERT OR IGNORE INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'Cold Thumb', 'A', '', '', '', 'cold thumb', 'a', '', 0, 'cold thumb', 'a', '', '', '', 'cold.fb2', 'a.zip', 1, ?, 0, 'fb2', '', 'ru', '', 0, 1)
  `).run(id, id);
  db.pragma('foreign_keys = ON');
  const slots = { acquire: async () => {}, release: () => {} };
  const cover = await sampleCover();
  let calls = 0;
  try {
    scheduleCoverTone(id, async () => { calls += 1; return null; }, slots, { skipDbCheck: true });
    for (let i = 0; i < 100 && calls < 1; i += 1) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30)); // let drain record the miss
    assert.equal(calls, 1);

    scheduleCoverTone(id, async () => { calls += 1; return cover; }, slots, { skipDbCheck: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls, 1, 'negative cache still blocks the retry until it is cleared');

    clearCoverToneMissing(id);
    scheduleCoverTone(id, async () => { calls += 1; return cover; }, slots, { skipDbCheck: true });
    for (let i = 0; i < 100 && !getCoverTones([id]).has(id); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 2, 'fresh thumb bytes schedule the tone despite the earlier disk miss');
    assert.ok(getCoverTones([id]).get(id)?.color, 'a cover_tones row is created');
  } finally {
    deleteCoverTone(id);
    db.prepare('DELETE FROM books WHERE id = ?').run(id);
  }
});

test('scheduleCoverTone accepts NUL-scoped INPX ids but still rejects other control characters', async () => {
  initDb();
  const id = '28:101\u0000main.inp\u0000book\u0000fb2';
  db.pragma('foreign_keys = OFF');
  db.prepare(`
    INSERT OR IGNORE INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'NUL Scoped', 'A', '', '', '', 'nul scoped', 'a', '', 0, 'nul scoped', 'a', '', '', '',
      'nul.fb2', 'main.inp', 1, ?, 0, 'fb2', '', 'ru', '', 0, 1)
  `).run(id, id);
  db.pragma('foreign_keys = ON');
  const slots = { acquire: async () => {}, release: () => {} };
  let calls = 0;
  try {
    scheduleCoverTone(id, async () => {
      calls += 1;
      return sampleCover();
    }, slots, { skipDbCheck: true });
    for (let i = 0; i < 200 && !getCoverTones([id]).has(id); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 1, 'NUL-separated collision-scoped id was queued');
    const tone = getCoverTones([id]).get(id);
    assert.match(tone?.color || '', /^#[0-9a-f]{6}$/, 'tone was stored for the NUL id');
    assert.ok(db.prepare('SELECT 1 FROM cover_tones WHERE book_id = ?').get(id), 'parameterized DB lookup finds the NUL id');

    let badCalls = 0;
    scheduleCoverTone('tone-bad\u0001id', async () => { badCalls += 1; return sampleCover(); }, slots, { skipDbCheck: true });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(badCalls, 0, 'other C0 control characters remain rejected');
    assert.equal(getCoverTones(['tone-bad\u0001id']).size, 0);
  } finally {
    deleteCoverTone(id);
    db.prepare('DELETE FROM books WHERE id = ?').run(id);
  }
});

test('cover-tone invalidation cancels a running and a queued job so they cannot restore the old tone', async () => {
  initDb();
  const runningId = 'tone-invalidated-running';
  const queuedId = 'tone-invalidated-queued';
  const insert = db.prepare(`
    INSERT OR IGNORE INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'A', '', '', '', ?, 'a', '', 0, ?, 'a', '', '', '', 'f.fb2', 'a.zip', 1, ?, 0, 'fb2', '', 'ru', '', 0, 1)
  `);
  db.pragma('foreign_keys = OFF');
  insert.run(runningId, 'Invalidated Running', 'invalidated running', 'invalidated running', runningId);
  insert.run(queuedId, 'Invalidated Queued', 'invalidated queued', 'invalidated queued', queuedId);
  db.pragma('foreign_keys = ON');
  const slots = { acquire: async () => {}, release: () => {} };
  const cover = await sampleCover();
  let markStarted;
  let releaseLoad;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const blockedLoad = new Promise((resolve) => { releaseLoad = resolve; });
  try {
    scheduleCoverTone(runningId, async () => {
      markStarted();
      return blockedLoad;
    }, slots, { skipDbCheck: true });
    for (let i = 0; i < 100; i += 1) {
      const ready = await Promise.race([started.then(() => true), new Promise((r) => setTimeout(() => r(false), 5))]);
      if (ready) break;
    }
    // Queue a second job behind the blocked one, then invalidate both (as a reindex does).
    scheduleCoverTone(queuedId, async () => cover, slots, { skipDbCheck: true });
    deleteCoverTones([runningId, queuedId]);
    releaseLoad(cover);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(getCoverTones([runningId, queuedId]).size, 0, 'neither the old running nor the queued cover tone may be restored');
  } finally {
    releaseLoad(null);
    deleteCoverTones([runningId, queuedId]);
    db.prepare('DELETE FROM books WHERE id IN (?, ?)').run(runningId, queuedId);
  }
});
