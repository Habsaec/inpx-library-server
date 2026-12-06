import { config, parseTelegramApiBase } from '../config.js';

const TELEGRAM_ACCESS_MODES = new Set(['open', 'linked_only', 'whitelist_or_linked']);

export function createCommunicationsStore({ db, getSetting, setSetting, encryptValue, decryptValue }) {
  let _stmtTelegramSettingExists = null;

  function getSmtpSettings() {
    return {
      host: getSetting('smtp_host'),
      port: Number(getSetting('smtp_port')) || 587,
      secure: getSetting('smtp_secure') === '1',
      user: getSetting('smtp_user'),
      pass: decryptValue(getSetting('smtp_pass')),
      from: getSetting('smtp_from')
    };
  }

  function setSmtpSettings({ host, port, secure, user, pass, from }) {
    setSetting('smtp_host', host || '');
    setSetting('smtp_port', String(port || 587));
    setSetting('smtp_secure', secure ? '1' : '0');
    setSetting('smtp_user', user || '');
    setSetting('smtp_pass', pass ? encryptValue(pass) : '');
    setSetting('smtp_from', from || '');
  }

  function telegramSettingExists(key) {
    _stmtTelegramSettingExists ??= db.prepare('SELECT 1 AS ok FROM settings WHERE key = ? LIMIT 1');
    return Boolean(_stmtTelegramSettingExists.get(key));
  }

  function isTelegramAdminConfigured() {
    if (getSetting('telegram_configured') === '1') return true;
    return ['telegram_bot_token', 'telegram_allowed_users', 'telegram_enabled']
      .some((key) => telegramSettingExists(key));
  }

  function registerTelegramChat({ chatId, chatType = 'private', title = '' }) {
    const id = String(chatId ?? '').trim();
    if (!id) return;
    const type = String(chatType || 'private').trim() || 'private';
    const label = String(title || '').trim().slice(0, 255);
    db.prepare(`
      INSERT INTO telegram_chats(chat_id, chat_type, title, registered_at, last_seen_at, announce_enabled)
      VALUES(?, ?, ?, datetime('now'), datetime('now'), 1)
      ON CONFLICT(chat_id) DO UPDATE SET
        chat_type = excluded.chat_type,
        title = CASE WHEN excluded.title != '' THEN excluded.title ELSE telegram_chats.title END,
        last_seen_at = datetime('now')
    `).run(id, type, label);
  }

  function removeTelegramChat(chatId) {
    const id = String(chatId ?? '').trim();
    if (!id) return;
    db.prepare('DELETE FROM telegram_chats WHERE chat_id = ?').run(id);
  }

  function listTelegramAnnounceChats() {
    return db.prepare(`
      SELECT chat_id AS chatId, chat_type AS chatType, title, announce_enabled AS announceEnabled
      FROM telegram_chats
      WHERE announce_enabled = 1
      ORDER BY last_seen_at DESC
    `).all();
  }

  function countTelegramAnnounceChats() {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM telegram_chats WHERE announce_enabled = 1').get()?.n || 0);
  }

  function syncTelegramChatsFromLinkedUsers() {
    const rows = db.prepare(`
      SELECT telegram_id AS telegramId, username
      FROM users
      WHERE telegram_id IS NOT NULL AND TRIM(telegram_id) != ''
    `).all();
    for (const row of rows) {
      registerTelegramChat({
        chatId: String(row.telegramId),
        chatType: 'private',
        title: String(row.username || ''),
      });
    }
  }

  function getTelegramSettings() {
    const accessModeRaw = getSetting('telegram_access_mode') || 'whitelist_or_linked';
    return {
      adminConfigured: isTelegramAdminConfigured(),
      token: decryptValue(getSetting('telegram_bot_token')) || '',
      allowedUsers: getSetting('telegram_allowed_users'),
      accessMode: TELEGRAM_ACCESS_MODES.has(accessModeRaw) ? accessModeRaw : 'whitelist_or_linked',
      welcomeMessage: getSetting('telegram_welcome_message') || '',
      welcomeButtons: getSetting('telegram_welcome_buttons') || '',
      announceButtons: getSetting('telegram_announce_buttons') || '',
      profileDescription: getSetting('telegram_profile_description') || '',
      profileShortDescription: getSetting('telegram_profile_short_description') || '',
      newBooksAnnounceEnabled: getSetting('telegram_new_books_announce_enabled') === '1',
      newBooksAnnounceTemplate: getSetting('telegram_new_books_announce_template') || '',
      announceChatCount: countTelegramAnnounceChats(),
      apiUrl: getSetting('telegram_api_url') || '',
      enabled: getSetting('telegram_enabled') !== '0',
    };
  }

  function setTelegramSettings({
    token,
    allowedUsers,
    accessMode,
    enabled,
    welcomeMessage,
    welcomeButtons,
    announceButtons,
    profileDescription,
    profileShortDescription,
    newBooksAnnounceEnabled,
    newBooksAnnounceTemplate,
    apiUrl,
  }) {
    if (apiUrl !== undefined) {
      setSetting('telegram_api_url', parseTelegramApiBase(apiUrl));
    }
    if (token !== undefined && String(token).trim()) {
      setSetting('telegram_bot_token', encryptValue(String(token).trim()));
    }
    if (allowedUsers !== undefined) {
      setSetting('telegram_allowed_users', String(allowedUsers ?? ''));
    }
    if (accessMode !== undefined) {
      const mode = TELEGRAM_ACCESS_MODES.has(accessMode) ? accessMode : 'whitelist_or_linked';
      setSetting('telegram_access_mode', mode);
    }
    if (welcomeMessage !== undefined) {
      setSetting('telegram_welcome_message', String(welcomeMessage ?? ''));
    }
    if (welcomeButtons !== undefined) {
      setSetting('telegram_welcome_buttons', String(welcomeButtons ?? '').slice(0, 2000));
    }
    if (announceButtons !== undefined) {
      setSetting('telegram_announce_buttons', String(announceButtons ?? '').slice(0, 2000));
    }
    if (profileDescription !== undefined) {
      setSetting('telegram_profile_description', String(profileDescription ?? ''));
    }
    if (profileShortDescription !== undefined) {
      setSetting('telegram_profile_short_description', String(profileShortDescription ?? ''));
    }
    if (newBooksAnnounceEnabled !== undefined) {
      setSetting('telegram_new_books_announce_enabled', newBooksAnnounceEnabled ? '1' : '0');
    }
    if (newBooksAnnounceTemplate !== undefined) {
      setSetting('telegram_new_books_announce_template', String(newBooksAnnounceTemplate ?? '').slice(0, 4096));
    }
    if (enabled !== undefined) {
      setSetting('telegram_enabled', enabled ? '1' : '0');
    }
    setSetting('telegram_configured', '1');
  }

  function resolveTelegramApiBase() {
    return parseTelegramApiBase(getSetting('telegram_api_url')) || config.telegramApiBase;
  }

  function resolveTelegramRuntimeConfig() {
    const tg = getTelegramSettings();
    if (tg.adminConfigured) {
      const list = String(tg.allowedUsers || '').split(',').map((s) => s.trim()).filter(Boolean);
      return {
        token: String(tg.token || '').trim(),
        allowedUsers: list.length ? list : null,
        accessMode: tg.accessMode,
        enabled: tg.enabled,
      };
    }
    const envToken = String(config.telegramBotToken || '').trim();
    const envUsers = config.telegramAllowedUsers.length ? config.telegramAllowedUsers : null;
    return {
      token: String(tg.token || envToken).trim(),
      allowedUsers: envUsers,
      accessMode: tg.accessMode || 'whitelist_or_linked',
      enabled: tg.enabled,
    };
  }

  function resolveTelegramTokenForAdmin(rawToken = '') {
    const trimmed = String(rawToken || '').trim();
    if (trimmed) return trimmed;
    const tg = getTelegramSettings();
    if (tg.token) return tg.token;
    if (!tg.adminConfigured) return String(config.telegramBotToken || '').trim();
    return '';
  }

  return {
    getSmtpSettings,
    setSmtpSettings,
    registerTelegramChat,
    removeTelegramChat,
    listTelegramAnnounceChats,
    countTelegramAnnounceChats,
    syncTelegramChatsFromLinkedUsers,
    getTelegramSettings,
    setTelegramSettings,
    resolveTelegramApiBase,
    resolveTelegramRuntimeConfig,
    resolveTelegramTokenForAdmin
  };
}
