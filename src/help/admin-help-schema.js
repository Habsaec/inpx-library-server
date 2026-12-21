import { ADMIN_HELP_CONTENT_RU } from './admin-help-ru.js';
import { ADMIN_HELP_CONTENT_EN } from './admin-help-en.js';

export const ADMIN_HELP_GROUPS = ['start', 'core', 'access', 'site', 'system'];

export const ADMIN_HELP_LEVELS = ['core', 'optional', 'advanced'];

export const ADMIN_HELP_ILLUSTRATION_WIDTH = 1200;
export const ADMIN_HELP_ILLUSTRATION_HEIGHT = 720;

export const ADMIN_HELP_SCREENSHOTS = [
  { id: 'overview' },
  { id: 'dashboard' },
  { id: 'sources' },
  { id: 'sources-automation' },
  { id: 'sources-tools' },
  { id: 'duplicates' },
  { id: 'duplicates-suppressed' },
  { id: 'content' },
  { id: 'content-collections' },
  { id: 'conversion' },
  { id: 'conversion-converter' },
  { id: 'users' },
  { id: 'users-activity' },
  { id: 'users-books' },
  { id: 'users-access' },
  { id: 'users-sso' },
  { id: 'smtp' },
  { id: 'telegram' },
  { id: 'telegram-templates' },
  { id: 'appearance' },
  { id: 'appearance-site' },
  { id: 'appearance-theme-style' },
  { id: 'appearance-theme-background' },
  { id: 'appearance-theme-brand' },
  { id: 'appearance-theme-effects' },
  { id: 'events' },
  { id: 'live-logs', darkOnly: true },
  { id: 'update' },
  { id: 'update-updates' }
];

const SCREENSHOT_BY_ID = new Map(ADMIN_HELP_SCREENSHOTS.map((shot) => [shot.id, shot]));

export const ADMIN_HELP_SECTIONS = [
  { id: 'overview',     group: 'start',  route: '/admin',                  defaultLevel: 'core',     screenshotId: 'overview' },
  { id: 'dashboard',    group: 'core',   route: '/admin',                  defaultLevel: 'core',     screenshotId: 'dashboard' },
  { id: 'sources',      group: 'core',   route: '/admin/sources',          defaultLevel: 'core',     screenshotId: null },
  { id: 'duplicates',   group: 'core',   route: '/admin/duplicates',       defaultLevel: 'optional', screenshotId: null },
  { id: 'content',      group: 'core',   route: '/admin/content',          defaultLevel: 'core',     screenshotId: null },
  { id: 'conversion',   group: 'core',   route: '/admin/conversion',       defaultLevel: 'optional', screenshotId: null },
  { id: 'users',        group: 'access', route: '/admin/users',            defaultLevel: 'core',     screenshotId: null },
  { id: 'smtp',         group: 'access', route: '/admin/smtp',             defaultLevel: 'optional', screenshotId: 'smtp' },
  { id: 'telegram',     group: 'access', route: '/admin/telegram',         defaultLevel: 'optional', screenshotId: null },
  { id: 'appearance',   group: 'site',   route: '/admin/appearance',       defaultLevel: 'optional', screenshotId: null },
  { id: 'theme-editor', group: 'site',   route: '/admin/appearance/theme', defaultLevel: 'optional', screenshotId: null },
  { id: 'events',       group: 'system', route: '/admin/events',           defaultLevel: 'advanced', screenshotId: 'events' },
  { id: 'live-logs',    group: 'system', route: '/admin/live-logs',        defaultLevel: 'advanced', screenshotId: 'live-logs' },
  { id: 'update',       group: 'system', route: '/admin/update',           defaultLevel: 'core',     screenshotId: null }
];

const PATH_TO_SECTION = {
  '/admin': 'dashboard',
  '/admin/sources': 'sources',
  '/admin/duplicates': 'duplicates',
  '/admin/content': 'content',
  '/admin/languages': 'content',
  '/admin/conversion': 'conversion',
  '/admin/users': 'users',
  '/admin/smtp': 'smtp',
  '/admin/telegram': 'telegram',
  '/admin/appearance': 'appearance',
  '/admin/appearance/theme': 'theme-editor',
  '/admin/events': 'events',
  '/admin/live-logs': 'live-logs',
  '/admin/update': 'update',
  '/admin/help': null
};

