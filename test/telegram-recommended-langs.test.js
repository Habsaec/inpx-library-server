import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { config } from '../src/config.js';
import { initDb, db, createUser, setTelegramSettings, setUserTelegramId } from '../src/db.js';
import { setUserContentLangs } from '../src/user-content-langs.js';
import { getRecommendedLibraryViewAsync, invalidateRecommendationsCache } from '../src/services/recommendations.js';
import { registerTelegramBotRoutes, startTelegramBot, stopTelegramBot } from '../src/services/telegram-bot.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForCalls(calls, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(calls)) return true;
    await sleep(15);
  }
  return predicate(calls);
}

test('Telegram /recommended applies the user content-language filter', async (t) => {
  initDb();
  const username = 'tg_recommended_langs_user';
  createUser({ username, password: 'TgRecLangs1!' });
  setUserTelegramId(username, '777201');
  setUserContentLangs(username, ['ru']);
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (9801, 'tg-rec-langs', 'folder', '/tmp/tg-rec-langs', 1)").run();
  const seriesId = Number(db.prepare(`
    INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES ('tg-rec-saga', 'TG Rec Saga', 'tg rec saga', 'tg rec saga', 2)
  `).run().lastInsertRowid);
  const insertBook = db.prepare(`
    INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, ?, 'Author', '', 'TG Rec Saga', '1', ?, '', 'tg rec saga', 0, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', ?, '', 4, 9801)
  `);
  insertBook.run('tg-rec-langs-ru', 'TG-REC-RU-TOKEN', 'tg-rec-ru', 'tg-rec-ru', 'tg-rec-langs-ru.fb2', 'tg-rec-langs-ru', 'ru');
  insertBook.run('tg-rec-langs-en', 'TG-REC-EN-TOKEN', 'tg-rec-en', 'tg-rec-en', 'tg-rec-langs-en.fb2', 'tg-rec-langs-en', 'en');
  for (const id of ['tg-rec-langs-ru', 'tg-rec-langs-en']) {
    db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run(id, seriesId, '1');
  }
  db.prepare('INSERT INTO favorite_series (username, series_id) VALUES (?, ?)').run(username, seriesId);
  invalidateRecommendationsCache(username);
  const pool = await getRecommendedLibraryViewAsync({ username, page: 1, pageSize: 20 }, { waitMs: 20_000 });
  assert.equal(pool.computing, false);
  assert.deepEqual(new Set(pool.items.map((book) => book.id)), new Set(['tg-rec-langs-ru', 'tg-rec-langs-en']), 'unfiltered pool has both languages');

  const tgCalls = [];
  const mockTg = express();
  mockTg.use(express.json());
  mockTg.post('/bot:token/:method', (req, res) => {
    tgCalls.push({ method: req.params.method, body: req.body || {} });
    if (req.params.method === 'getMe') return res.json({ ok: true, result: { id: 1, is_bot: true, username: 'test_inpx_bot' } });
    res.json({ ok: true, result: { message_id: tgCalls.length } });
  });
  const tgServer = await new Promise((resolve) => { const s = http.createServer(mockTg).listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => tgServer.close());
  const prevWebhookUrl = config.telegramWebhookUrl;
  const prevWebhookSecret = config.telegramWebhookSecret;
  config.telegramWebhookUrl = 'https://example.test/telegram/webhook';
  config.telegramWebhookSecret = 'hook-secret';
  setTelegramSettings({ enabled: true, token: '123456:test-token', apiUrl: `http://127.0.0.1:${tgServer.address().port}`, accessMode: 'linked' });
  const app = express();
  app.use(express.json());
  registerTelegramBotRoutes(app);
  const appServer = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => {
    stopTelegramBot();
    config.telegramWebhookUrl = prevWebhookUrl;
    config.telegramWebhookSecret = prevWebhookSecret;
    appServer.close();
    stopQueryWorker();
  });
  const base = `http://127.0.0.1:${appServer.address().port}`;
  await startTelegramBot();
  const res = await fetch(`${base}/telegram/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
    body: JSON.stringify({
      update_id: 1,
      message: { message_id: 1, from: { id: 777201, username: 'tg_rec_langs', first_name: 'Rec' }, chat: { id: 777201, type: 'private' }, text: '/recommended' }
    })
  });
  assert.equal(res.status, 200);
  assert.equal(await waitForCalls(tgCalls, () => tgCalls.some((c) => c.method === 'sendMessage'
    && JSON.stringify(c.body).includes('TG-REC-RU-TOKEN'))), true, 'the ru recommendation was sent');
  await sleep(100);
  const text = tgCalls.filter((c) => c.method === 'sendMessage').map((c) => JSON.stringify(c.body)).join('\n');
  assert.equal(text.includes('TG-REC-EN-TOKEN'), false, 'Telegram /recommended must hide the en book outside content languages');
});
