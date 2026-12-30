import crypto from 'node:crypto';
import { config } from '../config.js';
import { hashPassword } from '../auth.js';

const TELEGRAM_LINK_TOKEN_TTL_MS = 10 * 60_000;
const APP_PAIRING_TOKEN_TTL_MS = 10 * 60_000;
const PASSWORD_RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

const _userMutationListeners = new Set();

/** Subscribe to account mutations (block/unblock/delete/role/password) for immediate auth cache invalidation. */
export function onUserMutation(listener) {
  if (typeof listener !== 'function') return () => {};
  _userMutationListeners.add(listener);
  return () => { _userMutationListeners.delete(listener); };
}

function notifyUserMutation(username) {
  const key = String(username || '').trim();
  if (!key || !_userMutationListeners.size) return;
  for (const listener of _userMutationListeners) {
    try { listener(key); } catch { /* listener error must not break user writes */ }
  }
}

export function normalizeTelegramId(value) {
  const s = String(value ?? '').trim();
  if (!/^\d{5,20}$/.test(s)) return null;
  return s;
}

export function isTelegramBotAllowedForUser(user) {
  if (!user || user.blocked) return false;
  return Number(user.telegramBotAllowed ?? 1) !== 0;
}

export function isEreaderEmailAllowedForUser(user) {
  if (!user || user.blocked) return false;
  return Number(user.ereaderEmailAllowed ?? 1) !== 0;
}