/**
 * Maps an admin URL pathname (with optional query/hash/trailing slash) to the matching
 * Admin Help section ID, or `null` for `/admin/help` and unknown paths.
 *
 * @param {string} pathname
 * @returns {string | null}
 */
export function resolveHelpSectionForPath(pathname) {
  if (typeof pathname !== 'string' || !pathname) return null;
  let clean = pathname.trim();
  const qIndex = clean.search(/[?#]/);
  if (qIndex !== -1) clean = clean.slice(0, qIndex);
  if (clean.length > 1) clean = clean.replace(/\/+$/, '');
  if (Object.prototype.hasOwnProperty.call(PATH_TO_SECTION, clean)) {
    return PATH_TO_SECTION[clean];
  }
  if (clean.startsWith('/admin/appearance/theme/')) {
    return 'theme-editor';
  }
  return null;
}

const CONTENT_BY_LOCALE = {
  ru: ADMIN_HELP_CONTENT_RU,
  en: ADMIN_HELP_CONTENT_EN
};

function buildIllustration(screenshotId, locale, alt, caption) {
  if (!screenshotId) return null;
  const meta = SCREENSHOT_BY_ID.get(screenshotId);
  const darkSrc = `/help/${screenshotId}-${locale}-dark.webp`;
  const lightSrc = meta?.darkOnly ? darkSrc : `/help/${screenshotId}-${locale}-light.webp`;
  return {
    id: screenshotId,
    darkSrc,
    lightSrc,
    darkOnly: Boolean(meta?.darkOnly),
    width: ADMIN_HELP_ILLUSTRATION_WIDTH,
    height: ADMIN_HELP_ILLUSTRATION_HEIGHT,
    alt: alt || '',
    caption: caption || ''
  };
}

/**
 * Builds the complete localized Admin Help model, including theme-aware WebP screenshot metadata
 * at chapter level (for single-view screens) and subsection level (for tabbed screens).
 *
 * @param {string} [locale]
 */
export function getAdminHelpModel(locale) {
  const normalizedLocale = locale === 'en' ? 'en' : 'ru';
  const content = CONTENT_BY_LOCALE[normalizedLocale];

  const groups = ADMIN_HELP_GROUPS.map((id) => ({
    id,
    label: content.groups[id]
  }));

  const levels = {};
  for (const levelId of ADMIN_HELP_LEVELS) {
    levels[levelId] = {
      label: content.levels[levelId].label,
      hint: content.levels[levelId].hint
    };
  }

  const sections = ADMIN_HELP_SECTIONS.map((meta) => {
    const sec = content.sections[meta.id];
    return {
      id: meta.id,
      group: meta.group,
      route: meta.route,
      defaultLevel: meta.defaultLevel,
      title: sec.title,
      navTitle: sec.navTitle,
      summary: sec.summary,
      leadNote: sec.leadNote || '',
      illustration: meta.screenshotId
        ? buildIllustration(meta.screenshotId, normalizedLocale, sec.illustrationAlt, sec.illustrationCaption)
        : null,
      subsections: sec.subsections.map((sub) => ({
        id: sub.id,
        tabLabel: sub.tabLabel || '',
        title: sub.title,
        intro: sub.intro,
        illustration: sub.screenshotId
          ? buildIllustration(sub.screenshotId, normalizedLocale, sub.illustrationAlt, sub.illustrationCaption)
          : null,
        options: (sub.options || []).map((opt) => ({
          id: opt.id,
          name: opt.name,
          level: opt.level,
          description: opt.description,
          advice: opt.advice || '',
          keywords: opt.keywords || '',
          targetSection: opt.targetSection || ''
        })),
        callouts: (sub.callouts || []).map((c) => ({
          type: c.type,
          text: c.text
        }))
      }))
    };
  });

  return {
    locale: normalizedLocale,
    groups,
    levels,
    sections
  };
}
