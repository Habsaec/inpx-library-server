import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { searchOverview, searchCatalog, listAuthors, listSeries } from '../src/inpx.js';

test('language-filtered searchOverview does not poison the shared warm page and reports filtered author/series totals', async () => {
  initDb();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (9601, 'overview-lang', 'folder', '/tmp/overview-lang', 1)").run();
  for (const code of ['ru', 'en']) {
    const authorName = `langprobe,${code}author`;
    const authorDisplay = `Langprobe Author ${code.toUpperCase()}`;
    const authorId = Number(db.prepare(`
      INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
      VALUES (?, ?, ?, ?, 1)
    `).run(authorName, authorDisplay, `langprobe author ${code}`, `langprobe author ${code}`).lastInsertRowid);
    const seriesName = `langprobe series ${code}`;
    const seriesId = Number(db.prepare(`
      INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
      VALUES (?, ?, ?, ?, 1)
    `).run(seriesName, `Langprobe Series ${code.toUpperCase()}`, seriesName, seriesName).lastInsertRowid);
    const bookId = `ov-lang-${code}`;
    const title = `Langprobe ${code.toUpperCase()} Book`;
    db.prepare(`
      INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
        series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
        file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
      VALUES (?, ?, ?, '', ?, '1', ?, ?, ?, 1, ?, ?, ?, '', '', ?, 'a.zip', 100, ?, 0, 'fb2', '2026-01-01', ?, '', 4, 9601)
    `).run(bookId, title, authorDisplay, seriesName, title.toLowerCase(), `langprobe author ${code}`, seriesName,
      title.toLowerCase(), `langprobe author ${code}`, seriesName, `${bookId}.fb2`, bookId, code);
    db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)').run(bookId, authorId);
    db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run(bookId, seriesId, '1');
  }

  const filtered = searchOverview({ query: 'langprobe', langs: ['ru'] });
  assert.equal(filtered.books.total, 1);
  assert.equal(filtered.authors.total, 1, 'author total must be content-language filtered, not the unfiltered 2');
  assert.equal(filtered.series.total, 1, 'series total must be content-language filtered, not the unfiltered 2');
  const authorsRu = searchCatalog({ query: 'langprobe', field: 'authors', page: 1, pageSize: 24, lang: 'ru' });
  assert.equal(authorsRu.total, 1, 'authors list page must honor a single lang filter');
  assert.equal(authorsRu.items.length, 1);
  const seriesRu = searchCatalog({ query: 'langprobe', field: 'series', page: 1, pageSize: 24, lang: 'ru' });
  assert.equal(seriesRu.total, 1, 'series list page must honor a single lang filter');
  assert.equal(seriesRu.items.length, 1);

  await new Promise((resolve) => setImmediate(resolve));
  const unfiltered = searchCatalog({ query: 'langprobe', field: 'books', page: 1, pageSize: 24, sort: 'title' });
  assert.equal(unfiltered.total, 2, 'a language-filtered overview warmup must not leak into unfiltered search');
});

test('language-filtered author/series pages filter before LIMIT/OFFSET and report the filtered total', () => {
  initDb();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (9602, 'overview-lang-page', 'folder', '/tmp/overview-lang-page', 1)").run();
  const insertAuthor = db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)`);
  const insertSeries = db.prepare(`INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)`);
  const insertBook = db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
    series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
    file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, ?, ?, '', ?, '1', ?, '', ?, 1, ?, '', '', '', '', ?, 'a.zip', 100, ?, 0, 'fb2', '2026-01-01', ?, '', 4, 9602)`);
  db.transaction(() => {
    for (let i = 0; i < 80; i += 1) {
      const lang = i < 40 ? 'ru' : 'en';
      const token = `pagetoken${i}`;
      const authorName = `${token},author`;
      const authorDisplay = `Page Token Author ${i}`;
      const seriesName = `${token} series`;
      const authorId = Number(insertAuthor.run(authorName, authorDisplay, `${token} author`, `${token} author`).lastInsertRowid);
      const seriesId = Number(insertSeries.run(seriesName, `Page Token Series ${i}`, seriesName, seriesName).lastInsertRowid);
      const bookId = `pageprobe-${i}`;
      insertBook.run(bookId, `Pagetoken Book ${i}`, authorDisplay, seriesName, token, seriesName, token, `${bookId}.fb2`, bookId, lang);
      db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)').run(bookId, authorId);
      db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run(bookId, seriesId, '1');
    }
  })();

  const page1 = listAuthors({ query: 'pagetoken', langs: ['ru'], page: 1, pageSize: 10, sort: 'name' });
  assert.equal(page1.total, 40);
  assert.equal(page1.items.length, 10);
  const lastPage = listAuthors({ query: 'pagetoken', langs: ['ru'], page: 4, pageSize: 10, sort: 'name' });
  assert.equal(lastPage.total, 40);
  assert.equal(lastPage.items.length, 10);
  assert.equal(new Set([...page1.items, ...lastPage.items].map((a) => a.bookCount)).size, 1, 'every page row has a ru book');

  const seriesPage1 = listSeries({ query: 'pagetoken', langs: ['ru'], page: 1, pageSize: 10, sort: 'name' });
  assert.equal(seriesPage1.total, 40);
  assert.equal(seriesPage1.items.length, 10);
  const seriesLast = listSeries({ query: 'pagetoken', langs: ['ru'], page: 4, pageSize: 10, sort: 'name' });
  assert.equal(seriesLast.total, 40);
  assert.equal(seriesLast.items.length, 10);

  const overview = searchOverview({ query: 'pagetoken', langs: ['ru'] });
  assert.equal(overview.books.total, 40);
  assert.equal(overview.authors.total, 40, 'overview author total must be filtered above the 1000-row workaround');
  assert.equal(overview.series.total, 40, 'overview series total must be filtered above the 1000-row workaround');
  const authorOverview = listAuthors({ query: 'pagetoken', langs: ['ru'], sort: 'count', page: 1, pageSize: 1000, overview: true });
  assert.equal(authorOverview.total, 40, 'overview totals stay exact when fetching only one author sample');
  assert.equal(authorOverview.items.length, 1);
  const seriesOverview = listSeries({ query: 'pagetoken', langs: ['ru'], sort: 'count', nameOnly: true, page: 1, pageSize: 1000, overview: true });
  assert.equal(seriesOverview.total, 40, 'overview totals stay exact when fetching only three series samples');
  assert.equal(seriesOverview.items.length, 3);
});

