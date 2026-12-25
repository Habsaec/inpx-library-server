import path from 'node:path';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { config } from '../../config.js';
import { catalogFilterData } from './conversion-content.js';
import { resolvePublicBaseUrl } from '../../services/password-reset.js';
import { hasKosyncPassword } from '../../kosync.js';
import { db, getSmtpSettings, getTelegramSettings, getEreaderEmail, getSources, getSetting, setSetting, getMeta, setMeta } from '../../db.js';
import { getIndexStatus } from '../../inpx.js';
import { getLocale, setDefaultLocale, t } from '../../i18n.js';
import { requireAdminWeb } from '../../middleware/auth.js';
import { clearPageDataCache } from '../../services/cache.js';
import { isRunningInDocker } from '../../services/self-update.js';
import { logSystemEvent } from '../../services/system-events.js';
import { getScheduleConfig } from '../../services/scheduler.js';
import { listPortableBackups, getPortableBackupSchedule, hasBackupPassword } from '../../services/portable-backup-store.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { renderSetup } from '../../templates/admin/setup.js';

function steps(mode) {
  const full = mode === 'full';
  return ['welcome', 'library', 'sources', ...(full ? ['catalog'] : []), 'access',
    ...(full ? ['extras'] : []), 'backup', 'summary'];
}

function progress(user) {
  const key = 'admin_setup:' + user.username;
  const [mode, step] = (getMeta(key) || 'quick:welcome').split(':');
  const pages = steps(mode);
  if (step === 'restore') pages[0] = 'restore';
  return { key, mode, pages, step: pages.includes(step) ? step : 'welcome' };
}

// The selector lists local folders and candidate indexes only. Never read file contents.
async function directories(raw) {
  const windows = process.platform === 'win32';
  if (!raw && windows) {
    const drives = await Promise.all([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(async letter => {
      const root = letter + ':\\';
      try { await fs.access(root); return root; } catch { return null; }
    }));
    return { current: '', parent: null, folders: drives.filter(Boolean), files: [] };
  }
  const input = raw || '/';
  if (!path.isAbsolute(input) || input.length > 4096 || /[\x00-\x1f]/.test(input) ||
      (windows && !/^[a-z]:[\\/]/i.test(input)) || input.split(/[\\/]/).some(p => p.startsWith('.'))) throw new Error();
  const current = path.resolve(input);
  if (path.relative(current, await fs.realpath(current)) !== '') throw new Error();
  const parent = path.dirname(current);
  const folders = [], files = [];
  let truncated = false;
  const dir = await fs.opendir(current);
  let scanned = 0;
  for await (const entry of dir) {
    if (++scanned > 4096 || folders.length + files.length >= 250) { truncated = true; break; }
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) folders.push(entry.name);
    else if (entry.isFile() && /\.(inpx|jsonl(?:\.gz|\.zst)?|zip)$/i.test(entry.name)) files.push(entry.name);
  }
  return { current, parent: current === parent ? (windows ? '' : null) : parent,
    folders: folders.sort(), files: files.sort(), separator: path.sep, truncated };
}

