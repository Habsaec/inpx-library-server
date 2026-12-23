import { isSetupForm } from './form-result.js';
import { t, tp, translateKnownErrorMessage } from '../../i18n.js';
import { requireAdminWeb, invalidateSessionUserCache } from '../../middleware/auth.js';
import { logSystemEvent } from '../../services/system-events.js';
import { invalidateUserPageCaches } from '../../services/cache.js';
import {
  getUserByUsername, upsertUser, updateUser, deleteUser, blockUser, unblockUser,
  getUserByTelegramId, normalizeTelegramId, setUserTelegramId, setUserTelegramBotAllowed,
  setUserEreaderEmailAllowed, setUserEreaderEmail, getEreaderEmail, setUserAccountEmail,
  assertAccountEmailAvailable, assertEreaderEmailAvailable, invalidateReadCache
} from '../../db.js';

function lastFormFieldValue(value) {
  return Array.isArray(value) ? value[value.length - 1] : value;
}

function isFormFlagEnabled(value) {
  const raw = lastFormFieldValue(value);
  return raw === '1' || raw === 1 || raw === true;
}

function adminUserFieldKey(base, username) {
  return `${base}__${String(username).replace(/[^\w.-]/g, '_')}`;
}

function readAdminUserField(body, username, base) {
  const scoped = adminUserFieldKey(base, username);
  const raw = body?.[scoped] ?? body?.[base];
  if (Array.isArray(raw)) return String(raw[raw.length - 1] ?? '').trim();
  return String(raw ?? '').trim();
}

function readAdminAccountUsername(body) {
  const raw = body?.accountUsername ?? body?.username;
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim();
  return String(raw ?? '').trim();
}

/** Exported for tests: scoped TG/email fields were hydrated in the browser before submit. */
export function isAdminUserScopedFieldsReady(body, username) {
  return isFormFlagEnabled(readAdminUserField(body, username, 'accountFieldsReady'));
}

function usersFieldRedirect(res, field, message, selected = '') {
  const params = new URLSearchParams();
  if (selected) params.set('selected', selected);
  if (field) params.set('field', field);
  params.set('fieldError', message);
  return res.redirect('/admin/users?' + params.toString());
}

function userErrorField(message) {
  const msg = String(message || '');
  if (/Логин|Username|username/i.test(msg)) return 'username';
  if (/Пароль|password/i.test(msg)) return 'password';
  return '';
}

