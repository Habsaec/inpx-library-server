import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { config } from '../src/config.js';
import {
  initDb, db, setSetting, createUser, deleteUser, createShelf, addBookToShelf,
  setTelegramSettings, setUserTelegramId,
} from '../src/db.js';
import {
  registerTelegramBotRoutes, startTelegramBot, stopTelegramBot,
} from '../src/services/telegram-bot.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

test('Telegram private-shelf download buttons are bound to the shelf owner', async () => {
  initDb();
  const owner = 'audit_tg_owner';
  const other = 'audit_tg_other';
  const sourceId = 99441;
  const bookId = 'audit-private-1';
  try { deleteUser(owner); } catch { /* absent */ }
  try { deleteUser(other); } catch { /* absent */ }
  createUser({ username: owner, password: 'TgShelfPass1!' });
  createUser({ username: other, password: 'TgShelfPass1!' });
  setUserTelegramId(owner, '777101');
  setUserTelegramId(other, '777102');
  const booksDir = `${config.dataDir}/books`;
  fs.mkdirSync(booksDir, { recursive: true });
  const uniqueBody = 'OWNER-PRIVATE-CONTENT-6df02a5f';
  fs.writeFileSync(`${booksDir}/priv1.fb2`, `<?xml version="1.0" encoding="utf-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>PRIVATE-BOOK-TOKEN-1</book-title></title-info></description><body><section><p>${uniqueBody}</p></section></body></FictionBook>`);
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (?, 'tg-privacy-src', 'folder', ?, 1)").run(sourceId, booksDir);
  db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
    series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
    file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, 'PRIVATE-BOOK-TOKEN-1', 'Author,One', 'sf', '', '', 'private-book-token-1', '', '', 0,
    'private-book-token-1', '', '', '', '', 'priv1', '', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 4, ?)`).run(bookId, bookId, sourceId);
  const shelfId = Number(createShelf(owner, 'PRIVATE-SHELF-ALPHA'));
  addBookToShelf(shelfId, bookId);

  const tgCalls = [];
  let nextMessageId = 1000;
  const mockTg = express();
  mockTg.post('/bot:token/:method', express.raw({ type: '*/*', limit: '20mb' }), (req, res) => {
    const method = req.params.method;
    const contentType = String(req.headers['content-type'] || '');
    let body = null;
    let raw = '';
    if (contentType.includes('application/json')) {
      body = JSON.parse(Buffer.from(req.body || '').toString('utf8') || '{}');
    } else {
      raw = Buffer.from(req.body || '').toString('latin1');
      body = raw;
    }
    tgCalls.push({ method, body, raw });
    if (method === 'getMe') return res.json({ ok: true, result: { id: 1, is_bot: true, username: 'test_inpx_bot' } });
    if (method === 'getChat') return res.json({ ok: true, result: { id: 1, type: 'supergroup' } });
    res.json({ ok: true, result: method === 'answerCallbackQuery' ? true : { message_id: ++nextMessageId } });
  });
  const tgServer = await new Promise((resolve) => { const s = http.createServer(mockTg).listen(0, '127.0.0.1', () => resolve(s)); });
  const prevWebhookUrl = config.telegramWebhookUrl;
  const prevWebhookSecret = config.telegramWebhookSecret;
  config.telegramWebhookUrl = 'https://example.test/telegram/webhook';
  config.telegramWebhookSecret = 'hook-secret';
  setTelegramSettings({ enabled: true, token: '123456:test-token', apiUrl: `http://127.0.0.1:${tgServer.address().port}`, accessMode: 'linked' });
  const app = express();
  app.use(express.json());
  registerTelegramBotRoutes(app);
  const appServer = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
  let uid = 1;
  const sendUpdate = (body) => fetch(`http://127.0.0.1:${appServer.address().port}/telegram/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
    body: JSON.stringify(body),
  });
  try {
    await startTelegramBot();
    const groupChat = { id: -100777, type: 'supergroup', title: 'Group' };
    const user = (id, username) => ({ id, username, first_name: username });
    const sendMessage = async (from, text) => {
      const res = await sendUpdate({ update_id: uid++, message: { message_id: uid, from, chat: groupChat, text } });
      assert.equal(res.status, 200);
    };
    const sendCallback = async (from, data) => {
      const res = await sendUpdate({ update_id: uid++, callback_query: { id: `cb-${uid}`, from, message: { message_id: uid, chat: groupChat }, data } });
      assert.equal(res.status, 200);
    };
    const parseBody = (call) => {
      if (call.body && typeof call.body === 'object' && !Buffer.isBuffer(call.body)) return call.body;
      try { return JSON.parse(call.body); } catch { return null; }
    };

    const beforeShelves = tgCalls.length;
    await sendMessage(user(777101, 'owner_tg'), '/shelves');
    assert.equal(await waitFor(() => tgCalls.slice(beforeShelves).some((c) => c.method === 'sendMessage' && JSON.stringify(parseBody(c)?.reply_markup || {}).includes('fa:'))), true);
    const shelfCall = tgCalls.slice(beforeShelves).find((c) => c.method === 'sendMessage' && JSON.stringify(parseBody(c)?.reply_markup || {}).includes('fa:'));
    const shelfData = parseBody(shelfCall).reply_markup.inline_keyboard.flat().find((b) => String(b.callback_data).startsWith('fa:')).callback_data;

    const beforeOwnerFa = tgCalls.length;
    await sendCallback(user(777101, 'owner_tg'), shelfData);
    assert.equal(await waitFor(() => tgCalls.slice(beforeOwnerFa).some((c) => c.method === 'sendMessage' && JSON.stringify(parseBody(c)?.reply_markup || {}).includes('dl:'))), true);
    const card = tgCalls.slice(beforeOwnerFa).find((c) => c.method === 'sendMessage' && JSON.stringify(parseBody(c)?.reply_markup || {}).includes('dl:'));
    const cardBody = parseBody(card);
    assert.ok(JSON.stringify(cardBody).includes('PRIVATE-BOOK-TOKEN-1'));
    const dlButton = cardBody.reply_markup.inline_keyboard.flat().find((b) => /FB2/.test(b.text) && !/ZIP/.test(b.text));
    assert.ok(dlButton);

    const beforeForeignDl = tgCalls.length;
    await sendCallback(user(777102, 'other_tg'), dlButton.callback_data);
    await sleep(250);
    const foreignMethods = tgCalls.slice(beforeForeignDl).map((c) => c.method);
    assert.equal(foreignMethods.includes('sendDocument'), false, 'foreign user must not receive the private book');
    assert.equal(tgCalls.slice(beforeForeignDl).some((c) => c.raw?.includes(uniqueBody)), false);
    assert.equal(foreignMethods.includes('answerCallbackQuery'), true);

    const beforeOwnerDl = tgCalls.length;
    await sendCallback(user(777101, 'owner_tg'), dlButton.callback_data);
    assert.equal(await waitFor(() => tgCalls.slice(beforeOwnerDl).some((c) => c.method === 'sendDocument'), 10000), true);
    const docCall = tgCalls.slice(beforeOwnerDl).find((c) => c.method === 'sendDocument');
    assert.equal(docCall.raw.includes(uniqueBody), true, 'the owner still receives the private book content');
  } finally {
    stopTelegramBot();
    config.telegramWebhookUrl = prevWebhookUrl;
    config.telegramWebhookSecret = prevWebhookSecret;
    await new Promise((resolve) => appServer.close(resolve));
    await new Promise((resolve) => tgServer.close(resolve));
    stopQueryWorker();
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    try { deleteUser(owner); } catch { /* absent */ }
    try { deleteUser(other); } catch { /* absent */ }
    fs.rmSync(booksDir, { recursive: true, force: true });
  }
});

test('Telegram bot blocks unlinked downloads when anonymous_samples_only is enabled', async () => {
  initDb();
  const linkedUser = 'audit_tg_linked_sample';
  const sourceId = 99442;
  const bookId = 'audit-sample-tg-1';
  try { deleteUser(linkedUser); } catch { /* absent */ }
  createUser({ username: linkedUser, password: 'TgSamplePass1!' });
  setUserTelegramId(linkedUser, '888101');
  const booksDir = `${config.dataDir}/books-tg-sample`;
  fs.mkdirSync(booksDir, { recursive: true });
  const uniqueBody = 'TG-FULL-BOOK-SECRET-9e12ab34';
  fs.writeFileSync(`${booksDir}/tgopen1.fb2`, `<?xml version="1.0" encoding="utf-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>TG-SAMPLE-LOCK-BOOK</book-title></title-info></description><body><section><p>${uniqueBody}</p></section></body></FictionBook>`);
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (?, 'tg-sample-src', 'folder', ?, 1)").run(sourceId, booksDir);
  db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
    series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
    file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, 'TG-SAMPLE-LOCK-BOOK', 'Author,Two', 'sf', '', '', 'tg-sample-lock-book', '', '', 0,
    'tg-sample-lock-book', '', '', '', '', 'tgopen1', '', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 4, ?)`).run(bookId, bookId, sourceId);

  const tgCalls = [];
  let nextMessageId = 2000;
  const mockTg = express();
  mockTg.post('/bot:token/:method', express.raw({ type: '*/*', limit: '20mb' }), (req, res) => {
    const method = req.params.method;
    const contentType = String(req.headers['content-type'] || '');
    const body = contentType.includes('application/json')
      ? JSON.parse(Buffer.from(req.body || '').toString('utf8') || '{}')
      : Buffer.from(req.body || '').toString('latin1');
    const raw = typeof body === 'string' ? body : '';
    tgCalls.push({ method, body, raw });
    if (method === 'getMe') return res.json({ ok: true, result: { id: 1, is_bot: true, username: 'test_inpx_bot' } });
    if (method === 'getChat') return res.json({ ok: true, result: { id: 1, type: 'supergroup' } });
    res.json({ ok: true, result: method === 'answerCallbackQuery' ? true : { message_id: ++nextMessageId } });
  });
  const tgServer = await new Promise((resolve) => { const s = http.createServer(mockTg).listen(0, '127.0.0.1', () => resolve(s)); });
  const prevWebhookUrl = config.telegramWebhookUrl;
  const prevWebhookSecret = config.telegramWebhookSecret;
  config.telegramWebhookUrl = 'https://example.test/telegram/webhook';
  config.telegramWebhookSecret = 'hook-secret';
  setSetting('anonymous_samples_only', '1');
  setTelegramSettings({ enabled: true, token: '123456:test-token', apiUrl: `http://127.0.0.1:${tgServer.address().port}`, accessMode: 'open' });
  const app = express();
  app.use(express.json());
  registerTelegramBotRoutes(app);
  const appServer = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
  let uid = 500;
  const sendUpdate = (body) => fetch(`http://127.0.0.1:${appServer.address().port}/telegram/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
    body: JSON.stringify(body),
  });
  const parseBody = (call) => (call.body && typeof call.body === 'object' ? call.body : null);
  try {
    await startTelegramBot();
    const anonUser = { id: 888999, username: 'anon_tg', first_name: 'Anon' };
    const linkedTg = { id: 888101, username: 'linked_tg', first_name: 'Linked' };
    const privateChat = { id: 888999, type: 'private' };
    const groupChat = { id: -100888, type: 'supergroup', title: 'Open Group' };

    // 1. Private chat for an unlinked user: search → open books list ('sm:b') → card hides dl: buttons and shows link-account hint.
    const beforePriv = tgCalls.length;
    assert.equal((await sendUpdate({ update_id: uid++, message: { message_id: uid, from: anonUser, chat: privateChat, text: 'TG-SAMPLE-LOCK-BOOK' } })).status, 200);
    assert.equal(await waitFor(() => tgCalls.slice(beforePriv).some((c) => c.method === 'sendMessage' && JSON.stringify(parseBody(c)?.reply_markup || {}).includes('sm:b'))), true);
    const beforePrivCard = tgCalls.length;
    assert.equal((await sendUpdate({ update_id: uid++, callback_query: { id: `cb-${uid}`, from: anonUser, message: { message_id: uid, chat: privateChat }, data: 'sm:b' } })).status, 200);
    const isPrivBookCard = (c) => c.method === 'sendMessage' && String(parseBody(c)?.text || '').includes('TG-SAMPLE-LOCK-BOOK') && !String(parseBody(c)?.text || '').startsWith('🔍');
    assert.equal(await waitFor(() => tgCalls.slice(beforePrivCard).some(isPrivBookCard)), true);
    const privCard = tgCalls.slice(beforePrivCard).find(isPrivBookCard);
    assert.equal(JSON.stringify(parseBody(privCard)?.reply_markup || {}).includes('dl:'), false, 'unlinked private card must not expose download buttons');
    assert.match(parseBody(privCard)?.text || '', /привяжите аккаунт/i);

    // 2. Group chat card has dl: buttons for linked members, but unlinked callback is refused.
    const beforeGrp = tgCalls.length;
    assert.equal((await sendUpdate({ update_id: uid++, message: { message_id: uid, from: linkedTg, chat: groupChat, text: 'TG-SAMPLE-LOCK-BOOK' } })).status, 200);
    assert.equal(await waitFor(() => tgCalls.slice(beforeGrp).some((c) => c.method === 'sendMessage' && JSON.stringify(parseBody(c)?.reply_markup || {}).includes('sm:b'))), true);
    const beforeGrpCard = tgCalls.length;
    assert.equal((await sendUpdate({ update_id: uid++, callback_query: { id: `cb-${uid}`, from: linkedTg, message: { message_id: uid, chat: groupChat }, data: 'sm:b' } })).status, 200);
    assert.equal(await waitFor(() => tgCalls.slice(beforeGrpCard).some((c) => c.method === 'sendMessage' && JSON.stringify(parseBody(c)?.reply_markup || {}).includes('dl:'))), true);
    const grpCard = tgCalls.slice(beforeGrpCard).find((c) => c.method === 'sendMessage' && JSON.stringify(parseBody(c)?.reply_markup || {}).includes('dl:'));
    const dlButton = parseBody(grpCard).reply_markup.inline_keyboard.flat().find((b) => String(b.callback_data || '').startsWith('dl:'));
    assert.ok(dlButton);

    const beforeAnonCb = tgCalls.length;
    assert.equal((await sendUpdate({ update_id: uid++, callback_query: { id: `cb-${uid}`, from: anonUser, message: { message_id: uid, chat: groupChat }, data: dlButton.callback_data } })).status, 200);
    await sleep(250);
    const anonCalls = tgCalls.slice(beforeAnonCb);
    assert.equal(anonCalls.some((c) => c.method === 'sendDocument'), false, 'unlinked user must not receive full book');
    assert.equal(anonCalls.some((c) => c.raw?.includes(uniqueBody)), false);
    assert.equal(anonCalls.some((c) => c.method === 'answerCallbackQuery' && /привязки аккаунта/i.test(String(parseBody(c)?.text || ''))), true);

    // 3. Linked user can still download via the same button.
    const beforeLinkedCb = tgCalls.length;
    assert.equal((await sendUpdate({ update_id: uid++, callback_query: { id: `cb-${uid}`, from: linkedTg, message: { message_id: uid, chat: groupChat }, data: dlButton.callback_data } })).status, 200);
    assert.equal(await waitFor(() => tgCalls.slice(beforeLinkedCb).some((c) => c.method === 'sendDocument'), 10000), true);
    assert.equal(tgCalls.slice(beforeLinkedCb).some((c) => c.raw?.includes(uniqueBody)), true);
  } finally {
    setSetting('anonymous_samples_only', '0');
    stopTelegramBot();
    config.telegramWebhookUrl = prevWebhookUrl;
    config.telegramWebhookSecret = prevWebhookSecret;
    await new Promise((resolve) => appServer.close(resolve));
    await new Promise((resolve) => tgServer.close(resolve));
    stopQueryWorker();
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    try { deleteUser(linkedUser); } catch { /* absent */ }
    fs.rmSync(booksDir, { recursive: true, force: true });
  }
});