export function registerSetupRoutes(app, { getCachedStats, setSiteName, setAllowAnonymousDownload, isTelegramBotRunning }, buildRegistrationInviteUrl) {
  app.post('/admin/setup/folders', requireAdminWeb, asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await directories(String(req.body.path || '').trim()));
    } catch {
      res.status(400).json({ error: t('admin.probe.pathUnreadable') });
    }
  }));

  app.get('/admin/setup', requireAdminWeb, asyncHandler(async (req, res) => {
    const state = progress(req.user);
    const showCopies = ['backup', 'summary'].includes(state.step);
    const sources = getSources().filter(s => s.enabled);
    const converter = config.fb2cngPath && await fs.access(config.fb2cngPath, fs.constants.X_OK).then(() => true, () => false);
    const indexStatus = getIndexStatus();
    const base = resolvePublicBaseUrl(req);
    const invite = getSetting('registration_invite_token') || '';
    const extras = {};
    if (state.step === 'extras') {
      const { pass, ...smtp } = getSmtpSettings();
      const { token, ...tg } = getTelegramSettings();
      Object.assign(extras, {
        smtp: { ...smtp, hasPassword: Boolean(pass) },
        tg: { ...tg, token: Boolean(token), apiUrlDefault: config.telegramApiBase },
        botRunning: isTelegramBotRunning(), base,
        ereaderEmail: getEreaderEmail(req.user.username),
        kosyncHasPassword: hasKosyncPassword(req.user.username)
      });
    }
    res.set('Cache-Control', 'no-store').send(renderSetup({
      ...state, ...extras, user: req.user, stats: getCachedStats(), indexStatus,
      filters: state.step === 'catalog' && !indexStatus.active ? catalogFilterData() : null,
      inviteUrl: buildRegistrationInviteUrl(req, invite),
      csrfToken: req.csrfToken || '', locale: getLocale(), inDocker: isRunningInDocker(),
      name: getSetting('site_name') || '', defaultLocale: getSetting('default_locale') || 'auto',
      sources, converter, schedule: getScheduleConfig(),
      anonymous: getSetting('allow_anonymous_browse') === '1',
      registration: getSetting('allow_registration') === '1', invite: Boolean(invite),
      portable: { backups: showCopies ? await listPortableBackups() : [],
        schedule: getPortableBackupSchedule(), hasPassword: hasBackupPassword() }
    }));
  }));

  app.post('/admin/setup', requireAdminWeb, (req, res) => {
    const { key, mode, step, pages } = progress(req.user);
    // The shared submit spinner mirrors the submitter in a hidden field.
    const body = { ...req.body };
    for (const field of ['action', 'target']) {
      if (Array.isArray(body[field])) body[field] = body[field].at(-1);
    }
    const back = () => res.redirect(303, '/admin/setup');
    if (body.step !== step) return back();
    const move = (page, nextMode = mode) => {
      setMeta(key, nextMode + ':' + page);
      return back();
    };
    if (body.action === 'pause' || (step === 'summary' && body.action === 'finish')) {
      if (body.action === 'finish') setMeta(key, 'quick:welcome');
      setMeta('admin_setup_pending', '0');
      return res.redirect(303, body.target === 'app' ? '/profile/settings' : body.target === 'home' ? '/' : '/admin');
    }
    const index = pages.indexOf(step);
    if (body.action === 'back') return move(pages[index - 1] || 'welcome');
    if (body.action === 'restart') return move('welcome');
    if (body.action !== 'next' || step === 'summary') return res.sendStatus(400);
    if (step === 'welcome') {
      return move(body.start === 'restore' ? 'restore' : 'library', body.mode === 'full' ? 'full' : 'quick');
    }
    if (step === 'library') {
      const name = String(body.name ?? '').trim();
      if (name.length > 120 || !['ru', 'en', 'auto'].includes(body.locale)) return res.sendStatus(400);
      db.transaction(() => {
        setSetting('site_name', name);
        setSetting('default_locale', body.locale);
      })();
      setSiteName(name);
      setDefaultLocale(body.locale);
      clearPageDataCache();
    }
    if (step === 'access' && body.access !== 'keep') {
      if (!['private', 'family', 'public'].includes(body.access)) return res.sendStatus(400);
      db.transaction(() => {
        if (body.access === 'family' && !getSetting('registration_invite_token')) {
          setSetting('registration_invite_token', randomBytes(16).toString('base64url'));
        }
        setSetting('allow_registration', body.access === 'family' ? '1' : '0');
        setSetting('allow_anonymous_browse', body.access === 'public' ? '1' : '0');
        setSetting('allow_anonymous_read', '0');
        setSetting('anonymous_samples_only', '0');
        setSetting('allow_anonymous_download', '0');
        setSetting('allow_anonymous_opds', '0');
      })();
      setAllowAnonymousDownload(false);
      clearPageDataCache();
      logSystemEvent('info', 'admin', 'setup access updated', { actor: req.user.username, access: body.access });
    }
    return move(pages[index + 1]);
  });
}
