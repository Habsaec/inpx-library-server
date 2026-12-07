/**
 * Telegram new-books announcements and chat registration helpers.
 */
import { config } from '../../config.js';
import {
  getTelegramSettings,
  resolveTelegramRuntimeConfig,
  resolveTelegramApiBase,
  getPublicBaseUrlSetting,
  registerTelegramChat,
  removeTelegramChat,
  syncTelegramChatsFromLinkedUsers,
  listTelegramAnnounceChats
} from '../../db.js';
import {
  TELEGRAM_DEFAULT_NEW_BOOKS_ANNOUNCE,
  TELEGRAM_DEFAULT_ANNOUNCE_BUTTONS,
  renderNewBooksAnnounceMessage
} from '../../telegram-bot-defaults.js';
import { botButtonsMarkup } from '../../telegram-bot-buttons.js';
import { logSystemEvent } from '../system-events.js';
import { esc, isTelegramChatGoneError } from './formatting.js';

const TG_MIN_INTERVAL_MS = 50;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function touchTelegramChat(chat) {
  if (!chat?.id) return;
  const title = chat.title
    || [chat.first_name, chat.last_name].filter(Boolean).join(' ')
    || chat.username
    || '';
  registerTelegramChat({
    chatId: String(chat.id),
    chatType: chat.type || 'private',
    title,
  });
}

export function resolveAnnounceBaseUrl() {
  const fromSetting = getPublicBaseUrlSetting() || String(config.publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (fromSetting) return fromSetting;
  const tmpl = String(getTelegramSettings().newBooksAnnounceTemplate || '');
  const embedded = tmpl.match(/\{\{(https?:\/\/[^}\s]+)\}\}/i);
  if (embedded?.[1]) {
    return embedded[1].replace(/\/library\/recent\/?$/i, '').replace(/\/+$/, '');
  }
  return '';
}

export function resolveNewBooksAnnounceTemplate() {
  const tg = getTelegramSettings();
  return String(tg.newBooksAnnounceTemplate || '').trim() || TELEGRAM_DEFAULT_NEW_BOOKS_ANNOUNCE;
}

export function buildNewBooksAnnounceMessage(count) {
  return renderNewBooksAnnounceMessage(resolveNewBooksAnnounceTemplate(), count, resolveAnnounceBaseUrl(), esc);
}

export async function sendTelegramHtmlWithToken(token, chatId, text, replyMarkup = null) {
  const res = await fetch(`${resolveTelegramApiBase()}/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: false,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  });
  return res.json();
}

export async function dispatchNewBooksAnnounce(
  { count, template = '', test = false, token: tokenOverride = '' } = {},
  { releasePollingSlot = async () => {} } = {}
) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n <= 0) return { sent: 0, skipped: true, reason: 'empty' };

  const tg = getTelegramSettings();
  if (!test && (!tg.enabled || !tg.newBooksAnnounceEnabled)) {
    return { sent: 0, skipped: true, reason: 'disabled' };
  }

  const token = String(tokenOverride || resolveTelegramRuntimeConfig().token || '').trim();
  if (!token) {
    return { sent: 0, skipped: true, reason: 'no_token' };
  }

  syncTelegramChatsFromLinkedUsers();
  const chats = listTelegramAnnounceChats();
  if (!chats.length) {
    return { sent: 0, skipped: true, reason: 'no_chats' };
  }

  const tmpl = String(template || '').trim() || resolveNewBooksAnnounceTemplate();
  const text = renderNewBooksAnnounceMessage(tmpl, n, resolveAnnounceBaseUrl(), esc);
  const announceMarkup = botButtonsMarkup(tg.announceButtons || TELEGRAM_DEFAULT_ANNOUNCE_BUTTONS, resolveAnnounceBaseUrl());
  await releasePollingSlot();
  let sent = 0;
  const errors = [];
  for (let i = 0; i < chats.length; i++) {
    const chat = chats[i];
    try {
      const result = await sendTelegramHtmlWithToken(token, chat.chatId, text, announceMarkup);
      if (result?.ok) {
        sent += 1;
      } else {
        const description = String(result?.description || 'unknown Telegram API error');
        errors.push({ chatId: chat.chatId, description });
        logSystemEvent('warn', 'telegram-bot', 'анонс новинок не доставлен в чат', {
          chatId: chat.chatId,
          description,
          test,
        });
        if (isTelegramChatGoneError(description)) {
          removeTelegramChat(chat.chatId);
        }
      }
    } catch (err) {
      errors.push({ chatId: chat.chatId, description: err.message });
      logSystemEvent('warn', 'telegram-bot', 'ошибка анонса новинок в чат', {
        chatId: chat.chatId,
        error: err.message,
        test,
      });
    }
    if (i + 1 < chats.length) {
      await sleep(TG_MIN_INTERVAL_MS);
    }
  }

  if (sent > 0) {
    logSystemEvent('info', 'telegram-bot', test ? 'тестовый анонс новинок отправлен' : 'анонс новинок отправлен', {
      count: n,
      chats: sent,
    });
  }
  return { sent, totalChats: chats.length, skipped: false, errors };
}
