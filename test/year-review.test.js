import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, initDb, getUserYearReview } from '../src/db.js';
import { renderYearReviewBody } from '../src/templates/library/profile.js';

function insertBook(id, title, authors) {
  db.prepare(`
    INSERT OR IGNORE INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, '', '', '', ?, ?, '', 0, ?, ?, '', '', '', ?, 'a.zip', 1, ?, 0, 'fb2', '', 'ru', '', 0, 77)
  `).run(id, title, authors, title.toLowerCase(), authors.toLowerCase(), title.toLowerCase(), authors.toLowerCase(), `${id}.fb2`, id);
}

test('year review: totals, months, first / last, favourite, other years', () => {
  initDb();
  db.prepare("INSERT OR IGNORE INTO sources (id, name, type, path, enabled) VALUES (77, 'year-src', 'folder', '/year', 1)").run();
  db.pragma('foreign_keys = OFF');
  for (const [id, title] of [['yr-1', 'Alpha'], ['yr-2', 'Beta'], ['yr-3', 'Gamma'], ['yr-old', 'Old']]) insertBook(id, title, 'Author');
  db.pragma('foreign_keys = ON');
  db.prepare("INSERT OR IGNORE INTO users (username, password_hash) VALUES ('yr-user', 'x')").run();
  const read = db.prepare('INSERT OR REPLACE INTO read_books (username, book_id, created_at) VALUES (?, ?, ?)');
  read.run('yr-user', 'yr-1', '2025-02-10 10:00:00');
  read.run('yr-user', 'yr-2', '2025-02-20 10:00:00');
  read.run('yr-user', 'yr-3', '2025-07-01 10:00:00');
  read.run('yr-user', 'yr-old', '2023-05-01 10:00:00');
  db.prepare('INSERT OR REPLACE INTO book_ratings (username, book_id, rating) VALUES (?, ?, ?)').run('yr-user', 'yr-2', 5);

  db.exec("UPDATE books SET series = 'Cycle', series_no = CASE id WHEN 'yr-1' THEN '10' ELSE '2' END WHERE id IN ('yr-1','yr-2')");
  const r = getUserYearReview('yr-user', 2025);
  const groups = renderYearReviewBody(r).split('<section class="read-year"')[1].split('</section>')[0];
  assert.equal((groups.match(/<details class="read-group">/g) || []).length, 2);
  assert.ok(groups.includes('Cycle') && groups.includes('Beta') && groups.indexOf('Beta') < groups.indexOf('Alpha'));
  assert.equal((groups.match(/class="read-year-book"/g) || []).length, 3);
  assert.equal(r.total, 3);
  assert.equal(r.byMonth[1], 2);
  assert.equal(r.byMonth[6], 1);
  assert.equal(r.busiestMonth, 2);
  assert.equal(r.first.title, 'Alpha');
  assert.equal(r.last.title, 'Gamma');
  assert.equal(r.favorite.title, 'Beta');
  assert.equal(r.averageRating, 5);
  assert.deepEqual(r.years, [2025, 2023]);
  assert.equal(r.covers.length, 3);

  const all = getUserYearReview('yr-user', 'all');
  assert.equal(all.allTime, true);
  assert.equal(all.year, 'all');
  assert.equal(all.total, 4);
  assert.equal(all.byMonth, null);
  assert.deepEqual(all.byYear, [{ year: 2023, count: 1 }, { year: 2025, count: 3 }]);
  assert.equal(all.busiestYear, 2025);
  assert.equal(all.first.title, 'Old');
  assert.equal(all.goal, 0);

  const empty = getUserYearReview('yr-user', 2024);
  assert.equal(empty.total, 0);
  assert.equal(empty.first, null);
  assert.equal(empty.busiestMonth, null);
});

test('sent history keeps unavailable books as text instead of a dead book link', () => {
  initDb();
  db.prepare("INSERT OR IGNORE INTO sources (id, name, type, path, enabled) VALUES (77, 'year-src', 'folder', '/year', 1)").run();
  insertBook('yr-sent-book', 'Sent Away', 'Author');
  db.prepare("INSERT OR IGNORE INTO users (username, password_hash) VALUES ('yr-sent-user', 'x')").run();
  db.prepare(`
    INSERT OR REPLACE INTO ereader_sends (username, book_id, year, title, authors, series, format, sent_at)
    VALUES ('yr-sent-user', 'yr-sent-book', '2025', 'Sent Away', 'Author', '', 'epub2', '2025-05-01T10:00:00Z')
  `).run();

  const present = getUserYearReview('yr-sent-user', 'all');
  assert.equal(present.sent.items[0].available, 1);
  assert.equal(present.sent.items[0].format, 'epub2', 'delivery format stays separate from the source extension');
  assert.equal(present.sent.items[0].ext, 'fb2');
  assert.match(renderYearReviewBody(present), /href="\/book\/yr-sent-book"/);

  db.prepare("DELETE FROM books WHERE id = 'yr-sent-book'").run();
  const gone = getUserYearReview('yr-sent-user', 'all');
  assert.equal(gone.sent.count, 1);
  assert.equal(gone.sent.items[0].available, 0);
  const html = renderYearReviewBody(gone);
  assert.match(html, /<span>Sent Away<\/span>/);
  assert.doesNotMatch(html, /href="\/book\/yr-sent-book"/);
});

test('downloaded dates stored as SQLite UTC render in the local calendar date', async () => {
  initDb();
  db.prepare("INSERT OR IGNORE INTO sources (id, name, type, path, enabled) VALUES (77, 'year-src', 'folder', '/year', 1)").run();
  insertBook('yr-dl-utc-book', 'Downloaded UTC', 'Author');
  db.prepare("INSERT OR IGNORE INTO users (username, password_hash) VALUES ('yr-dl-utc-user', 'x')").run();
  db.prepare('INSERT OR REPLACE INTO user_downloads(username, book_id, downloaded_at) VALUES(?, ?, ?)')
    .run('yr-dl-utc-user', 'yr-dl-utc-book', '2025-12-31 22:30:00');
  const previousTz = process.env.TZ;
  process.env.TZ = 'Europe/Minsk';
  try {
    const review = getUserYearReview('yr-dl-utc-user', 'all');
    assert.equal(review.downloaded.items[0].downloadedAt, '2025-12-31 22:30:00');
    const { getLocale } = await import('../src/i18n.js');
    const expected = new Date('2025-12-31T22:30:00Z').toLocaleDateString(getLocale());
    const html = renderYearReviewBody(review);
    assert.ok(html.includes(expected), 'UTC SQLite timestamp must be parsed as UTC, not local');
  } finally {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  }
});
