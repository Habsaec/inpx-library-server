import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db, setSetting } from '../src/db.js';
import { registerLitresRoutes } from '../src/routes/litres.js';
import {
  formatLitresReviewHtml,
  getBookLitresData,
  linkBookToLitresArt,
  getLitresLink,
  saveLitresLink,
  deleteLitresLink,
  clearLitresReviewsCache,
  saveCachedLitresReviews,
  getCachedLitresReviews
} from '../src/services/litres.js';
import { csrfTokenForSession } from '../src/services/session.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertBook(id, title, authors) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, 'sf', '', '', ?, '', '', 0, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `).run(id, title, authors, title.toLowerCase(), title.toLowerCase(), `${id}.fb2`, id);
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

const TEST_ART = {
  workId: 125226,
  name: 'Тихий Дон',
  nameOrig: '',
  type: '',
  year: 1940,
  author: 'Михаил Шолохов',
  url: 'https://www.litres.ru/book/test/tihiy-don-125226/',
  rating: 4.8,
  ratingScale: 5,
  voters: 500
};

function litresTestFetch(url) {
  const u = String(url);
  if (u.includes('/search?')) {
    return jsonResponse({
      payload: {
        data: [{
          instance: {
            id: TEST_ART.workId,
            title: TEST_ART.name,
            url: '/book/test/tihiy-don-125226/',
            date_written_at: '1940-01-01',
            rating: { rated_avg: TEST_ART.rating, rated_total_count: TEST_ART.voters },
            persons: [{ full_name: TEST_ART.author, role: 'author' }]
          }
        }]
      }
    });
  }
  if (u.endsWith(`/arts/${TEST_ART.workId}`)) {
    return jsonResponse({
      payload: {
        data: {
          id: TEST_ART.workId,
          title: TEST_ART.name,
          url: '/book/test/tihiy-don-125226/',
          date_written_at: '1940-01-01',
          rating: { rated_avg: TEST_ART.rating, rated_total_count: TEST_ART.voters },
          persons: [{ full_name: TEST_ART.author, role: 'author' }]
        }
      }
    });
  }
  if (u.includes(`/arts/${TEST_ART.workId}/reviews`)) {
    const offset = Number((u.match(/[?&]offset=(\d+)/) || [])[1] || 0);
    const page = Math.floor(offset / 15) + 1;
    return jsonResponse({
      payload: {
        pagination: { next_page: null },
        data: [{
          id: page,
          user_display_name: 'reader',
          created_at: '2025-01-01T10:00:00Z',
          item_rating: 5,
          likes_rating: 1,
          text: `<p>Отзыв ${page}</p>`,
          is_removed_by_moderator: false
        }]
      }
    });
  }
  return new Response('Not found', { status: 404 });
}

function makeUpstreamGate() {
  let release;
  let markStarted;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  let announced = false;
  const fetchImpl = async (url) => {
    if (!announced) {
      announced = true;
      markStarted();
    }
    await gate;
    return litresTestFetch(url);
  };
  return { started, fetchImpl, release: () => release() };
}

test('formatLitresReviewHtml sanitizes unsafe HTML and preserves safe review markup', () => {
  const clean = formatLitresReviewHtml('<p onclick="evil()">Отличная книга</p><script>alert(1)</script>');
  assert.equal(clean, '<p>Отличная книга</p>');

  const withBb = formatLitresReviewHtml('<p>[b]Сильно[/b]</p>');
  assert.match(withBb, /<strong>Сильно<\/strong>/);
});

