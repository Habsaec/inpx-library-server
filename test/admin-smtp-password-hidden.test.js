import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, setSmtpSettings, getSmtpSettings } from '../src/db.js';
import { registerAdminCommunicationRoutes } from '../src/routes/admin/communications.js';
import { renderAdminSmtp } from '../src/templates/admin/integrations.js';

test('SMTP admin page never renders the stored password and a blank pass preserves it', async (t) => {
  initDb();
  const SECRET = 'SuperSecret-App-Password-123';
  setSmtpSettings({ host: 'smtp.example.test', port: 587, secure: false, user: 'mailer', pass: SECRET, from: 'lib@example.test' });
  const html = renderAdminSmtp({
    user: { username: 'admin', role: 'admin' },
    stats: {}, indexStatus: {}, csrfToken: 'tok',
    smtp: { host: 'smtp.example.test', user: 'mailer', from: 'lib@example.test', hasPassword: true }
  });
  assert.equal(html.includes(SECRET), false, 'decrypted SMTP password must not appear in HTML');
  assert.match(html, /name="pass" value=""/);
  assert.match(html, /saved .* leave blank|сохранён .* оставьте пустым/i);

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => { req.user = { username: 'admin', role: 'admin' }; next(); });
  registerAdminCommunicationRoutes(app, {
    getCachedStats: () => ({}), renderAdminTelegram: () => '', restartTelegramBot: () => {},
    isTelegramBotRunning: () => false, testAnnounceNewBooksInTelegram: async () => ({})
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (fields) => fetch(`${base}/admin/smtp`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(), redirect: 'manual'
  });
  const blank = await post({ host: 'smtp.example.test', port: '587', user: 'mailer', from: 'lib@example.test', pass: '' });
  assert.equal(blank.status, 302);
  assert.equal(getSmtpSettings().pass, SECRET, 'a blank password field keeps the stored password');
  const changed = await post({ host: 'smtp.example.test', port: '587', user: 'mailer', from: 'lib@example.test', pass: 'New-App-Password-456' });
  assert.equal(changed.status, 302);
  assert.equal(getSmtpSettings().pass, 'New-App-Password-456', 'a non-empty password replaces the stored one');
  const htmlSaved = renderAdminSmtp({
    user: { username: 'admin', role: 'admin' }, stats: {}, indexStatus: {}, csrfToken: 'tok',
    smtp: { hasPassword: true }
  });
  assert.ok(htmlSaved.includes('name="clearPass"'), 'an explicit clear control exists for the saved password');
  const cleared = await post({ host: 'smtp.example.test', port: '587', user: 'mailer', from: 'lib@example.test', pass: '', clearPass: '1' });
  assert.equal(cleared.status, 302);
  assert.equal(getSmtpSettings().pass, '', 'checking clearPass deletes the stored SMTP password');

  setSmtpSettings({ host: 'good.example.test', port: 587, secure: false, user: 'good-user', pass: SECRET, from: 'lib@example.test' });
  const tested = await post({ host: '127.0.0.1', port: '1', user: 'bad-user', from: 'bad@example.test', pass: '', test: '1' });
  assert.equal(tested.status, 302);
  assert.equal(getSmtpSettings().host, 'good.example.test', 'a failed test connection must not overwrite working settings');
  assert.equal(getSmtpSettings().port, 587);
  assert.equal(getSmtpSettings().user, 'good-user');
  assert.equal(getSmtpSettings().pass, SECRET);
});
