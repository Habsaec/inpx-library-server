import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db, createUser } from '../src/db.js';
import { registerLiteRoutes } from '../src/routes/lite.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertBook(id, {
  title,
  titleSort = title.toLowerCase(),
  authors = 'Тестовый Автор',
  authorSort = 'тестовый автор',
  authorsSearch = 'тестовый автор',
  genres = '',
  genresSearch = '',
  ext = 'fb2',
  lang = 'ru',
  date = '2025-01-01',
  createdAt = '2020-01-01 00:00:00',
  series = '',
  seriesNo = ''
} = {}) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, ?, '', ?, '', ?, '', 1, ?, 0, ?, ?, ?, '', 0, 1, ?)
  `).run(
    id, title, authors, genres, series, seriesNo, titleSort, authorSort, titleSort,
    authorsSearch, genresSearch, `${id}.${ext}`, id, ext, date, lang, createdAt
  );
}

function bookIdsFromHtml(html) {
  return [...html.matchAll(/class="lite-book-row"[^>]*href="\/lite\/book\/([^"]+)"/g)]
    .map((match) => decodeURIComponent(match[1]));
}

test('lite catalog, recent, facets and author pages share grouped post-cache personalization', async (t) => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  db.exec("DELETE FROM ereader_sends");

  const genreIds = new Map();
  for (const name of ['facettest', 'langgenre']) {
    const id = db.prepare('INSERT INTO genres_catalog (name, display_name, book_count) VALUES (?, ?, 4)')
      .run(name, name).lastInsertRowid;
    genreIds.set(name, id);
  }
  const linkGenre = (bookId, genre) => {
    db.prepare('INSERT INTO book_genres (book_id, genre_id) VALUES (?, ?)').run(bookId, genreIds.get(genre));
  };

  // Text-search membership fixture: the fb2 edition matches "detective", the
  // epub edition matches only "romance". The second work matches with both
  // editions, so download_format may choose its epub edition.
  const firstWork = {
    title: 'Литейный детектив', titleSort: 'литейный детектив',
    authors: 'Детективный Автор', authorSort: 'детективный автор', authorsSearch: 'детективный автор'
  };
  insertBook('lite-search-fb2', { ...firstWork, genres: 'detective', genresSearch: 'detective', ext: 'fb2' });
  insertBook('lite-search-epub', { ...firstWork, genres: 'romance', genresSearch: 'romance', ext: 'epub' });
  const bothWork = {
    title: 'Вторая детективная', titleSort: 'вторая детективная',
    authors: 'Второй Автор', authorSort: 'второй автор', authorsSearch: 'второй автор'
  };
  insertBook('lite-both-fb2', { ...bothWork, genres: 'detective', genresSearch: 'detective', ext: 'fb2' });
  insertBook('lite-both-epub', { ...bothWork, genres: 'detective', genresSearch: 'detective', ext: 'epub' });

  // Genre facet fixture (two editions of one work).
  const facetWork = {
    title: 'Гранёный том', titleSort: 'гранёный том',
    authors: 'Фасетный Автор', authorSort: 'фасетный автор', authorsSearch: 'фасетный автор'
  };
  insertBook('lite-facet-fb2', { ...facetWork, ext: 'fb2' });
  insertBook('lite-facet-epub', { ...facetWork, ext: 'epub' });
  linkGenre('lite-facet-fb2', 'facettest');
  linkGenre('lite-facet-epub', 'facettest');

  // Effective-language fixture: same work in ru and en.
  const langWork = {
    title: 'Языковая работа', titleSort: 'языковая работа',
    authors: 'Языковой Автор', authorSort: 'языковой автор', authorsSearch: 'языковой автор'
  };
  insertBook('lite-lang-ru', { ...langWork, lang: 'ru', ext: 'fb2' });
  insertBook('lite-lang-en', { ...langWork, lang: 'en', ext: 'fb2' });
  linkGenre('lite-lang-ru', 'langgenre');
  linkGenre('lite-lang-en', 'langgenre');

  // Author facet fixture: standalone work with two editions.
  const authorName = 'фасетный автор';
  const authorId = db.prepare(`
    INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, 'Фасетный Автор', ?, ?, 2)
  `).run(authorName, authorName, authorName).lastInsertRowid;
  const authorWork = {
    title: 'Авторская работа', titleSort: 'авторская работа',
    authors: 'Фасетный Автор', authorSort: 'фасетный автор', authorsSearch: 'фасетный автор'
  };
  insertBook('lite-author-fb2', { ...authorWork, ext: 'fb2' });
  insertBook('lite-author-epub', { ...authorWork, ext: 'epub' });
  db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?), (?, ?)')
    .run('lite-author-fb2', authorId, 'lite-author-epub', authorId);

  // Recent fixture. The first work's genuinely recent first addition has an
  // old publication date; the old-created edition has a newer publication date.
  const recentWork = {
    title: 'Свежая работа', titleSort: 'свежая работа',
    authors: 'Свежий Автор', authorSort: 'свежий автор', authorsSearch: 'свежий автор'
  };
  insertBook('lite-recent-genuine', { ...recentWork, date: '2001-01-01', createdAt: '2026-11-01 12:00:00' });
  insertBook('lite-recent-oldpub', { ...recentWork, date: '2026-11-30', createdAt: '2020-01-01 00:00:00' });

  const fmtWork = {
    title: 'Форматная новинка', titleSort: 'форматная новинка',
    authors: 'Форматный Автор', authorSort: 'форматный автор', authorsSearch: 'форматный автор'
  };
  insertBook('lite-recentfmt-fb2', { ...fmtWork, ext: 'fb2', createdAt: '2026-11-01 11:00:00' });
  insertBook('lite-recentfmt-epub', { ...fmtWork, ext: 'epub', createdAt: '2026-11-01 10:00:00' });

  const recentLangWork = {
    title: 'Языковая новинка', titleSort: 'языковая новинка',
    authors: 'Языковой Автор', authorSort: 'языковой автор', authorsSearch: 'языковой автор'
  };
  insertBook('lite-recentlang-ru', { ...recentLangWork, lang: 'ru', createdAt: '2026-11-01 09:00:00' });
  insertBook('lite-recentlang-en', { ...recentLangWork, lang: 'en', createdAt: '2026-11-01 08:00:00' });

  // 25 works × 2 editions exercise grouping before pagination in /lite/catalog.
  for (let i = 1; i <= 25; i += 1) {
    const num = String(i).padStart(2, '0');
    const work = {
      title: `Пакетная книга ${num}`, titleSort: `пакетная книга ${num}`,
      authors: 'Пакетный Автор', authorSort: 'пакетный автор', authorsSearch: 'пакетный автор'
    };
    insertBook(`lite-pkg-${num}-fb2`, { ...work, ext: 'fb2' });
    insertBook(`lite-pkg-${num}-epub`, { ...work, ext: 'epub' });
  }

  for (const username of ['lite-a', 'lite-b', 'lite-en']) {
    createUser({ username, password: 'Password123!' });
  }
  db.prepare("UPDATE users SET download_format = 'epub', content_langs = '' WHERE username = 'lite-a'").run();
  db.prepare("UPDATE users SET download_format = 'fb2', content_langs = '' WHERE username = 'lite-b'").run();
  db.prepare("UPDATE users SET download_format = '', content_langs = 'en' WHERE username = 'lite-en'").run();

  let currentUsername = 'lite-a';
  const app = express();
  app.use((req, res, next) => {
    req.user = { username: currentUsername, role: 'user' };
    req.csrfToken = 'test-csrf';
    next();
  });
  registerLiteRoutes(app, {
    getCachedStats: () => ({ totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 0 })
  });
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (username, path) => {
    currentUsername = username;
    const res = await fetch(base + path);
    const body = await res.text();
    assert.equal(res.status, 200, `${path} -> ${res.status}`);
    return body;
  };

  // Grouped text search: one row per work; only query-matching editions may be
  // selected. The raw cache is shared between lite-a and lite-b (same empty
  // content-language set) yet each user gets their saved download format.
  const searchA = bookIdsFromHtml(await get('lite-a', '/lite/catalog?q=detective'));
  assert.deepEqual(new Set(searchA), new Set(['lite-search-fb2', 'lite-both-epub']));
  assert.equal(searchA.length, 2, 'grouped search total/page does not count both editions');
  const searchB = bookIdsFromHtml(await get('lite-b', '/lite/catalog?q=detective'));
  assert.deepEqual(new Set(searchB), new Set(['lite-search-fb2', 'lite-both-fb2']),
    'another user gets their own download format from the shared raw cache');

  // Effective content languages on catalog search and recent.
  const langCatalog = bookIdsFromHtml(await get('lite-en', '/lite/catalog?q=' + encodeURIComponent('языковая работа')));
  assert.deepEqual(langCatalog, ['lite-lang-en']);
  const recentEn = bookIdsFromHtml(await get('lite-en', '/lite/library/recent'));
  assert.deepEqual(recentEn, ['lite-recentlang-en'], 'recent honors effective content languages and groups editions');

  // Recent: created_at cutoff (not publication date), grouping and format
  // preference after the shared cache.
  const recentA = bookIdsFromHtml(await get('lite-a', '/lite/library/recent'));
  assert.equal(recentA.length, 3, 'three works are in the recent window');
  assert.ok(recentA.includes('lite-recent-genuine'));
  assert.ok(!recentA.includes('lite-recent-oldpub'), 'the old-created edition must not replace the recent one');
  assert.ok(recentA.includes('lite-recentfmt-epub'));
  assert.ok(!recentA.includes('lite-recentfmt-fb2'));
  const recentB = bookIdsFromHtml(await get('lite-b', '/lite/library/recent'));
  assert.ok(recentB.includes('lite-recent-genuine'));
  assert.ok(recentB.includes('lite-recentfmt-fb2'), 'recent personalization is not leaked through the shared cache');
  assert.ok(!recentB.includes('lite-recentfmt-epub'));

  // Genre facet: grouped total, format choice and language filtering.
  const facetA = await get('lite-a', '/lite/facet/genres/facettest');
  assert.deepEqual(bookIdsFromHtml(facetA), ['lite-facet-epub']);
  const facetB = await get('lite-b', '/lite/facet/genres/facettest');
  assert.deepEqual(bookIdsFromHtml(facetB), ['lite-facet-fb2'],
    'genre facet personalization is applied after the shared cache');
  assert.deepEqual(bookIdsFromHtml(await get('lite-en', '/lite/facet/genres/facettest')), []);
  assert.deepEqual(bookIdsFromHtml(await get('lite-en', '/lite/facet/genres/langgenre')), ['lite-lang-en']);

  // Author facet: grouped works are personalized through authorEditions.
  const authorPath = '/lite/facet/authors/' + encodeURIComponent(authorName);
  assert.deepEqual(bookIdsFromHtml(await get('lite-a', authorPath)), ['lite-author-epub']);
  assert.deepEqual(bookIdsFromHtml(await get('lite-b', authorPath)), ['lite-author-fb2']);

  // Pagination over works, not files: page 1 has 24 different works, page 2 the 25th.
  const page1 = bookIdsFromHtml(await get('lite-a', '/lite/catalog?q=' + encodeURIComponent('пакетная')));
  assert.equal(page1.length, 24);
  assert.equal(new Set(page1).size, 24, 'no work is repeated on page 1');
  assert.ok(page1.every((id) => id.endsWith('-epub')), 'format preference is applied on every page');
  assert.equal(new Set(page1.map((id) => id.replace(/-epub$/, ''))).size, 24);
  const page2Html = await get('lite-a', '/lite/catalog?q=' + encodeURIComponent('пакетная') + '&page=2');
  const page2 = bookIdsFromHtml(page2Html);
  assert.deepEqual(page2, ['lite-pkg-25-epub']);
});
