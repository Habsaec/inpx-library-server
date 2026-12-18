/**
 * Integration test: private Telegram shelf entries/state must only be opened or paged by their linked owner.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { config } from '../src/config.js';
import { initDb, db, createUser, createShelf, addBookToShelf, setTelegramSettings, setUserTelegramId } from '../src/db.js';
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

test('another linked Telegram user cannot open or page a private shelf via callback buttons', async (t) => {
  initDb();
  const owner = 'tg_shelf_owner';
  const other = 'tg_shelf_other';
  createUser({ username: owner, password: 'TgShelfPass1!' });
  createUser({ username: other, password: 'TgShelfPass1!' });
  setUserTelegramId(owner, '777101');
  setUserTelegramId(other, '777102');
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (1, 'tg-privacy-src', 'folder', '/tmp/tg-privacy-src', 1)").run();
  const insertBook = db.prepare(`
    INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, ?, 'Author', '', '', '', ?, '', '', 0, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 4, 1)
  `);
  const shelfId = Number(createShelf(owner, 'PRIVATE-SHELF-ALPHA'));
  for (let i = 1; i <= 11; i += 1) {
    const id = `tg-private-${i}`;
    insertBook.run(id, `PRIVATE-BOOK-TOKEN-${i}`, `private ${i}`, `private ${i}`, `${id}.fb2`, id);
    addBookToShelf(shelfId, id);
  }

  const tgCalls = [];
  const mockTg = express();
  mockTg.use(express.json());
  mockTg.post('/bot:token/:method', (req, res) => {
    tgCalls.push({ method: req.params.method, body: req.body || {} });
    if (req.params.method === 'getMe') return res.json({ ok: true, result: { id: 1, is_bot: true, username: 'test_inpx_bot' } });
    res.json({ ok: true, result: req.params.method === 'answerCallbackQuery' ? true : { message_id: tgCalls.length } });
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
  let uid = 1;
  const sendUpdate = (body) => fetch(`${base}/telegram/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
    body: JSON.stringify(body)
  });
  await startTelegramBot();
  const groupChat = { id: -100777, type: 'supergroup', title: 'Group' };
  const user = (id, username) => ({ id, username, first_name: username });
  const sendMessage = async (from, text) => {
    const res = await sendUpdate({ update_id: uid++, message: { message_id: uid, from, chat: groupChat, text } });
    assert.equal(res.status, 200);
  };
  const sendCallback = async (from, data) => {
    const res = await sendUpdate({
      update_id: uid++,
      callback_query: { id: `cb-${uid}`, from, message: { message_id: uid, chat: groupChat }, data }
    });
    assert.equal(res.status, 200);
  };
  const newMessages = (before) => tgCalls.slice(before).filter((c) => c.method === 'sendMessage').map((c) => JSON.stringify(c.body));
  const privateLeak = (before) => newMessages(before).some((m) => m.includes('PRIVATE-SHELF-ALPHA') || m.includes('PRIVATE-BOOK-TOKEN'));

  // Owner asks for shelves in the group; get the private shelf's inline button.
  const beforeShelves = tgCalls.length;
  await sendMessage(user(777101, 'owner_tg'), '/shelves');
  assert.equal(await waitForCalls(tgCalls, () => tgCalls.slice(beforeShelves).some((c) => c.method === 'sendMessage'
    && JSON.stringify(c.body.reply_markup || {}).includes('fa:'))), true, 'shelves list with fa button sent');
  const shelfCall = tgCalls.slice(beforeShelves).find((c) => c.method === 'sendMessage' && JSON.stringify(c.body.reply_markup || {}).includes('fa:'));
  const shelfData = shelfCall.body.reply_markup.inline_keyboard.flat().find((b) => String(b.callback_data).startsWith('fa:')).callback_data;
  const faKey = shelfData.slice(3);

  // Another allowed user presses the owner's shelf button: no private messages may be sent.
  const beforeForeignFa = tgCalls.length;
  await sendCallback(user(777102, 'other_tg'), shelfData);
  await sleep(200);
  assert.equal(privateLeak(beforeForeignFa), false, 'foreign fa: callback must not expose the private shelf');
  assert.ok(tgCalls.slice(beforeForeignFa).some((c) => c.method === 'answerCallbackQuery'),
    'foreign callback is answered (denied)');

  // Owner opens the shelf (page 1), so the shared chat state now contains the owner's shelf state.
  const beforeOwnerFa = tgCalls.length;
  await sendCallback(user(777101, 'owner_tg'), shelfData);
  assert.equal(await waitForCalls(tgCalls, () => newMessages(beforeOwnerFa).some((m) => m.includes('PRIVATE-BOOK-TOKEN-1'))), true);
  assert.equal(privateLeak(beforeOwnerFa), true, 'owner sees their shelf');
  assert.equal(await waitForCalls(tgCalls, () => tgCalls.slice(beforeOwnerFa).some((c) => c.method === 'sendMessage'
    && JSON.stringify(c.body.reply_markup || {}).includes('"pgn"'))), true, 'shelf page 1 renders a next-page button');
  const pager = tgCalls.slice(beforeOwnerFa).find((c) => c.method === 'sendMessage' && JSON.stringify(c.body.reply_markup || {}).includes('"pgn"'));
  assert.ok(pager, 'shelf page 1 renders a next-page button');
  const pgnData = pager.body.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === 'pgn').callback_data;

  // The other user must not page the owner's shelf state either.
  const beforeForeignPgn = tgCalls.length;
  await sendCallback(user(777102, 'other_tg'), pgnData);
  await sleep(200);
  assert.equal(privateLeak(beforeForeignPgn), false, 'foreign pgn callback must not expose the private shelf page 2');
});