export function registerAdminUsersRoutes(app) {
  app.post('/admin/users/create', requireAdminWeb, (req, res) => {
    const invalid = (field, message) => isSetupForm(req)
      ? res.status(400).json({ ok: false, flash: message })
      : usersFieldRedirect(res, field, message);
    try {
      const username = readAdminAccountUsername(req.body);
      const password = String(req.body.newPassword || req.body.password || '');
      const role = req.body.role === 'admin' ? 'admin' : 'user';
      if (!username) {
        return invalid('username', t('admin.users.flashNeedCredentials'));
      }
      if (!password) {
        return invalid('password', t('admin.users.flashNeedCredentials'));
      }
      if (getUserByUsername(username)) {
        return invalid('username', tp('admin.users.flashExists', { username }));
      }
      upsertUser({ username, password, role });
      logSystemEvent('info', 'auth', 'user created', { actor: req.user.username, username, role });
      if (isSetupForm(req)) return res.json({ ok: true, flash: tp('admin.users.flashSaved', { username }) });
      res.redirect(`/admin/users?selected=${encodeURIComponent(username)}&flash=${encodeURIComponent(tp('admin.users.flashSaved', { username }))}`);
    } catch (error) {
      const message = translateKnownErrorMessage(error.message);
      const field = userErrorField(error.message);
      if (field || isSetupForm(req)) return invalid(field, message);
      res.redirect('/admin/users?flash=' + encodeURIComponent(message));
    }
  });

  app.post('/admin/users/update', requireAdminWeb, (req, res) => {
    try {
      const username = readAdminAccountUsername(req.body);
      const password = readAdminUserField(req.body, username, 'newPassword') || String(req.body.password || '');
      const role = req.body.role === 'admin' ? 'admin' : 'user';
      if (!username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashUpdateMissing')));
      }
      const existing = getUserByUsername(username);
      if (!existing) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('validation.userNotFound')));
      }
      const rawTelegramId = readAdminUserField(req.body, username, 'accountTelegramId')
        || readAdminUserField(req.body, username, 'telegramId');
      const prevTelegramId = String(existing.telegramId ?? '').trim();
      const rawEreaderEmail = readAdminUserField(req.body, username, 'accountEreaderEmail')
        || readAdminUserField(req.body, username, 'ereaderEmail');
      const scopedField = (base) => adminUserFieldKey(base, username);
      const rawAccountEmail = readAdminUserField(req.body, username, 'accountEmail');
      const scopedFieldsReady = isAdminUserScopedFieldsReady(req.body, username);
      const prevEreaderEmail = String(getEreaderEmail(username) || '').trim();
      if (scopedFieldsReady && rawEreaderEmail && !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(rawEreaderEmail)) {
        return usersFieldRedirect(res, scopedField('accountEreaderEmail'), translateKnownErrorMessage('Invalid email'), username);
      }
      if (scopedFieldsReady && rawAccountEmail.toLowerCase() !== String(existing.email || '').trim().toLowerCase()) {
        try {
          assertAccountEmailAvailable(username, rawAccountEmail);
        } catch (error) {
          return usersFieldRedirect(res, scopedField('accountEmail'), translateKnownErrorMessage(error.message), username);
        }
      }
      if (scopedFieldsReady && rawEreaderEmail !== prevEreaderEmail) {
        try {
          assertEreaderEmailAvailable(username, rawEreaderEmail);
        } catch (error) {
          return usersFieldRedirect(res, scopedField('accountEreaderEmail'), translateKnownErrorMessage(error.message), username);
        }
      }
      if (rawTelegramId !== prevTelegramId && rawTelegramId) {
        const normalizedTg = normalizeTelegramId(rawTelegramId);
        if (!normalizedTg) {
          return usersFieldRedirect(res, scopedField('accountTelegramId'), translateKnownErrorMessage('Invalid Telegram ID'), username);
        }
        const owner = getUserByTelegramId(normalizedTg);
        if (owner && owner.username !== username) {
          return usersFieldRedirect(res, scopedField('accountTelegramId'),
            translateKnownErrorMessage('This Telegram account is already linked to another user'), username);
        }
      }
      updateUser({ username, password, role });
      invalidateSessionUserCache(username);
      if (scopedFieldsReady) {
        if (rawTelegramId !== prevTelegramId) {
          setUserTelegramId(username, rawTelegramId);
        }
        if (rawEreaderEmail !== prevEreaderEmail) {
          setUserEreaderEmail(username, rawEreaderEmail);
        }
        if (rawAccountEmail.toLowerCase() !== String(existing.email || '').trim().toLowerCase()) {
          setUserAccountEmail(username, rawAccountEmail);
        }
      }
      setUserTelegramBotAllowed(username, isFormFlagEnabled(req.body.telegramBotAllowed));
      setUserEreaderEmailAllowed(username, isFormFlagEnabled(req.body.ereaderEmailAllowed));
      logSystemEvent('info', 'auth', 'user updated', {
        actor: req.user.username,
        username,
        role,
        passwordChanged: Boolean(password),
        telegramBotAllowed: isFormFlagEnabled(req.body.telegramBotAllowed),
        ereaderEmailAllowed: isFormFlagEnabled(req.body.ereaderEmailAllowed),
      });
      res.redirect(`/admin/users?selected=${encodeURIComponent(username)}&flash=${encodeURIComponent(tp('admin.users.flashUpdated', { username }))}`);
    } catch (error) {
      const message = translateKnownErrorMessage(error.message);
      const field = userErrorField(error.message);
      const targetUser = readAdminAccountUsername(req.body);
      if (field === 'password') {
        return usersFieldRedirect(res, adminUserFieldKey('newPassword', targetUser), message, targetUser);
      }
      res.redirect(`/admin/users?${targetUser ? `selected=${encodeURIComponent(targetUser)}&` : ''}flash=${encodeURIComponent(message)}`);
    }
  });

  app.post('/admin/users/delete', requireAdminWeb, (req, res) => {
    try {
      const username = readAdminAccountUsername(req.body);
      if (!username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashDeleteMissing')));
      }
      if (username === req.user.username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashCannotDeleteSelf')));
      }
      deleteUser(username);
      invalidateSessionUserCache(username);
      /* A re-created same-name user must not inherit the deleted one's process-local state:
         read ids/series memo and username-keyed page/recs/following caches would otherwise
         survive until their TTL. */
      invalidateReadCache(username);
      invalidateUserPageCaches(username);
      logSystemEvent('info', 'auth', 'user deleted', { actor: req.user.username, username });
      res.redirect('/admin/users?flash=' + encodeURIComponent(tp('admin.users.flashDeleted', { username })));
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.post('/admin/users/block', requireAdminWeb, (req, res) => {
    try {
      const username = readAdminAccountUsername(req.body);
      const action = String(req.body.action || '');
      if (!username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashBlockMissing')));
      }
      if (username === req.user.username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashCannotBlockSelf')));
      }
      if (action === 'unblock') {
        unblockUser(username);
        invalidateSessionUserCache(username);
        logSystemEvent('info', 'admin', 'user unblocked', { actor: req.user.username, username });
        res.redirect(`/admin/users?selected=${encodeURIComponent(username)}&flash=${encodeURIComponent(tp('admin.users.flashUnblocked', { username }))}`);
      } else {
        blockUser(username);
        invalidateSessionUserCache(username);
        logSystemEvent('info', 'admin', 'user blocked', { actor: req.user.username, username });
        res.redirect(`/admin/users?selected=${encodeURIComponent(username)}&flash=${encodeURIComponent(tp('admin.users.flashBlocked', { username }))}`);
      }
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });
}