test('LitRes API routes: disabled 404, exact match auto-link, cache, pagination, refresh, candidates, link/unlink, moderator filter', async (t) => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links', 'books']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();

  insertBook('l1', 'Гиперион', 'Симмонс Дэн');
  insertBook('l2', 'Дюна', 'Герберт Фрэнк');
  insertBook('l3', 'Гиперион', 'Симмонс Дэн');

  const fetchCalls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    const u = String(url);
    fetchCalls.push(u);

    if (u.includes('/search?')) {
      assert.match(u, /types=text_book/);
      if (u.includes(encodeURIComponent('Гиперион'))) {
        return new Response(JSON.stringify({
          payload: {
            data: [
              {
                instance: {
                  id: 125226,
                  title: 'Гиперион',
                  url: '/book/den-simmons/giperion-125226/',
                  date_written_at: '1989-01-01',
                  rating: { rated_avg: 4.7, rated_total_count: 1420 },
                  persons: [
                    { full_name: 'Дэн Симмонс', role: 'author' },
                    { full_name: 'Иван Переводчик', role: 'translator' }
                  ]
                }
              }
            ]
          }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes(encodeURIComponent('Дюна'))) {
        return new Response(JSON.stringify({
          payload: {
            data: [
              {
                instance: {
                  id: 2001,
                  title: 'Дюна',
                  url: '/book/frenk-gerbert/dyuna-2001/',
                  date_written_at: '1965-01-01',
                  rating: { rated_avg: 4.8, rated_total_count: 5000 },
                  persons: [{ full_name: 'Фрэнк Герберт', role: 'author' }]
                }
              },
              {
                instance: {
                  id: 2002,
                  title: 'Дюна',
                  url: '/book/frenk-gerbert/dyuna-2002/',
                  release_date: '2020-05-01',
                  rating: { rated_avg: 4.5, rated_total_count: 3000 },
                  persons: [{ full_name: 'Фрэнк Герберт', role: 'author' }]
                }
              }
            ]
          }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ payload: { data: [] } }), { status: 200 });
    }

    if (u.endsWith('/arts/125226')) {
      return new Response(JSON.stringify({
        payload: {
          data: {
            id: 125226,
            title: 'Гиперион',
            url: '/book/den-simmons/giperion-125226/',
            date_written_at: '1989-01-01',
            rating: { rated_avg: 4.7, rated_total_count: 1420 },
            persons: [{ full_name: 'Дэн Симмонс', role: 'author' }]
          }
        }
      }), { status: 200 });
    }

    if (u.includes('/arts/125226/reviews?limit=15&offset=0')) {
      return new Response(JSON.stringify({
        payload: {
          pagination: { next_page: '/arts/125226/reviews?limit=15&offset=15', previous_page: null },
          data: [
            {
              id: 901,
              user_display_name: 'Иван',
              created_at: '2025-02-10T12:00:00Z',
              item_rating: 5,
              likes_rating: 14,
              text: '<p>Потрясающая книга!</p><script>bad()</script>',
              is_removed_by_moderator: false
            },
            {
              id: 902,
              user_display_name: 'Спамер',
              created_at: '2025-02-11T12:00:00Z',
              item_rating: 1,
              likes_rating: 0,
              text: '<p>Удалено</p>',
              is_removed_by_moderator: true
            }
          ]
        }
      }), { status: 200 });
    }

    if (u.includes('/arts/125226/reviews?limit=15&offset=15')) {
      return new Response(JSON.stringify({
        payload: {
          pagination: { next_page: null, previous_page: '/arts/125226/reviews?limit=15&offset=0' },
          data: [
            {
              id: 903,
              user_display_name: 'Мария',
              created_at: '2025-02-12T08:00:00Z',
              item_rating: 4,
              likes_rating: 3,
              text: '<p>Вторая страница</p>',
              is_removed_by_moderator: false
            }
          ]
        }
      }), { status: 200 });
    }

    if (u.endsWith('/arts/2001')) {
      return new Response(JSON.stringify({
        payload: {
          data: {
            id: 2001,
            title: 'Дюна',
            url: '/book/frenk-gerbert/dyuna-2001/',
            date_written_at: '1965-01-01',
            rating: { rated_avg: 4.8, rated_total_count: 5000 },
            persons: [{ full_name: 'Фрэнк Герберт', role: 'author' }]
          }
        }
      }), { status: 200 });
    }

    if (u.includes('/arts/2001/reviews?limit=15&offset=0')) {
      return new Response(JSON.stringify({
        payload: {
          pagination: { next_page: null, previous_page: null },
          data: [
            {
              id: 950,
              user_display_name: 'Арракис',
              created_at: '2025-03-01T00:00:00Z',
              item_rating: 5,
              likes_rating: 20,
              text: '<p>Классика!</p>',
              is_removed_by_moderator: false
            }
          ]
        }
      }), { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  };

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: 'admin', role: 'admin', sessionGen: 0 };
    req.authMethod = 'session';
    next();
  });
  registerLitresRoutes(app);

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    globalThis.fetch = originalFetch;
    server.close();
    stopQueryWorker();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const csrfToken = csrfTokenForSession('admin', 0);
  const reqJson = async (path, options = {}) => {
    const res = await originalFetch(`${base}${path}`, {
      ...options,
      headers: { ...(options.headers || {}), 'X-CSRF-Token': csrfToken }
    });
    const body = await res.json();
    return { status: res.status, body };
  };

  // 1. Disabled -> 404 LITRES_DISABLED
  setSetting('litres_enabled', '0');
  const disabled = await reqJson('/api/books/l1/litres');
  assert.equal(disabled.status, 404);
  assert.equal(disabled.body.code, 'LITRES_DISABLED');
  assert.equal(fetchCalls.length, 0);

  // 2. Enable LitRes -> exact match auto-link + moderator-removed filtered out
  setSetting('litres_enabled', '1');
  const first = await reqJson('/api/books/l1/litres');
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'linked');
  assert.equal(first.body.work.workId, 125226);
  assert.equal(first.body.work.rating, 4.7);
  assert.equal(first.body.work.ratingScale, 5);
  assert.equal(first.body.work.voters, 1420);
  assert.equal(first.body.work.url, 'https://www.litres.ru/book/den-simmons/giperion-125226/');
  assert.equal(first.body.reviews.totalCount, null);
  assert.equal(first.body.reviews.hasMore, true);
  assert.equal(first.body.reviews.items.length, 1);
  assert.equal(first.body.reviews.items[0].mark, 5);
  assert.equal(first.body.reviews.items[0].markScale, 5);
  assert.equal(first.body.reviews.items[0].textHtml, '<p>Потрясающая книга!</p>');
  const callsAfterFirst = fetchCalls.length;
  assert.equal(callsAfterFirst, 3); // search + art + reviews page 1

  // 3. Cached page 1 -> 0 new fetch calls
  const cached = await reqJson('/api/books/l1/litres?page=1');
  assert.equal(cached.status, 200);
  assert.equal(fetchCalls.length, callsAfterFirst);

  // 4. Page 2 -> 1 new fetch call, hasMore becomes false
  const page2 = await reqJson('/api/books/l1/litres?page=2');
  assert.equal(page2.status, 200);
  assert.equal(page2.body.reviews.page, 2);
  assert.equal(page2.body.reviews.hasMore, false);
  assert.equal(page2.body.reviews.items[0].textHtml, '<p>Вторая страница</p>');
  assert.equal(fetchCalls.length, callsAfterFirst + 1);

  // 5. Refresh=1 -> re-fetches art + page 1
  const refreshed = await reqJson('/api/books/l1/litres?page=1&refresh=1');
  assert.equal(refreshed.status, 200);
  assert.equal(fetchCalls.length, callsAfterFirst + 3);
  // Refresh must invalidate the previously cached page 2 as well.
  const page2AfterRefresh = await reqJson('/api/books/l1/litres?page=2');
  assert.equal(page2AfterRefresh.status, 200);
  assert.equal(page2AfterRefresh.body.reviews.page, 2);
  assert.equal(fetchCalls.length, callsAfterFirst + 4);

  // 6. Multiple candidates -> returns candidates list
  const cand = await reqJson('/api/books/l2/litres');
  assert.equal(cand.status, 200);
  assert.equal(cand.body.status, 'candidates');
  assert.equal(cand.body.candidates.length, 2);
  assert.equal(cand.body.candidates[0].ratingScale, 5);

  // 7. Invalid workId -> 400
  const badLink = await reqJson('/api/books/l2/litres/link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workId: 0 })
  });
  assert.equal(badLink.status, 400);

  // 8. Manual link (accepts artId or workId) -> saves & returns linked payload
  const linked = await reqJson('/api/books/l2/litres/link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ artId: 2001, sort: 'date' })
  });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.status, 'linked');
  assert.equal(linked.body.work.workId, 2001);
  assert.equal(linked.body.reviews.sort, 'date');
  assert.equal(linked.body.reviews.items[0].textHtml, '<p>Классика!</p>');

  // 9. Unlink -> removes binding
  const unlinked = await reqJson('/api/books/l2/litres/link', { method: 'DELETE' });
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.body.ok, true);
  const row = db.prepare('SELECT 1 FROM litres_book_links WHERE book_id = ?').get('l2');
  assert.equal(row, undefined);

  // 10. auto=0 returns candidates without saving a link; normal GET still auto-links.
  const autoOff = await reqJson('/api/books/l3/litres?auto=0&sort=date');
  assert.equal(autoOff.status, 200);
  assert.equal(autoOff.body.status, 'candidates');
  assert.equal(autoOff.body.candidates[0].workId, 125226);
  assert.equal(db.prepare('SELECT 1 FROM litres_book_links WHERE book_id = ?').get('l3'), undefined);
  const autoOn = await reqJson('/api/books/l3/litres');
  assert.equal(autoOn.status, 200);
  assert.equal(autoOn.body.status, 'linked');
  assert.equal(autoOn.body.work.workId, 125226);
  assert.ok(db.prepare('SELECT 1 FROM litres_book_links WHERE book_id = ?').get('l3'));
});

