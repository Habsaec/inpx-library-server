/**
 * Integration smoke test of `src/services/telegram-bot.js` webhook transport and
 * command handlers against a local mock Telegram Bot API server (no network access).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { config } from '../src/config.js';
import { initDb, db, setTelegramSettings, setUserTelegramId } from '../src/db.js';
import {
  registerTelegramBotRoutes,
  startTelegramBot,
  stopTelegramBot,
  isTelegramBotRunning
} from '../src/services/telegram-bot.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForCalls(calls, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(calls)) return true;
    await sleep(15);
  }
  return predicate(calls);
}

test('telegram-bot webhook validates secrets and handles core commands', async (t) => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'books', 'authors', 'series_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES ('s1:1', 'Тестовая книга', 'Автор Тестовый', 'sf', '', '1', 'тестовая книга', '', '', 1,
      'тестовая книга', 'автор тестовый', '', '', '', 'b1', '', 1000, '1', 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `).run();

  const tgCalls = [];
  const mockTg = express();
  mockTg.use(express.json());
  mockTg.post('/bot:token/:method', (req, res) => {
    tgCalls.push({ method: req.params.method, body: req.body || {} });
    if (req.params.method === 'getMe') {
      return res.json({ ok: true, result: { id: 1, is_bot: true, username: 'test_inpx_bot' } });
    }
    res.json({ ok: true, result: { message_id: tgCalls.length } });
  });
  const tgServer = await new Promise((resolve) => {
    const s = http.createServer(mockTg).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => tgServer.close());
  const mockApiUrl = `http://127.0.0.1:${tgServer.address().port}`;

  const prevWebhookUrl = config.telegramWebhookUrl;
  const prevWebhookSecret = config.telegramWebhookSecret;
  config.telegramWebhookUrl = 'https://example.test/telegram/webhook';
  config.telegramWebhookSecret = 'hook-secret';
  setTelegramSettings({
    enabled: true,
    token: '123456:test-token',
    apiUrl: mockApiUrl,
    accessMode: 'linked'
  });
  setUserTelegramId('admin', '777001');

  const app = express();
  app.use(express.json());
  registerTelegramBotRoutes(app);
  const appServer = await new Promise((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    stopTelegramBot();
    config.telegramWebhookUrl = prevWebhookUrl;
    config.telegramWebhookSecret = prevWebhookSecret;
    appServer.close();
    stopQueryWorker();
  });
  const base = `http://127.0.0.1:${appServer.address().port}`;

  const sendUpdate = (body, secret = 'hook-secret') => fetch(`${base}/telegram/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(secret ? { 'x-telegram-bot-api-secret-token': secret } : {})
    },
    body: JSON.stringify(body)
  });

  // Before bot is started: 503
  assert.equal((await sendUpdate({ update_id: 1 })).status, 503);

  await startTelegramBot();
  assert.equal(isTelegramBotRunning(), true);
  assert.ok(tgCalls.some((c) => c.method === 'setWebhook'), 'webhook mode registers webhook');

  // Wrong secret -> 403
  assert.equal((await sendUpdate({ update_id: 2 }, 'wrong-secret')).status, 403);

  const commands = ['/start', '/help', '/me', '/new', '/shelves', '/favorites', '/want', '/recommended', '/search Тестовая', '/author Автор', 'Тестовая'];
  let uid = 10;
  for (const text of commands) {
    const beforeCount = tgCalls.filter((c) => c.method === 'sendMessage').length;
    const res = await sendUpdate({
      update_id: ++uid,
      message: {
        message_id: uid,
        from: { id: 777001, username: 'admin_tg', first_name: 'Admin' },
        chat: { id: 777001, type: 'private' },
        text
      }
    });
    assert.equal(res.status, 200, `webhook accepted ${text}`);
    assert.equal(
      await waitForCalls(tgCalls, (list) => list.filter((c) => c.method === 'sendMessage').length > beforeCount),
      true,
      `bot replied to "${text}"`
    );
  }

  // Unlinked user gets a polite response instead of crashing
  const beforeUnlinked = tgCalls.filter((c) => c.method === 'sendMessage').length;
  assert.equal((await sendUpdate({
    update_id: ++uid,
    message: {
      message_id: uid,
      from: { id: 999999, username: 'stranger', first_name: 'Stranger' },
      chat: { id: 999999, type: 'private' },
      text: '/start'
    }
  })).status, 200);
  assert.equal(
    await waitForCalls(tgCalls, (list) => list.filter((c) => c.method === 'sendMessage').length > beforeUnlinked),
    true,
    'bot replied to unlinked user'
  );

  stopTelegramBot();
  assert.equal(isTelegramBotRunning(), false);
});