function validatePassword(password, { relaxed = false } = {}) {
  if (password.length > 1024) throw new Error('Пароль слишком длинный (макс. 1024 символа)');
  const minLength = relaxed ? 4 : 8;
  if (password.length < minLength) {
    throw new Error(relaxed ? 'Пароль должен быть не менее 4 символов' : 'Пароль должен быть не менее 8 символов');
  }
  if (!/^[a-zA-Z0-9!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]+$/.test(password)) {
    throw new Error('Пароль может содержать только латинские буквы, цифры и спецсимволы');
  }
  if (!relaxed) {
    if (!/[a-z]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну строчную букву');
    if (!/[A-Z]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну заглавную букву');
    if (!/[0-9]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну цифру');
  }
}

function isStrictPassword(password) {
  try {
    validatePassword(password, { relaxed: false });
    return true;
  } catch {
    return false;
  }
}

/** A fresh account must not accept a session cookie issued for an older user with the same name. */
function newSessionGeneration() {
  return crypto.randomInt(1, 0x7fffffff);
}

export function createUsersStore({
  db,
  getMeta,
  getSetting,
  setSetting,
  normalizeLookupEmail,
  getUserByEmail,
  getEreaderEmail,
  getSmtpSettings,
  recordUserActivity = () => false,
  discardUserActivityLog = () => 0
}) {
  let _stmtGetUser = null;
  let _stmtGetUserByTelegramId = null;
  let _stmtGetUserByEreaderEmail = null;
  let _stmtListUsers = null;
  let _stmtCountAdmins = null;
  let _stmtBlockUser = null;
  let _stmtUnblockUser = null;
  let _stmtRecordUserLogin = null;

  function resetStatements() {
    _stmtGetUser = null;
    _stmtGetUserByTelegramId = null;
    _stmtGetUserByEreaderEmail = null;
    _stmtListUsers = null;
    _stmtCountAdmins = null;
    _stmtBlockUser = null;
    _stmtUnblockUser = null;
    _stmtRecordUserLogin = null;
  }

  function getUserByUsername(username) {
    _stmtGetUser ??= db.prepare(`
      SELECT username, password_hash AS passwordHash, role, created_at AS createdAt,
             COALESCE(session_gen, 0) AS sessionGen, COALESCE(blocked, 0) AS blocked,
             telegram_id AS telegramId, telegram_linked_at AS telegramLinkedAt,
             COALESCE(telegram_bot_allowed, 1) AS telegramBotAllowed,
             COALESCE(ereader_email_allowed, 1) AS ereaderEmailAllowed,
             COALESCE(email, '') AS email,
             COALESCE(has_local_password, 1) AS hasLocalPassword,
             password_relaxed AS passwordRelaxed,
             last_login_at AS lastLoginAt
      FROM users
      WHERE username = ?
    `);
    return _stmtGetUser.get(username);
  }

  function getUserByTelegramId(telegramId) {
    const normalized = normalizeTelegramId(telegramId);
    if (!normalized) return null;
    _stmtGetUserByTelegramId ??= db.prepare(`
      SELECT username, password_hash AS passwordHash, role, created_at AS createdAt,
             COALESCE(session_gen, 0) AS sessionGen, COALESCE(blocked, 0) AS blocked,
             telegram_id AS telegramId, telegram_linked_at AS telegramLinkedAt,
             COALESCE(telegram_bot_allowed, 1) AS telegramBotAllowed,
             COALESCE(ereader_email_allowed, 1) AS ereaderEmailAllowed
      FROM users
      WHERE telegram_id = ?
    `);
    return _stmtGetUserByTelegramId.get(normalized);
  }

  function setUserTelegramBotAllowed(username, allowed) {
    const normalizedUsername = String(username || '').trim();
    const existing = getUserByUsername(normalizedUsername);
    if (!existing) throw new Error('User not found');
    db.prepare(`
      UPDATE users SET telegram_bot_allowed = ? WHERE username = ?
    `).run(allowed ? 1 : 0, normalizedUsername);
    notifyUserMutation(normalizedUsername);
    return getUserByUsername(normalizedUsername);
  }

  function setUserEreaderEmailAllowed(username, allowed) {
    const normalizedUsername = String(username || '').trim();
    const existing = getUserByUsername(normalizedUsername);
    if (!existing) throw new Error('User not found');
    db.prepare(`
      UPDATE users SET ereader_email_allowed = ? WHERE username = ?
    `).run(allowed ? 1 : 0, normalizedUsername);
    notifyUserMutation(normalizedUsername);
    return getUserByUsername(normalizedUsername);
  }

  function pruneExpiredTelegramLinkTokens() {
    db.prepare(`DELETE FROM telegram_link_tokens WHERE julianday(expires_at) < julianday('now')`).run();
  }

  function createTelegramLinkToken(username) {
    const normalizedUsername = String(username || '').trim();
    const user = getUserByUsername(normalizedUsername);
    if (!user) throw new Error('User not found');
    if (user.blocked) throw new Error('Account is blocked');
    if (!isTelegramBotAllowedForUser(user)) throw new Error('Telegram bot access denied');

    db.prepare('DELETE FROM telegram_link_tokens WHERE username = ?').run(normalizedUsername);
    pruneExpiredTelegramLinkTokens();

    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + TELEGRAM_LINK_TOKEN_TTL_MS).toISOString();
    db.prepare(`
      INSERT INTO telegram_link_tokens(token, username, expires_at)
      VALUES(?, ?, ?)
    `).run(token, normalizedUsername, expiresAt);
    return { token, expiresAt };
  }

  function pruneExpiredAppPairingTokens() {
    db.prepare(`DELETE FROM app_pairing_tokens WHERE julianday(expires_at) < julianday('now')`).run();
  }

  function createAppPairingToken(username) {
    const normalizedUsername = String(username || '').trim();
    const user = getUserByUsername(normalizedUsername);
    if (!user) throw new Error('User not found');
    if (user.blocked) throw new Error('Account is blocked');

    db.prepare('DELETE FROM app_pairing_tokens WHERE username = ?').run(normalizedUsername);
    pruneExpiredAppPairingTokens();

    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + APP_PAIRING_TOKEN_TTL_MS).toISOString();
    db.prepare(`
      INSERT INTO app_pairing_tokens(token, username, expires_at)
      VALUES(?, ?, ?)
    `).run(token, normalizedUsername, expiresAt);
    return { token, expiresAt };
  }

  /**
   * Issue a device and consume its one-time QR code in the same transaction.
   */
  function consumeAppPairingToken(token, issueDevice) {
    const normalizedToken = String(token || '').trim();
    if (!normalizedToken) return null;

    return db.transaction(() => {
      pruneExpiredAppPairingTokens();
      const row = db.prepare(`
        SELECT token, username, expires_at AS expiresAt
        FROM app_pairing_tokens
        WHERE token = ?
      `).get(normalizedToken);
      if (!row || new Date(row.expiresAt).getTime() < Date.now()) {
        if (row) db.prepare('DELETE FROM app_pairing_tokens WHERE token = ?').run(normalizedToken);
        return null;
      }

      const user = getUserByUsername(row.username);
      if (!user || user.blocked) {
        db.prepare('DELETE FROM app_pairing_tokens WHERE token = ?').run(normalizedToken);
        return null;
      }
      const device = issueDevice?.(row.username);
      db.prepare('DELETE FROM app_pairing_tokens WHERE token = ?').run(normalizedToken);
      return issueDevice ? { username: row.username, device } : { username: row.username };
    }).immediate();
  }

  function pruneExpiredPasswordResetTokens() {
    db.prepare(`DELETE FROM password_reset_tokens WHERE julianday(expires_at) < julianday('now')`).run();
  }

  function normalizePasswordResetEmail(raw) {
    return normalizeLookupEmail(raw);
  }

  function isPasswordResetEnabled() {
    return getSetting('password_reset_enabled') === '1';
  }

  function getPublicBaseUrlSetting() {
    return String(getSetting('public_base_url') || '').trim().replace(/\/+$/, '');
  }

  function setPasswordResetSettings({ enabled, publicBaseUrl }) {
    setSetting('password_reset_enabled', enabled ? '1' : '0');
    setSetting('public_base_url', String(publicBaseUrl || '').trim().replace(/\/+$/, ''));
  }

  function isPasswordResetConfigured() {
    if (!isPasswordResetEnabled()) return false;
    if (!getSmtpSettings().host) return false;
    return Boolean(getPublicBaseUrlSetting() || config.publicBaseUrl);
  }

  function getUserByEreaderEmail(email) {
    const normalized = normalizePasswordResetEmail(email);
    if (!normalized) return null;
    _stmtGetUserByEreaderEmail ??= db.prepare(`
      SELECT username, password_hash AS passwordHash, role, created_at AS createdAt,
             COALESCE(session_gen, 0) AS sessionGen, COALESCE(blocked, 0) AS blocked,
             telegram_id AS telegramId, telegram_linked_at AS telegramLinkedAt,
             COALESCE(telegram_bot_allowed, 1) AS telegramBotAllowed,
             COALESCE(ereader_email_allowed, 1) AS ereaderEmailAllowed,
             COALESCE(ereader_email, '') AS ereaderEmail
      FROM users
      WHERE TRIM(COALESCE(ereader_email, '')) != ''
        AND LOWER(TRIM(ereader_email)) = ?
        AND COALESCE(blocked, 0) = 0
      LIMIT 1
    `);
    return _stmtGetUserByEreaderEmail.get(normalized) || null;
  }

  /** Пользователь для сброса пароля: сначала email аккаунта, затем (как раньше) e-reader email. */
  function getUserByResetEmail(email) {
    const byAccount = getUserByEmail(email);
    if (byAccount && !byAccount.blocked) return byAccount;
    const normalized = normalizeLookupEmail(email);
    if (!normalized) return null;
    const owners = db.prepare(`
      SELECT username FROM users
      WHERE TRIM(COALESCE(ereader_email, '')) != ''
        AND LOWER(TRIM(ereader_email)) = ?
        AND COALESCE(blocked, 0) = 0
      LIMIT 2
    `).all(normalized);
    /* Legacy duplicate e-reader emails are ambiguous: never reset an arbitrary first account. */
    return owners.length === 1 ? getUserByUsername(owners[0].username) : null;
  }

  /** `toEmail` — адрес, по которому найден пользователь; иначе email аккаунта, затем e-reader email. */
  function createPasswordResetToken(username, toEmail = '', verifyOwner = false) {
    return db.transaction(() => {
      if (verifyOwner && getUserByResetEmail(toEmail)?.username !== username) {
        throw new Error('Reset email changed');
      }
      return issuePasswordResetToken(username, toEmail);
    }).immediate();
  }

  function issuePasswordResetToken(username, toEmail) {
    const normalizedUsername = String(username || '').trim();
    const user = getUserByUsername(normalizedUsername);
    if (!user) throw new Error('User not found');
    if (user.blocked) throw new Error('Account is blocked');
    const recipient = normalizePasswordResetEmail(toEmail)
      || normalizePasswordResetEmail(user.email)
      || normalizePasswordResetEmail(getEreaderEmail(normalizedUsername));
    if (!recipient) throw new Error('E-reader email is not set');

    pruneExpiredPasswordResetTokens();

    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
    db.prepare(`
      INSERT INTO password_reset_tokens(token, username, expires_at)
      VALUES(?, ?, ?)
    `).run(token, normalizedUsername, expiresAt);
    return { token, expiresAt, email: recipient, ereaderEmail: recipient };
  }

  /** A replacement link invalidates older links only after its e-mail was actually delivered. */
  function revokeOtherPasswordResetTokens(username, keepToken) {
    const u = String(username || '').trim();
    const token = String(keepToken || '');
    if (!u) return;
    if (token) db.prepare('DELETE FROM password_reset_tokens WHERE username = ? AND token <> ?').run(u, token);
    else db.prepare('DELETE FROM password_reset_tokens WHERE username = ?').run(u);
  }

  function deletePasswordResetToken(token) {
    const normalized = String(token || '').trim();
    if (!normalized) return;
    db.prepare('DELETE FROM password_reset_tokens WHERE token = ?').run(normalized);
  }

  function validatePasswordResetToken(token) {
    const normalizedToken = String(token || '').trim();
    if (!normalizedToken) return null;

    pruneExpiredPasswordResetTokens();
    const row = db.prepare(`
      SELECT token, username, expires_at AS expiresAt
      FROM password_reset_tokens
      WHERE token = ?
    `).get(normalizedToken);
    if (!row || new Date(row.expiresAt).getTime() < Date.now()) {
      if (row) db.prepare('DELETE FROM password_reset_tokens WHERE token = ?').run(normalizedToken);
      return null;
    }

    const user = getUserByUsername(row.username);
    if (!user || user.blocked) {
      db.prepare('DELETE FROM password_reset_tokens WHERE token = ?').run(normalizedToken);
      return null;
    }

    return { username: row.username };
  }

  function useRelaxedPasswordForRole(role) {
    return role !== 'admin' && getSetting('relaxed_user_passwords') === '1';
  }

  function changePassword(username, newPassword, expected = null) {
    const existing = getUserByUsername(username);
    if (!existing) throw new Error('Пользователь не найден');
    const normalizedPassword = String(newPassword || '');
    validatePassword(normalizedPassword, { relaxed: useRelaxedPasswordForRole(existing.role) });
    const passwordRelaxed = isStrictPassword(normalizedPassword) ? 0 : 1;
    const passwordHash = hashPassword(normalizedPassword);
    db.transaction(() => {
      const current = getUserByUsername(username);
      if (expected && (!current || current.blocked || current.passwordHash !== expected.passwordHash
        || current.sessionGen !== expected.sessionGen || current.createdAt !== expected.createdAt)) {
        throw new Error('Invalid current password');
      }
      const result = db.prepare(
        `UPDATE users SET password_hash = ?, has_local_password = 1, password_relaxed = ?, session_gen = COALESCE(session_gen, 0) + 1
         WHERE username = ? AND (role <> 'admin' OR ? = 0)`
      ).run(passwordHash, passwordRelaxed, username, passwordRelaxed);
      if (!result.changes && passwordRelaxed) validatePassword(normalizedPassword, { relaxed: false });
      if (result.changes === 0) throw new Error('Пользователь не найден');
      db.prepare('DELETE FROM password_reset_tokens WHERE username = ?').run(username);
    }).immediate();
    notifyUserMutation(username);
  }

  function completePasswordReset(token, newPassword) {
    const normalizedToken = String(token || '').trim();
    if (!normalizedToken) return null;

    return db.transaction(() => {
      const valid = validatePasswordResetToken(normalizedToken);
      if (!valid) return null;

      changePassword(valid.username, newPassword);
      db.prepare('DELETE FROM password_reset_tokens WHERE token = ?').run(normalizedToken);
      db.prepare('DELETE FROM password_reset_tokens WHERE username = ?').run(valid.username);
      return { username: valid.username };
    })();
  }

  function releaseTelegramIdFromOtherUsers(telegramId, exceptUsername) {
    const normalizedId = normalizeTelegramId(telegramId);
    const normalizedUsername = String(exceptUsername || '').trim();
    if (!normalizedId || !normalizedUsername) return;
    db.prepare(`
      UPDATE users
      SET telegram_id = NULL, telegram_linked_at = NULL
      WHERE telegram_id = ? AND username != ?
    `).run(normalizedId, normalizedUsername);
  }

  function completeTelegramLink(token, telegramId) {
    const normalizedToken = String(token || '').trim();
    const normalizedTgId = normalizeTelegramId(telegramId);
    if (!normalizedToken) throw new Error('Invalid link token');
    if (!normalizedTgId) throw new Error('Invalid Telegram ID');

    return db.transaction(() => {
      pruneExpiredTelegramLinkTokens();
      const row = db.prepare(`
        SELECT token, username, expires_at AS expiresAt
        FROM telegram_link_tokens
        WHERE token = ?
      `).get(normalizedToken);
      if (!row || new Date(row.expiresAt).getTime() < Date.now()) {
        if (row) db.prepare('DELETE FROM telegram_link_tokens WHERE token = ?').run(normalizedToken);
        throw new Error('Link token expired or invalid');
      }

      const existingUser = getUserByTelegramId(normalizedTgId);
      if (existingUser && existingUser.username !== row.username) {
        throw new Error('This Telegram account is already linked to another user');
      }

      const target = getUserByUsername(row.username);
      if (!target || target.blocked) throw new Error('Account is blocked');
      if (!isTelegramBotAllowedForUser(target)) throw new Error('Telegram bot access denied');
      if (target.telegramId && target.telegramId !== normalizedTgId) {
        throw new Error('User already has a different Telegram account linked');
      }

      releaseTelegramIdFromOtherUsers(normalizedTgId, row.username);

      db.prepare(`
        UPDATE users
        SET telegram_id = ?, telegram_linked_at = datetime('now')
        WHERE username = ?
      `).run(normalizedTgId, row.username);
      db.prepare('DELETE FROM telegram_link_tokens WHERE username = ?').run(row.username);

      return { username: row.username, telegramId: normalizedTgId };
    })();
  }

  function unlinkTelegram(username) {
    const normalizedUsername = String(username || '').trim();
    db.prepare(`
      UPDATE users SET telegram_id = NULL, telegram_linked_at = NULL WHERE username = ?
    `).run(normalizedUsername);
    db.prepare('DELETE FROM telegram_link_tokens WHERE username = ?').run(normalizedUsername);
  }

  function unlinkTelegramByTelegramId(telegramId) {
    const user = getUserByTelegramId(telegramId);
    if (!user) return false;
    unlinkTelegram(user.username);
    return true;
  }

  function setUserTelegramId(username, telegramId) {
    const normalizedUsername = String(username || '').trim();
    const existing = getUserByUsername(normalizedUsername);
    if (!existing) throw new Error('User not found');

    const raw = String(telegramId ?? '').trim();
    if (!raw) {
      unlinkTelegram(normalizedUsername);
      return getUserByUsername(normalizedUsername);
    }

    const normalized = normalizeTelegramId(raw);
    if (!normalized) throw new Error('Invalid Telegram ID');

    const owner = getUserByTelegramId(normalized);
    if (owner && owner.username !== normalizedUsername) {
      throw new Error('This Telegram account is already linked to another user');
    }

    releaseTelegramIdFromOtherUsers(normalized, normalizedUsername);

    db.prepare(`
      UPDATE users
      SET telegram_id = ?, telegram_linked_at = datetime('now')
      WHERE username = ?
    `).run(normalized, normalizedUsername);
    db.prepare('DELETE FROM telegram_link_tokens WHERE username = ?').run(normalizedUsername);
    return getUserByUsername(normalizedUsername);
  }

  function getTelegramBotUsername() {
    return getMeta('telegram_bot_username') || '';
  }

  function listUsers() {
    _stmtListUsers ??= db.prepare(`
      SELECT u.username, u.role, u.created_at AS createdAt,
        COALESCE(u.blocked, 0) AS blocked,
        u.telegram_id AS telegramId,
        u.telegram_linked_at AS telegramLinkedAt,
        COALESCE(u.telegram_bot_allowed, 1) AS telegramBotAllowed,
        COALESCE(u.ereader_email_allowed, 1) AS ereaderEmailAllowed,
        COALESCE(u.ereader_email, '') AS ereaderEmail,
        COALESCE(u.email, '') AS email,
        u.last_login_at AS lastLoginAt,
        (SELECT COUNT(*) FROM reading_history rh WHERE rh.username = u.username) AS readingCount,
        (SELECT MAX(rh.last_opened_at) FROM reading_history rh WHERE rh.username = u.username) AS lastReadAt,
        (SELECT COUNT(*) FROM reading_history rh
           JOIN active_books b ON b.id = rh.book_id
           WHERE rh.username = u.username
             AND NOT EXISTS (
               SELECT 1 FROM read_books rb
               WHERE rb.username = rh.username AND rb.book_id = rh.book_id
             )) AS readingNowCount,
        (SELECT COUNT(*) FROM read_books rb
           JOIN active_books b ON b.id = rb.book_id
           WHERE rb.username = u.username) AS readBooksCount,
        (SELECT COUNT(*) FROM user_downloads ud
           JOIN active_books b ON b.id = ud.book_id
           WHERE ud.username = u.username) AS downloadedCount
      FROM users u
      ORDER BY role DESC, username ASC
    `);
    return _stmtListUsers.all();
  }

  /** Record a successful sign-in (web, lite, OIDC, Android device/pairing, Basic auth). */
  function recordUserLogin(username, method = '') {
    const normalizedUsername = String(username || '').trim();
    if (!normalizedUsername) return false;
    _stmtRecordUserLogin ??= db.prepare(`UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE username = ?`);
    const changed = _stmtRecordUserLogin.run(normalizedUsername).changes > 0;
    if (changed) {
      recordUserActivity(normalizedUsername, 'login', {
        details: method ? { method: String(method).slice(0, 32) } : null
      });
    }
    return changed;
  }

  function hasAdminUser() {
    _stmtCountAdmins ??= db.prepare(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`);
    const row = _stmtCountAdmins.get();
    return Number(row?.count || 0) > 0;
  }

  function countAdminUsers() {
    _stmtCountAdmins ??= db.prepare(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`);
    const row = _stmtCountAdmins.get();
    return Number(row?.count || 0);
  }

  function upsertUser({ username, password, role = 'user' }) {
    const normalizedUsername = String(username || '').trim();
    const normalizedRole = role === 'admin' ? 'admin' : 'user';
    if (!normalizedUsername) {
      throw new Error('Username is required');
    }
    if (normalizedUsername.length > 50) throw new Error('Логин не должен быть длиннее 50 символов');
    if (!/^[a-zA-Z0-9_.-]+$/.test(normalizedUsername)) {
      throw new Error('Логин может содержать только латинские буквы, цифры, точку, дефис и подчёркивание');
    }

    const normalizedPassword = String(password || '');
    validatePassword(normalizedPassword, { relaxed: useRelaxedPasswordForRole(normalizedRole) });
    const passwordRelaxed = isStrictPassword(normalizedPassword) ? 0 : 1;
    const passwordHash = hashPassword(normalizedPassword);
  db.prepare(`
    INSERT INTO users(username, password_hash, role, session_gen, password_relaxed)
    VALUES(?, ?, ?, ?, ?)
    ON CONFLICT(username) DO UPDATE SET
      password_hash = excluded.password_hash,
      role = excluded.role,
      has_local_password = 1,
      password_relaxed = excluded.password_relaxed,
      session_gen = COALESCE(users.session_gen, 0) + 1
  `).run(normalizedUsername, passwordHash, normalizedRole, newSessionGeneration(), passwordRelaxed);
  db.prepare('DELETE FROM password_reset_tokens WHERE username = ?').run(normalizedUsername);
  notifyUserMutation(normalizedUsername);

  return getUserByUsername(normalizedUsername);
  }

  function updateUser({ username, password = '', role = 'user' }) {
    const normalizedUsername = String(username || '').trim();
    const normalizedRole = role === 'admin' ? 'admin' : 'user';
    const existing = getUserByUsername(normalizedUsername);
    if (!existing) {
      throw new Error('User not found');
    }

    if (existing.role === 'admin' && normalizedRole !== 'admin' && countAdminUsers() <= 1) {
      throw new Error('Cannot remove the last admin');
    }

    const normalizedPassword = String(password || '');
    if (normalizedPassword) {
      validatePassword(normalizedPassword, { relaxed: useRelaxedPasswordForRole(normalizedRole) });
      const passwordRelaxed = isStrictPassword(normalizedPassword) ? 0 : 1;
      db.prepare(`
        UPDATE users
        SET password_hash = ?, role = ?, has_local_password = 1, password_relaxed = ?, session_gen = COALESCE(session_gen, 0) + 1
        WHERE username = ?
      `).run(hashPassword(normalizedPassword), normalizedRole, passwordRelaxed, normalizedUsername);
      db.prepare('DELETE FROM password_reset_tokens WHERE username = ?').run(normalizedUsername);
    } else {
      const result = db.prepare(`
        UPDATE users SET role = ?
        WHERE username = ?
          AND (? <> 'admin' OR role = 'admin' OR has_local_password = 0 OR password_relaxed = 0)
      `).run(normalizedRole, normalizedUsername, normalizedRole);
      if (normalizedRole === 'admin' && !result.changes) {
        throw new Error('Для назначения администратором необходимо задать надёжный пароль');
      }
    }

    notifyUserMutation(normalizedUsername);
    return getUserByUsername(normalizedUsername);
  }

  function deleteUser(username) {
    const normalizedUsername = String(username || '').trim();
    const changes = db.transaction(() => {
      const existing = getUserByUsername(normalizedUsername);
      if (!existing) {
        return 0;
      }

      if (existing.role === 'admin' && countAdminUsers() <= 1) {
        throw new Error('Cannot delete the last admin');
      }

      discardUserActivityLog(normalizedUsername);
      db.prepare(`DELETE FROM reader_bookmarks WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM reading_positions WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM bookmarks WHERE username = ?`).run(normalizedUsername);
      db.prepare('DELETE FROM ereader_sends WHERE username = ?').run(normalizedUsername);
      db.prepare(`DELETE FROM reading_history WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM favorite_authors WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM favorite_series WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM shelf_books WHERE shelf_id IN (SELECT id FROM shelves WHERE username = ?)`).run(normalizedUsername);
      db.prepare(`DELETE FROM shelves WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM telegram_link_tokens WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM password_reset_tokens WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM app_pairing_tokens WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM kosync_keys WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM kosync_progress WHERE username = ?`).run(normalizedUsername);
      db.prepare(`DELETE FROM smart_shelves WHERE username = ?`).run(normalizedUsername);
      /* Per-user tables without ON DELETE CASCADE that were left behind (read marks, ratings,
         reader notes, sync revisions, download history). Some are created lazily, so skip a table an old DB lacks. */
      for (const table of ['read_books', 'book_ratings', 'reader_annotations', 'reader_book_revisions', 'user_reader_revisions', 'want_to_read', 'user_downloads', 'reading_goals', 'collection_pins', 'not_recommended_authors', 'reading_time_daily', 'pending_favorite_authors', 'pending_favorite_series', 'user_activity_log']) {
        const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
        if (exists) db.prepare(`DELETE FROM ${table} WHERE username = ?`).run(normalizedUsername);
      }
      /* Android device tokens live in meta; a user re-created with the same name must not inherit them. */
      const tokenPrefix = `device_token:${normalizedUsername}:`;
      const tokenRows = db.prepare(`SELECT key, value FROM meta WHERE substr(key, 1, length(?)) = ?`).all(tokenPrefix, tokenPrefix);
      for (const row of tokenRows) {
        try {
          const hash = JSON.parse(row.value || '{}').tokenHash;
          if (hash) db.prepare(`DELETE FROM meta WHERE key = ?`).run(`device_token_hash:${hash}`);
        } catch { /* malformed entry: still drop the token row below */ }
        db.prepare(`DELETE FROM meta WHERE key = ?`).run(row.key);
      }
      db.prepare(`DELETE FROM meta WHERE key = ?`).run(`following_seen:${normalizedUsername}`);
      db.prepare(`DELETE FROM meta WHERE key = ?`).run(`telegram_digest_sent:${normalizedUsername}`);
      return db.prepare(`DELETE FROM users WHERE username = ?`).run(normalizedUsername).changes;
    }).immediate();
    if (changes > 0) notifyUserMutation(normalizedUsername);
    return changes;
  }

  function blockUser(username) {
    const normalizedUsername = String(username || '').trim();
    _stmtBlockUser ??= db.prepare(`UPDATE users SET blocked = 1 WHERE username = ?`);
    _stmtBlockUser.run(normalizedUsername);
    notifyUserMutation(normalizedUsername);
  }

  function unblockUser(username) {
    const normalizedUsername = String(username || '').trim();
    _stmtUnblockUser ??= db.prepare(`UPDATE users SET blocked = 0 WHERE username = ?`);
    _stmtUnblockUser.run(normalizedUsername);
    notifyUserMutation(normalizedUsername);
  }

  function createUser({ username, password }) {
    const normalizedUsername = String(username || '').trim();
    if (!normalizedUsername) throw new Error('Логин обязателен');
    if (normalizedUsername.length < 5) throw new Error('Логин должен быть не менее 5 символов');
    if (normalizedUsername.length > 50) throw new Error('Логин не должен быть длиннее 50 символов');
    if (!/^[a-zA-Z0-9_.-]+$/.test(normalizedUsername)) {
      throw new Error('Логин может содержать только латинские буквы, цифры, точку, дефис и подчёркивание');
    }
    const normalizedPassword = String(password || '');
    validatePassword(normalizedPassword, { relaxed: useRelaxedPasswordForRole('user') });
    const passwordRelaxed = isStrictPassword(normalizedPassword) ? 0 : 1;
    const existing = getUserByUsername(normalizedUsername);
    if (existing) throw new Error('Пользователь с таким логином уже существует');
    const passwordHash = hashPassword(normalizedPassword);
    db.prepare('INSERT INTO users(username, password_hash, role, session_gen, password_relaxed) VALUES(?, ?, ?, ?, ?)')
      .run(normalizedUsername, passwordHash, 'user', newSessionGeneration(), passwordRelaxed);
    return getUserByUsername(normalizedUsername);
  }

  return {
    resetStatements,
    getUserByUsername,
    getUserByTelegramId,
    setUserTelegramBotAllowed,
    setUserEreaderEmailAllowed,
    createTelegramLinkToken,
    createAppPairingToken,
    consumeAppPairingToken,
    normalizePasswordResetEmail,
    isPasswordResetEnabled,
    getPublicBaseUrlSetting,
    setPasswordResetSettings,
    isPasswordResetConfigured,
    getUserByEreaderEmail,
    getUserByResetEmail,
    createPasswordResetToken,
    validatePasswordResetToken,
    revokeOtherPasswordResetTokens,
    deletePasswordResetToken,
    completePasswordReset,
    completeTelegramLink,
    unlinkTelegram,
    unlinkTelegramByTelegramId,
    setUserTelegramId,
    getTelegramBotUsername,
    listUsers,
    hasAdminUser,
    countAdminUsers,
    upsertUser,
    updateUser,
    deleteUser,
    blockUser,
    unblockUser,
    createUser,
    changePassword,
    recordUserLogin
  };
}
