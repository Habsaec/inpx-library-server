/**
 * The webhook body chooses the Telegram user/chat, so an unauthenticated POST must never reach
 * handleUpdate. Without an env secret the bot now generates one and registers it with setWebhook.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, setMeta } from '../src/db.js';
import { config } from '../src/config.js';
import { handleTelegramWebhook } from '../src/services/telegram-bot.js';

initDb();

function fakeRes() {
  return {
    status: 0,
    sendStatus(code) {
      this.status = code;
      return this;
    },
  };
}

test('an unauthenticated webhook is rejected even when no secret is configured', async () => {
  const prev = config.telegramWebhookSecret;
  config.telegramWebhookSecret = '';
  setMeta('telegram_webhook_secret', '');
  try {
    const res = fakeRes();
    await handleTelegramWebhook({ headers: {}, body: { update_id: 1 } }, res);
    assert.equal(res.status, 503, 'no configured secret means the endpoint is closed');
  } finally {
    config.telegramWebhookSecret = prev;
  }
});

test('a wrong webhook secret is rejected before the update is read', async () => {
  const prev = config.telegramWebhookSecret;
  config.telegramWebhookSecret = 'right-secret';
  try {
    const res = fakeRes();
    await handleTelegramWebhook({
      headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
      body: { update_id: 1 },
    }, res);
    assert.equal(res.status, 403);
  } finally {
    config.telegramWebhookSecret = prev;
  }
});
