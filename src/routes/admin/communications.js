import { config, parseTelegramApiBase } from '../../config.js';
import { validateNewBooksAnnounceTemplate } from '../../telegram-bot-defaults.js';
import { parseBotButtons } from '../../telegram-bot-buttons.js';
import { t, tp } from '../../i18n.js';
import { requireAdminWeb } from '../../middleware/auth.js';
import { verifySmtpConnection, formatSmtpErrorMeta } from '../../services/email.js';
import { logSystemEvent } from '../../services/system-events.js';
import {
  getSmtpSettings, setSmtpSettings, getTelegramSettings, setTelegramSettings,
  resolveTelegramTokenForAdmin, resolveTelegramApiBase, syncTelegramChatsFromLinkedUsers
} from '../../db.js';
import { getIndexStatus } from '../../inpx.js';
import { asyncHandler } from '../../utils/async-handler.js';

function normalizeNewBooksAnnounceTemplate(template = '') {
  return String(template || '')
    .replace(/\{\{(https?:\/\/[^}]+)\}\}/gi, '{{url}}')
    .trim()
    .slice(0, 4096);
}

export function registerAdminCommunicationRoutes(app, {
  getCachedStats,
  renderAdminTelegram,
  restartTelegramBot,
  isTelegramBotRunning,
  testAnnounceNewBooksInTelegram
}) {
  app.post('/admin/smtp', requireAdminWeb, asyncHandler(async (req, res) => {
    const { host, port, secure, user, pass, from, test, clearPass } = req.body;
    const previousSmtp = getSmtpSettings();
    /* The page never receives the stored password. A blank field means "keep it"; an explicit
       non-empty value replaces it. */
    const clearRequested = [true, 1, '1', 'true', 'on'].includes(clearPass);
    const nextPass = clearRequested ? '' : (typeof pass === 'string' && pass !== '' ? pass : String(getSmtpSettings().pass || ''));
    const settings = { host, port: Number(port) || 587, secure: secure === '1', user, pass: nextPass, from };
    if (test) {
      setSmtpSettings(settings);
      try {
        await verifySmtpConnection();
        return res.redirect('/admin/smtp?flash=' + encodeURIComponent(t('admin.smtp.flashOk')));
      } catch (err) {
        setSmtpSettings(previousSmtp);
        logSystemEvent('warn', 'smtp', 'smtp connection check failed', {
          actor: req.user?.username || '',
          host: String(host || ''),
          port: Number(port) || 587,
          ...formatSmtpErrorMeta(err)
        });
        return res.redirect('/admin/smtp?flash=' + encodeURIComponent(tp('admin.smtp.flashErr', { message: err.message })));
      }
    }
    setSmtpSettings(settings);
    res.redirect('/admin/smtp?flash=' + encodeURIComponent(t('admin.smtp.flashSaved')));
  }));

  app.get('/admin/telegram', requireAdminWeb, (req, res) => {
    res.send(renderAdminTelegram({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      tg: { ...getTelegramSettings(), apiUrlDefault: config.telegramApiBase }, botRunning: isTelegramBotRunning(),
      flash: String(req.query.flash || ''), csrfToken: req.csrfToken || ''
    }));
  });

  async function handleTelegramTestAnnounce(req, res) {
    const rawToken = String(req.body.token ?? '').trim();
    const newBooksAnnounceTemplate = normalizeNewBooksAnnounceTemplate(
      String(req.body.newBooksAnnounceTemplate ?? '').trim()
    );
    const newBooksAnnounceTestCount = Math.max(1, Math.min(99_999, Math.floor(Number(req.body.newBooksAnnounceTestCount) || 3)));
    const token = resolveTelegramTokenForAdmin(rawToken);

    if (!token) {
      return res.redirect('/admin/telegram?flash=' + encodeURIComponent(t('admin.telegram.flashNoToken')));
    }
    const templateCheck = validateNewBooksAnnounceTemplate(newBooksAnnounceTemplate);
    if (!templateCheck.ok) {
      return res.redirect('/admin/telegram?flash=' + encodeURIComponent(templateCheck.warnings.join(' · ')));
    }
    try {
      const result = await testAnnounceNewBooksInTelegram({
        count: newBooksAnnounceTestCount,
        template: newBooksAnnounceTemplate,
        token,
      });
      if (result.reason === 'no_chats') {
        return res.redirect('/admin/telegram?flash=' + encodeURIComponent(t('admin.telegram.flashTestAnnounceNoChats')));
      }
      if (result.skipped && result.reason === 'no_token') {
        return res.redirect('/admin/telegram?flash=' + encodeURIComponent(t('admin.telegram.flashNoToken')));
      }
      if (!result.sent) {
        const apiErr = result.errors?.[0]?.description;
        const flash = apiErr
          ? tp('admin.telegram.flashTestAnnounceErr', { message: apiErr })
          : t('admin.telegram.flashTestAnnounceFailed');
        return res.redirect('/admin/telegram?flash=' + encodeURIComponent(flash));
      }
      return res.redirect('/admin/telegram?flash=' + encodeURIComponent(
        tp('admin.telegram.flashTestAnnounceOk', { sent: result.sent, total: result.totalChats })
      ));
    } catch (err) {
      return res.redirect('/admin/telegram?flash=' + encodeURIComponent(
        tp('admin.telegram.flashTestAnnounceErr', { message: err.message })
      ));
    }
  }

  app.post('/admin/telegram/test-announce', requireAdminWeb, asyncHandler(handleTelegramTestAnnounce));

  app.post('/admin/telegram', requireAdminWeb, asyncHandler(async (req, res) => {
    const rawToken = String(req.body.token ?? '').trim();
    const allowedUsers = String(req.body.allowedUsers ?? '').trim();
    const accessMode = String(req.body.accessMode ?? '').trim();
    const welcomeMessage = String(req.body.welcomeMessage ?? '').trim().slice(0, 4096);
    const profileDescription = String(req.body.profileDescription ?? '').trim().slice(0, 512);
    const profileShortDescription = String(req.body.profileShortDescription ?? '').trim().slice(0, 120);
    const newBooksAnnounceTemplate = String(req.body.newBooksAnnounceTemplate ?? '').trim().slice(0, 4096);
    const welcomeButtons = String(req.body.welcomeButtons ?? '').trim().slice(0, 2000);
    const announceButtons = String(req.body.announceButtons ?? '').trim().slice(0, 2000);
    const enabled = req.body.enabled === '1';
    const newBooksAnnounceEnabled = req.body.newBooksAnnounceEnabled === '1';
    const isTest = req.body.test === '1';

    const apiUrlRaw = String(req.body.telegramApiUrl ?? '').trim();
    const apiUrl = parseTelegramApiBase(apiUrlRaw);
    if (apiUrlRaw && !apiUrl) {
      return res.redirect('/admin/telegram?flash=' + encodeURIComponent(t('admin.telegram.flashApiUrlInvalid')));
    }

    const buttonErrors = [...parseBotButtons(welcomeButtons).errors.map((e) => `Приветствие, ${e}`), ...parseBotButtons(announceButtons).errors.map((e) => `Анонс, ${e}`)];
    if (!req.body.test && buttonErrors.length) {
      return res.redirect('/admin/telegram?flash=' + encodeURIComponent('Кнопки не сохранены: ' + buttonErrors.join(' · ')));
    }

    const token = resolveTelegramTokenForAdmin(rawToken);

    if (isTest) {
      if (!token) {
        return res.redirect('/admin/telegram?flash=' + encodeURIComponent(t('admin.telegram.flashNoToken')));
      }
      try {
        const resp = await fetch(`${apiUrl || resolveTelegramApiBase()}/bot${token}/getMe`, { signal: AbortSignal.timeout(15000) });
        const data = await resp.json();
        if (!data.ok) throw new Error(data.description || 'Telegram API error');
        const username = data.result?.username ?? '?';
        return res.redirect('/admin/telegram?flash=' + encodeURIComponent(tp('admin.telegram.flashTestOk', { username })));
      } catch (err) {
        return res.redirect('/admin/telegram?flash=' + encodeURIComponent(tp('admin.telegram.flashTestErr', { message: err.message })));
      }
    }

    setTelegramSettings({
      ...(rawToken ? { token: rawToken } : {}),
      allowedUsers,
      accessMode,
      welcomeMessage,
      welcomeButtons,
      announceButtons,
      profileDescription,
      profileShortDescription,
      newBooksAnnounceEnabled,
      newBooksAnnounceTemplate: normalizeNewBooksAnnounceTemplate(newBooksAnnounceTemplate),
      enabled,
      apiUrl,
    });
    syncTelegramChatsFromLinkedUsers();
    restartTelegramBot().catch((err) => {
      logSystemEvent('warn', 'telegram-bot', 'ошибка перезапуска из админки', { error: err.message });
    });
    res.redirect('/admin/telegram?flash=' + encodeURIComponent(t('admin.telegram.flashSaved')));
  }));
}
