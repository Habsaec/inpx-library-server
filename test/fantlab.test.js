import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db, setSetting } from '../src/db.js';
import { registerFantlabRoutes } from '../src/routes/fantlab.js';
import { formatFantlabReviewHtml, getBookFantlabData } from '../src/services/fantlab.js';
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

test('formatFantlabReviewHtml renders plain newlines, BB-code and collapsible spoilers safely', () => {
  const plain = formatFantlabReviewHtml('Первая строка\r\nВторая строка <script>alert(1)</script>');
  assert.equal(plain, 'Первая строка<br>Вторая строка &lt;script&gt;alert(1)&lt;/script&gt;');

  const bb = formatFantlabReviewHtml(
    '[b]Отлично[/b]\n[spoiler=Концовка]Герой выжил[/spoiler]\n[url=https://fantlab.ru]Сайт[/url]'
  );
  assert.match(bb, /<strong>Отлично<\/strong>/);
  assert.match(bb, /<details><summary>Концовка<\/summary><div>Герой выжил<\/div><\/details>/);
  assert.match(bb, /<a href="https:\/\/fantlab\.ru" target="_blank" rel="noopener noreferrer">Сайт<\/a>/);
});

test('FantLab API routes: disabled 404, exact match auto-link, cache, pagination, refresh, candidates, link/unlink', async (t) => {
  initDb();
  for (const table of ['fantlab_responses_cache', 'fantlab_book_links', 'books']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();

  insertBook('b1', 'Пикник на обочине', 'Стругацкий Аркадий, Стругацкий Борис');
  insertBook('b2', 'Солярис', 'Лем Станислав');
  insertBook('b3', 'Пикник на обочине', 'Стругацкий Аркадий, Стругацкий Борис');

  const fetchCalls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    const u = String(url);
    fetchCalls.push(u);

    if (u.includes('/search-works.json')) {
      if (u.includes(encodeURIComponent('Пикник'))) {
        return new Response(JSON.stringify({
          matches: [
            {
              work_id: 500,
              rusname: 'Пикник на обочине',
              name: 'Пикник на обочине',
              all_autor_rusname: 'Аркадий Стругацкий, Борис Стругацкий',
              name_show_im: 'повесть',
              year: 1972,
              rating: [8.81],
              markcount: 15000
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes(encodeURIComponent('Солярис'))) {
        return new Response(JSON.stringify({
          matches: [
            {
              work_id: 601,
              rusname: 'Солярис',
              name: 'Solaris',
              all_autor_rusname: 'Станислав Лем',
              name_show_im: 'роман',
              year: 1961,
              rating: [8.6],
              markcount: 9000
            },
            {
              work_id: 602,
              rusname: 'Солярис',
              name: 'Solaris',
              all_autor_rusname: 'Станислав Лем',
              name_show_im: 'сценарий',
              year: 1968,
              rating: [7.5],
              markcount: 4500
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ matches: [] }), { status: 200 });
    }

    if (u.endsWith('/work/500')) {
      return new Response(JSON.stringify({
        work_id: 500,
        work_name: 'Пикник на обочине',
        work_name_orig: 'Пикник на обочине',
        work_type: 'повесть',
        work_year: 1972,
        rating: { rating: '8.81', voters: 15000 },
        authors: [{ id: 1, name: 'Аркадий Стругацкий' }, { id: 2, name: 'Борис Стругацкий' }]
      }), { status: 200 });
    }

    if (u.includes('/work/500/responses?page=1')) {
      return new Response(JSON.stringify({
        total_count: 16,
        items: [
          {
            response_id: 101,
            user_name: 'reader1',
            response_date: '01.01.2025',
            response_date_iso: '2025-01-01T10:00:00Z',
            mark: 10,
            response_votes: 42,
            response_text: '[b]Шедевр[/b]\n[spoiler]Зона опасна[/spoiler]'
          }
        ]
      }), { status: 200 });
    }

    if (u.includes('/work/500/responses?page=2')) {
      return new Response(JSON.stringify({
        total_count: 16,
        items: [
          {
            response_id: 102,
            user_name: 'reader2',
            response_date: '02.01.2025',
            response_date_iso: '2025-01-02T10:00:00Z',
            mark: 9,
            response_votes: 5,
            response_text: 'Вторая страница\nОтзыв'
          }
        ]
      }), { status: 200 });
    }

    if (u.endsWith('/work/601')) {
      return new Response(JSON.stringify({
        work_id: 601,
        work_name: 'Солярис',
        work_name_orig: 'Solaris',
        work_type: 'роман',
        work_year: 1961,
        rating: { rating: '8.60', voters: 9000 },
        authors: [{ id: 3, name: 'Станислав Лем' }]
      }), { status: 200 });
    }

    if (u.includes('/work/601/responses?page=1')) {
      return new Response(JSON.stringify({
        total_count: 1,
        items: [
          {
            response_id: 201,
            user_name: 'lemfan',
            response_date: '03.01.2025',
            response_date_iso: '2025-01-03T10:00:00Z',
            mark: 10,
            response_votes: 12,
            response_text: 'Океан мыслит.'
          }
        ]
      }), { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  };

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { username: 'admin', role: 'admin' }; next(); });
  registerFantlabRoutes(app);

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    globalThis.fetch = originalFetch;
    server.close();
    stopQueryWorker();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const reqJson = async (path, options = {}) => {
    const res = await originalFetch(`${base}${path}`, options);
    const body = await res.json();
    return { status: res.status, body };
  };

  // 1. Disabled by default -> 404 FANTLAB_DISABLED
  setSetting('fantlab_enabled', '0');
  const disabled = await reqJson('/api/books/b1/fantlab');
  assert.equal(disabled.status, 404);
  assert.equal(disabled.body.code, 'FANTLAB_DISABLED');
  assert.equal(fetchCalls.length, 0);

  // 2. Enable FantLab -> exact match auto-link
  setSetting('fantlab_enabled', '1');
  const first = await reqJson('/api/books/b1/fantlab');
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'linked');
  assert.equal(first.body.work.workId, 500);
  assert.equal(first.body.work.rating, 8.81);
  assert.equal(first.body.work.voters, 15000);
  assert.equal(first.body.work.url, 'https://fantlab.ru/work/500');
  assert.equal(first.body.reviews.page, 1);
  assert.equal(first.body.reviews.hasMore, true);
  assert.match(first.body.reviews.items[0].textHtml, /<details><summary>Спойлер<\/summary><div>Зона опасна<\/div><\/details>/);
  const callsAfterFirst = fetchCalls.length;
  assert.equal(callsAfterFirst, 3); // search + work + responses page 1

  // 3. Cached page 1 -> zero new fetch calls
  const cached = await reqJson('/api/books/b1/fantlab?page=1');
  assert.equal(cached.status, 200);
  assert.equal(fetchCalls.length, callsAfterFirst);

  // 4. Page 2 -> 1 new fetch call, hasMore becomes false
  const page2 = await reqJson('/api/books/b1/fantlab?page=2');
  assert.equal(page2.status, 200);
  assert.equal(page2.body.reviews.page, 2);
  assert.equal(page2.body.reviews.hasMore, false);
  assert.equal(page2.body.reviews.items[0].textHtml, 'Вторая страница<br>Отзыв');
  assert.equal(fetchCalls.length, callsAfterFirst + 1);

  // 5. Refresh=1 -> re-fetches work + page 1
  const refreshed = await reqJson('/api/books/b1/fantlab?page=1&refresh=1');
  assert.equal(refreshed.status, 200);
  assert.equal(fetchCalls.length, callsAfterFirst + 3);
  // Refresh must also invalidate the previously cached page 2, not just page 1.
  const page2AfterRefresh = await reqJson('/api/books/b1/fantlab?page=2');
  assert.equal(page2AfterRefresh.status, 200);
  assert.equal(page2AfterRefresh.body.reviews.page, 2);
  assert.equal(fetchCalls.length, callsAfterFirst + 4);

  // 6. Multiple candidates -> returns candidates list
  const cand = await reqJson('/api/books/b2/fantlab');
  assert.equal(cand.status, 200);
  assert.equal(cand.body.status, 'candidates');
  assert.equal(cand.body.candidates.length, 2);

  // 7. Invalid workId -> 400
  const badLink = await reqJson('/api/books/b2/fantlab/link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workId: -5 })
  });
  assert.equal(badLink.status, 400);

  // 8. Manual link -> saves & returns linked payload
  const linked = await reqJson('/api/books/b2/fantlab/link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workId: 601, sort: 'date' })
  });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.status, 'linked');
  assert.equal(linked.body.work.workId, 601);
  assert.equal(linked.body.reviews.sort, 'date');
  assert.equal(linked.body.reviews.items[0].textHtml, 'Океан мыслит.');

  // 9. Unlink -> removes binding
  const unlinked = await reqJson('/api/books/b2/fantlab/link', { method: 'DELETE' });
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.body.ok, true);
  const row = db.prepare('SELECT 1 FROM fantlab_book_links WHERE book_id = ?').get('b2');
  assert.equal(row, undefined);

  // 10. auto=0 returns candidates (even an exact single match) without silently saving a link.
  const autoOff = await reqJson('/api/books/b3/fantlab?auto=0&sort=date');
  assert.equal(autoOff.status, 200);
  assert.equal(autoOff.body.status, 'candidates');
  assert.equal(autoOff.body.candidates[0].workId, 500);
  assert.equal(db.prepare('SELECT 1 FROM fantlab_book_links WHERE book_id = ?').get('b3'), undefined);

  // Normal GET keeps the default auto-link behavior.
  const autoOn = await reqJson('/api/books/b3/fantlab');
  assert.equal(autoOn.status, 200);
  assert.equal(autoOn.body.status, 'linked');
  assert.equal(autoOn.body.work.workId, 500);
  assert.ok(db.prepare('SELECT 1 FROM fantlab_book_links WHERE book_id = ?').get('b3'));
});

test('FantLab matching filters out unrelated authors and auto-links series-prefixed titles', async () => {
  initDb();
  for (const table of ['fantlab_responses_cache', 'fantlab_book_links']) {
    db.exec(`DELETE FROM ${table}`);
  }

  // 1. Unrelated authors on title-only fallback -> not_found
  const unrelatedFetch = async (url) => {
    const u = String(url);
    if (u.includes('/search-works.json')) {
      return new Response(JSON.stringify({
        matches: [
          { work_id: 701, rusname: 'Угроза возвращения', all_autor_rusname: 'Эдмонд Гамильтон', year: 1955, rating: [7.1], markcount: 50 },
          { work_id: 702, rusname: 'Угроза возвращения', all_autor_rusname: 'Виталий Останин', year: 2019, rating: [7.4], markcount: 30 }
        ]
      }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const notFoundRes = await getBookFantlabData(
    { id: 'f_unrelated', title: 'Угроза возвращения', authors: 'Имп Алексей' },
    { fetchImpl: unrelatedFetch }
  );
  assert.equal(notFoundRes.status, 'not_found');
  assert.deepEqual(notFoundRes.candidates, []);

  // 2. Series-prefixed title with matching author + unrelated authors -> auto-links the matching one
  const seriesFetch = async (url) => {
    const u = String(url);
    if (u.includes('/search-works.json')) {
      return new Response(JSON.stringify({
        matches: [
          { work_id: 801, rusname: 'Путь Орла. Книга 5. Угроза возвращения', all_autor_rusname: 'Алексей Имп', year: 2024, rating: [8.2], markcount: 90 },
          { work_id: 802, rusname: 'Угроза возвращения', all_autor_rusname: 'Эдмонд Гамильтон', year: 1955, rating: [7.1], markcount: 50 }
        ]
      }), { status: 200 });
    }
    if (u.endsWith('/work/801')) {
      return new Response(JSON.stringify({
        work_id: 801,
        work_name: 'Путь Орла. Книга 5. Угроза возвращения',
        work_type: 'роман',
        work_year: 2024,
        rating: { rating: '8.20', voters: 90 },
        authors: [{ id: 10, name: 'Алексей Имп' }]
      }), { status: 200 });
    }
    if (u.includes('/work/801/responses')) {
      return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const linkedRes = await getBookFantlabData(
    { id: 'f_series', title: 'Угроза возвращения', authorsList: [{ name: 'имп,алексей', displayName: 'Имп Алексей' }] },
    { fetchImpl: seriesFetch }
  );
  assert.equal(linkedRes.status, 'linked');
  assert.equal(linkedRes.work.workId, 801);

  // 3. Query 1 ("Град обреченный Стругацкий Аркадий") returns ONLY excerpt work943843 (36 voters),
  //    title-only Query 2 ("Град обреченный") returns main novel work564 (6669 voters, "Аркадий и Борис Стругацкие")
  //    -> merges both and auto-links work564!
  const strugatskyFetch = async (url) => {
    const u = String(url);
    if (u.includes('/search-works.json')) {
      const qParam = decodeURIComponent(u.split('q=')[1] || '');
      if (qParam !== 'Град обреченный') {
        return new Response(JSON.stringify({
          matches: [
            { work_id: 943843, rusname: '«Град обреченный»', all_autor_rusname: 'Борис Стругацкий', name_show_im: 'отрывок', year: 1988, rating: [6.13], markcount: 36 }
          ]
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        matches: [
          { work_id: 943843, rusname: '«Град обреченный»', all_autor_rusname: 'Борис Стругацкий', name_show_im: 'отрывок', year: 1988, rating: [6.13], markcount: 36 },
          { work_id: 564, rusname: 'Град обреченный', all_autor_rusname: 'Аркадий и Борис Стругацкие', name_show_im: 'роман', year: 1972, rating: [8.49], markcount: 6669 }
        ]
      }), { status: 200 });
    }
    if (u.endsWith('/work/564')) {
      return new Response(JSON.stringify({
        work_id: 564,
        work_name: 'Град обреченный',
        work_type: 'роман',
        work_year: 1972,
        rating: { rating: '8.49', voters: 6669 },
        authors: [{ id: 1, name: 'Аркадий и Борис Стругацкие' }]
      }), { status: 200 });
    }
    if (u.includes('/work/564/responses')) {
      return new Response(JSON.stringify({ total_count: 400, items: [] }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const strugatskyRes = await getBookFantlabData(
    { id: 'f_grad', title: 'Град обреченный', authors: 'Стругацкий Аркадий Натанович, Стругацкий Борис Натанович' },
    { fetchImpl: strugatskyFetch }
  );
  assert.equal(strugatskyRes.status, 'linked');
  assert.equal(strugatskyRes.work.workId, 564);
});