test('LitRes matching filters unrelated authors; contained/sole fuzzy candidates are never auto-linked', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_series', 'Угроза возвращения', 'Имп Алексей');
  insertBook('l_grad', 'Град обреченный', 'Стругацкий Аркадий, Стругацкий Борис');

  // 1. Unrelated authors only -> not_found
  const unrelatedFetch = async (url) => {
    const u = String(url);
    if (u.includes('/search?')) {
      return new Response(JSON.stringify({
        payload: {
          data: [
            {
              instance: {
                id: 3001,
                title: 'Угроза возвращения',
                url: '/book/edmond-gamilton/ugroza-3001/',
                rating: { rated_avg: 4.1, rated_total_count: 40 },
                persons: [{ full_name: 'Эдмонд Гамильтон', role: 'author' }]
              }
            },
            {
              instance: {
                id: 3002,
                title: 'Угроза возвращения',
                url: '/book/vitaliy-ostanin/ugroza-3002/',
                rating: { rated_avg: 4.3, rated_total_count: 20 },
                persons: [{ full_name: 'Виталий Останин', role: 'author' }]
              }
            }
          ]
        }
      }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const notFoundRes = await getBookLitresData(
    { id: 'l_unrelated', title: 'Угроза возвращения', authors: 'Имп Алексей' },
    { fetchImpl: unrelatedFetch }
  );
  assert.equal(notFoundRes.status, 'not_found');
  assert.deepEqual(notFoundRes.candidates, []);

  // 2. Series-prefixed title with matching author + unrelated authors -> the sole contained-title
  //    candidate is offered, not auto-linked (only an exact normalized title may bind).
  const seriesFetch = async (url) => {
    const u = String(url);
    if (u.includes('/search?')) {
      return new Response(JSON.stringify({
        payload: {
          data: [
            {
              instance: {
                id: 4001,
                title: 'Путь Орла. Книга 5. Угроза возвращения',
                url: '/book/aleksey-imp/put-orla-kniga-5-4001/',
                date_written_at: '2024-01-01',
                rating: { rated_avg: 4.8, rated_total_count: 210 },
                persons: [{ full_name: 'Алексей Имп', role: 'author' }]
              }
            },
            {
              instance: {
                id: 4002,
                title: 'Угроза возвращения',
                url: '/book/other-author/ugroza-4002/',
                rating: { rated_avg: 4.0, rated_total_count: 15 },
                persons: [{ full_name: 'Другой Автор', role: 'author' }]
              }
            }
          ]
        }
      }), { status: 200 });
    }
    if (u.endsWith('/arts/4001')) {
      return new Response(JSON.stringify({
        payload: {
          data: {
            id: 4001,
            title: 'Путь Орла. Книга 5. Угроза возвращения',
            url: '/book/aleksey-imp/put-orla-kniga-5-4001/',
            date_written_at: '2024-01-01',
            rating: { rated_avg: 4.8, rated_total_count: 210 },
            persons: [{ full_name: 'Алексей Имп', role: 'author' }]
          }
        }
      }), { status: 200 });
    }
    if (u.includes('/arts/4001/reviews')) {
      return new Response(JSON.stringify({
        payload: { pagination: { next_page: null }, data: [] }
      }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const candidatesRes = await getBookLitresData(
    { id: 'l_series', title: 'Угроза возвращения', authorsList: [{ name: 'имп,алексей', displayName: 'Имп Алексей' }] },
    { fetchImpl: seriesFetch }
  );
  assert.equal(candidatesRes.status, 'candidates');
  assert.equal(candidatesRes.candidates[0].workId, 4001);
  assert.equal(getLitresLink('l_series'), null);

  // 3. Plural surname ("Стругацкий" <-> "Стругацкие") matches "Аркадий и Борис Стругацкие"
  const strugatskyFetch = async (url) => {
    const u = String(url);
    if (u.includes('/search?')) {
      return new Response(JSON.stringify({
        payload: {
          data: [
            {
              instance: {
                id: 121732,
                title: 'Град обреченный',
                url: '/book/strugackie/grad-121732/',
                date_written_at: '1972-01-01',
                rating: { rated_avg: 4.8, rated_total_count: 1102 },
                persons: [{ full_name: 'Аркадий и Борис Стругацкие', role: 'author' }]
              }
            },
            {
              instance: {
                id: 23467482,
                title: 'Град обреченный',
                url: '/book/strugackie/grad-23467482/',
                date_written_at: '1972-01-01',
                rating: { rated_avg: 4.9, rated_total_count: 1806 },
                persons: [{ full_name: 'Аркадий и Борис Стругацкие', role: 'author' }]
              }
            }
          ]
        }
      }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const strugatskyRes = await getBookLitresData(
    { id: 'l_grad', title: 'Град обреченный', authors: 'Стругацкий Аркадий Натанович, Стругацкий Борис Натанович' },
    { fetchImpl: strugatskyFetch }
  );
  assert.equal(strugatskyRes.status, 'candidates');
  assert.equal(strugatskyRes.candidates.length, 2);
  assert.equal(strugatskyRes.candidates[0].workId, 23467482); // sorted by voters DESC
});

test('LitRes single wrong-title candidate stays a candidate and never auto-links', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_wrong_title', 'Угроза возвращения', 'Имп Алексей');

  let searches = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/search?')) {
      searches += 1;
      return jsonResponse({
        payload: {
          data: [{
            instance: {
              id: 777,
              title: 'Совершенно другое название',
              url: '/book/aleksey-imp/drugoe-777/',
              date_written_at: '2024-01-01',
              rating: { rated_avg: 4.4, rated_total_count: 300 },
              persons: [{ full_name: 'Алексей Имп', role: 'author' }]
            }
          }]
        }
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const result = await getBookLitresData(
    { id: 'l_wrong_title', title: 'Угроза возвращения', authors: 'Имп Алексей' },
    { fetchImpl }
  );
  assert.equal(result.status, 'candidates');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].workId, 777);
  assert.equal(searches, 1);
  assert.equal(getLitresLink('l_wrong_title'), null);
  assert.equal(getCachedLitresReviews(777, 'rating', 1), null);
});

test('LitRes refresh conflict: unlink during delayed upstream fetch is not resurrected', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_race_unlink', 'Тихий Дон', 'Шолохов Михаил');
  saveLitresLink('l_race_unlink', TEST_ART, '2026-01-01T00:00:00.000Z');

  const gate = makeUpstreamGate();
  const request = getBookLitresData(
    { id: 'l_race_unlink', title: 'Тихий Дон', authors: 'Шолохов Михаил' },
    { refresh: true, fetchImpl: gate.fetchImpl }
  );
  const rejected = assert.rejects(request, (err) => err?.code === 'REVIEW_LINK_CONFLICT');
  await gate.started;
  assert.equal(deleteLitresLink('l_race_unlink'), true);
  gate.release();
  await rejected;

  assert.equal(getLitresLink('l_race_unlink'), null);
  assert.equal(getCachedLitresReviews(TEST_ART.workId, 'rating', 1), null);
});

test('LitRes old refresh cannot overwrite a newer binding', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_race_newer', 'Тихий Дон', 'Шолохов Михаил');
  saveLitresLink('l_race_newer', TEST_ART, '2026-01-01T00:00:00.000Z');
  saveCachedLitresReviews(
    TEST_ART.workId,
    'rating',
    2,
    false,
    [{ id: 2, userName: 'old', date: '', dateIso: '', mark: 4, markScale: 5, votes: 0, textHtml: 'Старый кэш' }],
    '2026-01-01T00:00:00.000Z'
  );

  const gate = makeUpstreamGate();
  const request = getBookLitresData(
    { id: 'l_race_newer', title: 'Тихий Дон', authors: 'Шолохов Михаил' },
    { refresh: true, fetchImpl: gate.fetchImpl }
  );
  const rejected = assert.rejects(request, (err) => err?.code === 'REVIEW_LINK_CONFLICT');
  await gate.started;
  saveLitresLink(
    'l_race_newer',
    { ...TEST_ART, workId: 900, name: 'Новая работа', url: 'https://www.litres.ru/book/test/new-900/' },
    '2026-02-02T00:00:00.000Z'
  );
  gate.release();
  await rejected;

  const link = getLitresLink('l_race_newer');
  assert.equal(Number(link.art_id), 900);
  assert.equal(link.title, 'Новая работа');
  assert.equal(link.fetched_at, '2026-02-02T00:00:00.000Z');
  assert.ok(getCachedLitresReviews(TEST_ART.workId, 'rating', 2));
});

test('LitRes auto-link does not overwrite a binding created while lookup was in flight', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_race_autolink', 'Тихий Дон', 'Шолохов Михаил');

  const gate = makeUpstreamGate();
  const request = getBookLitresData(
    { id: 'l_race_autolink', title: 'Тихий Дон', authors: 'Шолохов Михаил' },
    { fetchImpl: gate.fetchImpl }
  );
  const rejected = assert.rejects(request, (err) => err?.code === 'REVIEW_LINK_CONFLICT');
  await gate.started;
  saveLitresLink(
    'l_race_autolink',
    { ...TEST_ART, workId: 900, name: 'Другая работа', url: 'https://www.litres.ru/book/test/other-900/' },
    '2026-02-02T00:00:00.000Z'
  );
  gate.release();
  await rejected;

  const link = getLitresLink('l_race_autolink');
  assert.equal(Number(link.art_id), 900);
  assert.equal(link.fetched_at, '2026-02-02T00:00:00.000Z');
  assert.equal(getCachedLitresReviews(TEST_ART.workId, 'rating', 1), null);
});

test('LitRes manual link creates no orphan when the book is deleted during upstream fetch', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_race_deleted', 'Тихий Дон', 'Шолохов Михаил');

  const gate = makeUpstreamGate();
  const request = linkBookToLitresArt('l_race_deleted', TEST_ART.workId, { fetchImpl: gate.fetchImpl });
  const rejected = assert.rejects(request, (err) => err?.code === 'REVIEW_BOOK_NOT_FOUND');
  await gate.started;
  db.prepare('DELETE FROM books WHERE id = ?').run('l_race_deleted');
  gate.release();
  await rejected;

  assert.equal(getLitresLink('l_race_deleted'), null);
  assert.equal(getCachedLitresReviews(TEST_ART.workId, 'rating', 1), null);
});

test('LitRes delayed page-cache fill is skipped when the captured link snapshot is stale', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_cache_race', 'Тихий Дон', 'Шолохов Михаил');
  saveLitresLink('l_cache_race', TEST_ART, '2026-01-01T00:00:00.000Z');

  let markStarted;
  let release;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let gated = false;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes(`/arts/${TEST_ART.workId}/reviews`) && /[?&]offset=15(?:&|$)/.test(u)) {
      if (!gated) {
        gated = true;
        markStarted();
      }
      await gate;
      return jsonResponse({
        payload: {
          pagination: { next_page: null },
          data: [{
            id: 777,
            user_display_name: 'stale',
            created_at: '2025-01-01T10:00:00Z',
            item_rating: 1,
            likes_rating: 0,
            text: '<p>Старая страница</p>',
            is_removed_by_moderator: false
          }]
        }
      });
    }
    return litresTestFetch(url);
  };

  const request = getBookLitresData(
    { id: 'l_cache_race', title: 'Тихий Дон', authors: 'Шолохов Михаил' },
    { page: 2, fetchImpl }
  );
  await started;
  saveLitresLink('l_cache_race', TEST_ART, '2026-02-02T00:00:00.000Z');
  clearLitresReviewsCache(TEST_ART.workId);
  saveCachedLitresReviews(TEST_ART.workId, 'rating', 1, false, [], '2026-02-02T00:00:00.000Z');
  release();
  const result = await request;

  assert.equal(result.status, 'linked');
  assert.equal(result.reviews.page, 2);
  assert.equal(getCachedLitresReviews(TEST_ART.workId, 'rating', 2), null);
  assert.ok(getCachedLitresReviews(TEST_ART.workId, 'rating', 1));
  const link = getLitresLink('l_cache_race');
  assert.equal(link.fetched_at, '2026-02-02T00:00:00.000Z');
});

test('LitRes shared-art refresh invalidates another linked book stale page fill', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_shared_a', 'Тихий Дон', 'Шолохов Михаил');
  insertBook('l_shared_b', 'Тихий Дон', 'Шолохов Михаил');
  saveLitresLink('l_shared_a', TEST_ART, '2026-01-01T00:00:00.000Z');
  saveLitresLink('l_shared_b', TEST_ART, '2026-01-01T00:00:00.000Z');

  let markStarted;
  let release;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let gated = false;
  const staleFetch = async (url) => {
    const u = String(url);
    if (u.includes(`/arts/${TEST_ART.workId}/reviews`) && /[?&]offset=15(?:&|$)/.test(u)) {
      if (!gated) {
        gated = true;
        markStarted();
      }
      await gate;
      return jsonResponse({
        payload: {
          pagination: { next_page: null },
          data: [{
            id: 888,
            user_display_name: 'stale',
            created_at: '2025-01-01T10:00:00Z',
            item_rating: 1,
            likes_rating: 0,
            text: '<p>Старая страница B</p>',
            is_removed_by_moderator: false
          }]
        }
      });
    }
    return litresTestFetch(url);
  };
  const staleRequest = getBookLitresData(
    { id: 'l_shared_b', title: 'Тихий Дон', authors: 'Шолохов Михаил' },
    { page: 2, fetchImpl: staleFetch }
  );
  await started;

  const freshFetch = async (url) => {
    const u = String(url);
    if (u.includes(`/arts/${TEST_ART.workId}/reviews`)) {
      return jsonResponse({
        payload: {
          pagination: { next_page: null },
          data: [{
            id: 999,
            user_display_name: 'fresh',
            created_at: '2026-02-02T00:00:00Z',
            item_rating: 5,
            likes_rating: 2,
            text: '<p>Свежая страница A</p>',
            is_removed_by_moderator: false
          }]
        }
      });
    }
    return litresTestFetch(url);
  };
  const refreshResult = await getBookLitresData(
    { id: 'l_shared_a', title: 'Тихий Дон', authors: 'Шолохов Михаил' },
    { refresh: true, page: 1, fetchImpl: freshFetch }
  );
  assert.equal(refreshResult.status, 'linked');
  release();
  const staleResult = await staleRequest;
  assert.equal(staleResult.status, 'linked');

  const freshPage1 = getCachedLitresReviews(TEST_ART.workId, 'rating', 1);
  assert.ok(freshPage1);
  assert.equal(freshPage1.items[0].id, 999);
  assert.match(freshPage1.items[0].textHtml, /Свежая страница A/);
  assert.equal(getCachedLitresReviews(TEST_ART.workId, 'rating', 2), null);
  assert.equal(getLitresLink('l_shared_b').fetched_at, '2026-01-01T00:00:00.000Z');
  assert.notEqual(getLitresLink('l_shared_a').fetched_at, '2026-01-01T00:00:00.000Z');
});

test('LitRes auto-link refuses when book identity changes during gated lookup', async () => {
  initDb();
  for (const table of ['litres_reviews_cache', 'litres_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }
  insertBook('l_meta_race', 'Тихий Дон', 'Шолохов Михаил');

  const gate = makeUpstreamGate();
  const request = getBookLitresData(
    { id: 'l_meta_race', title: 'Тихий Дон', authors: 'Шолохов Михаил' },
    { fetchImpl: gate.fetchImpl }
  );
  const rejected = assert.rejects(request, (err) => err?.code === 'REVIEW_LINK_CONFLICT');
  await gate.started;
  db.prepare('UPDATE books SET title = ? WHERE id = ?').run('Совершенно другое название', 'l_meta_race');
  gate.release();
  await rejected;
  assert.equal(getLitresLink('l_meta_race'), null);
  assert.equal(getCachedLitresReviews(TEST_ART.workId, 'rating', 1), null);

  insertBook('l_meta_recreate', 'Тихий Дон', 'Шолохов Михаил');
  const recreateGate = makeUpstreamGate();
  const recreateRequest = getBookLitresData(
    { id: 'l_meta_recreate', title: 'Тихий Дон', authors: 'Шолохов Михаил' },
    { fetchImpl: recreateGate.fetchImpl }
  );
  const recreateRejected = assert.rejects(recreateRequest, (err) => err?.code === 'REVIEW_LINK_CONFLICT');
  await recreateGate.started;
  db.prepare('DELETE FROM books WHERE id = ?').run('l_meta_recreate');
  insertBook('l_meta_recreate', 'Другое название', 'Шолохов Михаил');
  recreateGate.release();
  await recreateRejected;
  assert.equal(getLitresLink('l_meta_recreate'), null);
  assert.equal(getCachedLitresReviews(TEST_ART.workId, 'rating', 1), null);
});