test('language-filtered overview counts early initials and token-subset author branches exactly with one-row pages', () => {
  initDb();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (9603, 'overview-early', 'folder', '/tmp/overview-early', 1)").run();
  const insertAuthor = db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)`);
  const insertBook = db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
    series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
    file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, ?, ?, '', '', '', ?, '', '', 0, ?, '', '', '', '', ?, 'a.zip', 100, ?, 0, 'fb2', '2026-01-01', ?, '', 4, 9603)`);
  function addAuthorBook({ name, display, sort, search, lang, id }) {
    const authorId = Number(insertAuthor.run(name, display, sort, search).lastInsertRowid);
    insertBook.run(id, `Book ${id}`, display, sort, sort, `${id}.fb2`, id, lang);
    db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)').run(id, authorId);
  }
  addAuthorBook({
    name: 'роулинг,джоан,к.', display: 'Роулинг, Дж. К.', sort: 'роулинг джоан к',
    search: 'роулинг джоан к', lang: 'ru', id: 'overview-early-ru'
  });
  addAuthorBook({
    name: 'роулинг,джоан', display: 'Роулинг, Джоан', sort: 'роулинг джоан',
    search: 'роулинг джоан', lang: 'en', id: 'overview-early-en'
  });

  const initials = listAuthors({ query: 'Дж. К. Роулинг', langs: ['ru'], page: 1, pageSize: 1, sort: 'count', overview: true });
  assert.equal(initials.total, 1, 'initials branch reports the language-filtered total even with a one-row page');
  assert.equal(initials.items.length, 1);
  assert.equal(initials.items[0].bookCount, 1);

  const subset = listAuthors({ query: 'роулинг джоан', langs: ['ru'], page: 1, pageSize: 1, sort: 'count', overview: true });
  assert.equal(subset.total, 1, 'token-subset branch reports the language-filtered total even with a one-row page');
  assert.equal(subset.items.length, 1);
  assert.equal(subset.items[0].bookCount, 1);
});

test('language-filtered overview keeps the series preferredField hint when the prefix match is beyond the top 3', () => {
  initDb();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (9604, 'overview-hint', 'folder', '/tmp/overview-hint', 1)").run();
  const names = [
    ['the star wars saga', 5], ['the star wars chronicles', 4], ['the star wars encyclopedia', 3],
    ['star wars', 2], ['star wars legends', 2]
  ];
  const insertSeries = db.prepare(`INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, ?)`);
  const insertBook = db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
    series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
    file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, ?, '', '', ?, '1', ?, '', ?, 1, ?, '', ?, '', '', ?, 'a.zip', 100, ?, 0, 'fb2', '2026-01-01', 'ru', '', 4, 9604)`);
  let n = 0;
  for (const [name, count] of names) {
    const seriesId = Number(insertSeries.run(name, name, name, name, count).lastInsertRowid);
    for (let i = 0; i < count; i += 1) {
      const id = `overview-hint-${n++}`;
      insertBook.run(id, `Hint Book ${n}`, name, name, name, name, name, `${id}.fb2`, id);
      db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run(id, seriesId, '1');
    }
  }
  const overview = searchOverview({ query: 'star wars', langs: ['ru'] });
  assert.equal(overview.books.total, 16);
  assert.equal(overview.authors.total, 0);
  assert.equal(overview.series.total, 5);
  assert.equal(overview.preferredField, 'series', 'the wider hint sample still finds the exact series at rank 4');
});
