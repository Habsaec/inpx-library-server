import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADMIN_HELP_GROUPS,
  ADMIN_HELP_ILLUSTRATION_HEIGHT,
  ADMIN_HELP_ILLUSTRATION_WIDTH,
  ADMIN_HELP_LEVELS,
  ADMIN_HELP_SCREENSHOTS,
  ADMIN_HELP_SECTIONS,
  getAdminHelpModel,
  resolveHelpSectionForPath
} from '../src/help/admin-help-schema.js';
import { ADMIN_HELP_CONTENT_RU } from '../src/help/admin-help-ru.js';
import { ADMIN_HELP_CONTENT_EN } from '../src/help/admin-help-en.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_HELP_DIR = path.join(ROOT_DIR, 'public', 'help');

const EXPECTED_SECTION_IDS = [
  'overview',
  'dashboard',
  'sources',
  'duplicates',
  'content',
  'conversion',
  'users',
  'smtp',
  'telegram',
  'appearance',
  'theme-editor',
  'events',
  'live-logs',
  'update'
];

const EXPECTED_SCREENSHOT_IDS = [
  'overview',
  'dashboard',
  'sources',
  'sources-automation',
  'sources-tools',
  'duplicates',
  'duplicates-suppressed',
  'content',
  'content-collections',
  'conversion',
  'conversion-converter',
  'users',
  'users-activity',
  'users-books',
  'users-access',
  'users-sso',
  'smtp',
  'telegram',
  'telegram-templates',
  'appearance',
  'appearance-site',
  'appearance-theme-style',
  'appearance-theme-background',
  'appearance-theme-brand',
  'appearance-theme-effects',
  'events',
  'live-logs',
  'update',
  'update-updates'
];

const VALID_SECTION_SET = new Set(EXPECTED_SECTION_IDS);
const VALID_SCREENSHOT_MAP = new Map(ADMIN_HELP_SCREENSHOTS.map((shot) => [shot.id, shot]));
const VALID_CALLOUT_TYPES = new Set(['info', 'tip', 'warning']);

const BANNED_VISIBLE_PATTERNS = [
  /\bcacheMb\b/i,
  /\bmmapMb\b/i,
  /\bfastScan\b/i,
  /\bfolder_series\b/i,
  /\bshow_deleted_books\b/i,
  /\bexcluded_languages\b/i,
  /\bexcluded_genres\b/i,
  /\bdownload_filename_template\b/i,
  /\bpublicBaseUrl\b/i,
  /\bwhitelist_or_linked\b/i,
  /\blinked_only\b/i,
  /\bsiteName\b/i,
  /\bbook3d\b/i,
  /\breplaceUsers\b/i,
  /\bdumpconfig\b/i,
  /\bactive_books\b/i,
  /\bWHERE\s+deleted\b/i,
  /\bAES-256-GCM\b/i,
  /\bdry-run\b/i,
  /\bauto_clean\b/i,
  /\bSSE\b/,
  /\bmtime\b/i,
  /\bRSS\b/,
  /бинарник/i,
  /сайдкары/i,
  /инкрементальн/i,
  /каскадно очищает/i,
  /пресет/i
];

test('ADMIN_HELP_GROUPS, ADMIN_HELP_LEVELS, ADMIN_HELP_SCREENSHOTS, and ADMIN_HELP_SECTIONS match the 14-chapter / 29-view contract', () => {
  assert.deepEqual(ADMIN_HELP_GROUPS, ['start', 'core', 'access', 'site', 'system']);
  assert.deepEqual(ADMIN_HELP_LEVELS, ['core', 'optional', 'advanced']);
  assert.equal(ADMIN_HELP_ILLUSTRATION_WIDTH, 1200);
  assert.equal(ADMIN_HELP_ILLUSTRATION_HEIGHT, 720);
  assert.deepEqual(
    ADMIN_HELP_SECTIONS.map((s) => s.id),
    EXPECTED_SECTION_IDS
  );
  assert.deepEqual(
    ADMIN_HELP_SCREENSHOTS.map((s) => s.id),
    EXPECTED_SCREENSHOT_IDS
  );
  assert.equal(ADMIN_HELP_SCREENSHOTS.length, 29);

  const liveLogsShot = VALID_SCREENSHOT_MAP.get('live-logs');
  assert.equal(liveLogsShot?.darkOnly, true, 'live-logs screenshot must be darkOnly');

  const groupSet = new Set(ADMIN_HELP_GROUPS);
  const levelSet = new Set(ADMIN_HELP_LEVELS);
  for (const sec of ADMIN_HELP_SECTIONS) {
    assert.ok(groupSet.has(sec.group), `Invalid group for ${sec.id}: ${sec.group}`);
    assert.ok(levelSet.has(sec.defaultLevel), `Invalid defaultLevel for ${sec.id}: ${sec.defaultLevel}`);
    assert.ok(sec.route.startsWith('/admin'), `Route for ${sec.id} must start with /admin: ${sec.route}`);
    assert.equal('diagramId' in sec, false, `Legacy diagramId should be removed from ${sec.id}`);
    if (sec.screenshotId !== null) {
      assert.ok(VALID_SCREENSHOT_MAP.has(sec.screenshotId), `Unknown section screenshotId: ${sec.screenshotId}`);
    }
  }
});

test('RU and EN help content maintain strict 1:1 structural parity, valid targetSection links, and non-empty text', () => {
  const levelSet = new Set(ADMIN_HELP_LEVELS);
  const sectionMetaById = new Map(ADMIN_HELP_SECTIONS.map((s) => [s.id, s]));

  assert.deepEqual(Object.keys(ADMIN_HELP_CONTENT_RU.groups).sort(), [...ADMIN_HELP_GROUPS].sort());
  assert.deepEqual(Object.keys(ADMIN_HELP_CONTENT_EN.groups).sort(), [...ADMIN_HELP_GROUPS].sort());
  for (const g of ADMIN_HELP_GROUPS) {
    assert.ok(ADMIN_HELP_CONTENT_RU.groups[g].trim().length > 0, `Empty RU group label: ${g}`);
    assert.ok(ADMIN_HELP_CONTENT_EN.groups[g].trim().length > 0, `Empty EN group label: ${g}`);
  }

  for (const lvl of ADMIN_HELP_LEVELS) {
    assert.ok(ADMIN_HELP_CONTENT_RU.levels[lvl].label.trim().length > 0);
    assert.ok(ADMIN_HELP_CONTENT_RU.levels[lvl].hint.trim().length > 0);
    assert.ok(ADMIN_HELP_CONTENT_EN.levels[lvl].label.trim().length > 0);
    assert.ok(ADMIN_HELP_CONTENT_EN.levels[lvl].hint.trim().length > 0);
  }

  assert.deepEqual(Object.keys(ADMIN_HELP_CONTENT_RU.sections), EXPECTED_SECTION_IDS);
  assert.deepEqual(Object.keys(ADMIN_HELP_CONTENT_EN.sections), EXPECTED_SECTION_IDS);

  for (const id of EXPECTED_SECTION_IDS) {
    const meta = sectionMetaById.get(id);
    const ru = ADMIN_HELP_CONTENT_RU.sections[id];
    const en = ADMIN_HELP_CONTENT_EN.sections[id];

    const requiredSectionFields = meta.screenshotId
      ? ['title', 'navTitle', 'summary', 'leadNote', 'illustrationCaption', 'illustrationAlt']
      : ['title', 'navTitle', 'summary', 'leadNote'];

    for (const field of requiredSectionFields) {
      assert.ok(typeof ru[field] === 'string' && ru[field].trim().length > 0, `RU ${id}.${field} must be non-empty`);
      assert.ok(typeof en[field] === 'string' && en[field].trim().length > 0, `EN ${id}.${field} must be non-empty`);
    }

    for (const legacy of ['whenNeeded', 'canSkipIf', 'diagramCaption', 'diagramAriaLabel', 'diagramLabels']) {
      assert.equal(legacy in ru, false, `Legacy ${legacy} should be removed in RU ${id}`);
      assert.equal(legacy in en, false, `Legacy ${legacy} should be removed in EN ${id}`);
    }

    assert.equal(ru.subsections.length, en.subsections.length, `Subsection count mismatch in ${id}`);
    assert.ok(ru.subsections.length > 0, `Section ${id} must have at least one subsection`);

    for (let i = 0; i < ru.subsections.length; i += 1) {
      const rSub = ru.subsections[i];
      const eSub = en.subsections[i];
      assert.equal(rSub.id, eSub.id, `Subsection id mismatch in ${id}[${i}]`);
      assert.equal(Boolean(rSub.tabLabel), Boolean(eSub.tabLabel), `tabLabel presence mismatch in ${id}.${rSub.id}`);
      assert.equal(rSub.screenshotId || null, eSub.screenshotId || null, `screenshotId mismatch in ${id}.${rSub.id}`);
      assert.ok(rSub.title.trim().length > 0 && eSub.title.trim().length > 0);
      assert.ok(rSub.intro.trim().length > 0 && eSub.intro.trim().length > 0);

      if (meta.screenshotId === null) {
        assert.ok(rSub.screenshotId, `Multi-tab subsection ${id}.${rSub.id} must define screenshotId`);
        assert.ok(VALID_SCREENSHOT_MAP.has(rSub.screenshotId), `Unknown subsection screenshotId: ${rSub.screenshotId}`);
        assert.ok(rSub.illustrationCaption?.trim().length > 0, `Missing RU illustrationCaption in ${id}.${rSub.id}`);
        assert.ok(eSub.illustrationCaption?.trim().length > 0, `Missing EN illustrationCaption in ${id}.${rSub.id}`);
        assert.ok(rSub.illustrationAlt?.trim().length > 0, `Missing RU illustrationAlt in ${id}.${rSub.id}`);
        assert.ok(eSub.illustrationAlt?.trim().length > 0, `Missing EN illustrationAlt in ${id}.${rSub.id}`);
      } else {
        assert.equal(rSub.screenshotId || null, null, `Single-view subsection ${id}.${rSub.id} should not duplicate section screenshotId`);
      }

      assert.equal(rSub.options.length, eSub.options.length, `Option count mismatch in ${id}.${rSub.id}`);
      assert.ok(rSub.options.length > 0, `Subsection ${id}.${rSub.id} must have options`);
      for (let j = 0; j < rSub.options.length; j += 1) {
        const rOpt = rSub.options[j];
        const eOpt = eSub.options[j];
        assert.equal(rOpt.id, eOpt.id, `Option id mismatch in ${id}.${rSub.id}[${j}]`);
        assert.equal(rOpt.level, eOpt.level, `Option level mismatch in ${id}.${rSub.id}.${rOpt.id}`);
        assert.ok(levelSet.has(rOpt.level), `Invalid option level in ${id}.${rSub.id}.${rOpt.id}`);
        assert.equal('whenToUse' in rOpt, false, `Legacy whenToUse should be removed in RU ${id}.${rSub.id}.${rOpt.id}`);
        assert.equal('whenToUse' in eOpt, false, `Legacy whenToUse should be removed in EN ${id}.${rSub.id}.${eOpt.id}`);

        for (const f of ['name', 'description', 'keywords']) {
          assert.ok(typeof rOpt[f] === 'string' && rOpt[f].trim().length > 0, `Empty RU ${id}.${rSub.id}.${rOpt.id}.${f}`);
          assert.ok(typeof eOpt[f] === 'string' && eOpt[f].trim().length > 0, `Empty EN ${id}.${rSub.id}.${rOpt.id}.${f}`);
        }

        const rAdvice = (rOpt.advice || '').trim();
        const eAdvice = (eOpt.advice || '').trim();
        assert.equal(Boolean(rAdvice), Boolean(eAdvice), `advice presence mismatch in ${id}.${rSub.id}.${rOpt.id}`);

        const rTarget = rOpt.targetSection || '';
        const eTarget = eOpt.targetSection || '';
        assert.equal(rTarget, eTarget, `targetSection mismatch in ${id}.${rSub.id}.${rOpt.id}`);
        if (rTarget) {
          assert.ok(VALID_SECTION_SET.has(rTarget), `Invalid targetSection "${rTarget}" in ${id}.${rSub.id}.${rOpt.id}`);
        }
      }

      assert.equal(rSub.callouts.length, eSub.callouts.length, `Callout count mismatch in ${id}.${rSub.id}`);
      for (let c = 0; c < rSub.callouts.length; c += 1) {
        assert.equal(rSub.callouts[c].type, eSub.callouts[c].type);
        assert.ok(VALID_CALLOUT_TYPES.has(rSub.callouts[c].type));
        assert.ok(rSub.callouts[c].text.trim().length > 0);
        assert.ok(eSub.callouts[c].text.trim().length > 0);
      }
    }
  }

  // Overview starts with 3-step quickstart followed by task-based common-tasks with valid jump links
  const overviewRu = ADMIN_HELP_CONTENT_RU.sections.overview;
  assert.equal(overviewRu.subsections[0].id, 'quickstart');
  assert.equal(overviewRu.subsections[1].id, 'common-tasks');
  assert.ok(overviewRu.subsections[1].options.every((opt) => VALID_SECTION_SET.has(opt.targetSection)));
});

test('resolveHelpSectionForPath maps all admin routes including theme-editor and live-logs', () => {
  assert.equal(resolveHelpSectionForPath('/admin'), 'dashboard');
  assert.equal(resolveHelpSectionForPath('/admin/'), 'dashboard');
  assert.equal(resolveHelpSectionForPath('/admin/?tab=1'), 'dashboard');
  assert.equal(resolveHelpSectionForPath('/admin/sources'), 'sources');
  assert.equal(resolveHelpSectionForPath('/admin/sources/?tab=automation#top'), 'sources');
  assert.equal(resolveHelpSectionForPath('/admin/duplicates'), 'duplicates');
  assert.equal(resolveHelpSectionForPath('/admin/content'), 'content');
  assert.equal(resolveHelpSectionForPath('/admin/languages'), 'content');
  assert.equal(resolveHelpSectionForPath('/admin/conversion'), 'conversion');
  assert.equal(resolveHelpSectionForPath('/admin/users'), 'users');
  assert.equal(resolveHelpSectionForPath('/admin/smtp'), 'smtp');
  assert.equal(resolveHelpSectionForPath('/admin/telegram'), 'telegram');
  assert.equal(resolveHelpSectionForPath('/admin/appearance'), 'appearance');
  assert.equal(resolveHelpSectionForPath('/admin/appearance/theme'), 'theme-editor');
  assert.equal(resolveHelpSectionForPath('/admin/appearance/theme?theme=winter#effects'), 'theme-editor');
  assert.equal(resolveHelpSectionForPath('/admin/appearance/theme/preview'), 'theme-editor');
  assert.equal(resolveHelpSectionForPath('/admin/events'), 'events');
  assert.equal(resolveHelpSectionForPath('/admin/live-logs'), 'live-logs');
  assert.equal(resolveHelpSectionForPath('/admin/live-logs/'), 'live-logs');
  assert.equal(resolveHelpSectionForPath('/admin/update'), 'update');

  assert.equal(resolveHelpSectionForPath('/admin/help'), null);
  assert.equal(resolveHelpSectionForPath('/admin/help?section=sources'), null);
  assert.equal(resolveHelpSectionForPath('/admin/unknown'), null);
  assert.equal(resolveHelpSectionForPath('/catalog'), null);
  assert.equal(resolveHelpSectionForPath(''), null);
  assert.equal(resolveHelpSectionForPath(null), null);
  assert.equal(resolveHelpSectionForPath(undefined), null);
});

test('getAdminHelpModel resolves chapter and subsection WebP illustrations for all 14 chapters and 29 views', () => {
  for (const locale of ['ru', 'en']) {
    const model = getAdminHelpModel(locale);
    assert.equal(model.locale, locale);
    assert.equal(model.groups.length, ADMIN_HELP_GROUPS.length);
    assert.equal(model.sections.length, EXPECTED_SECTION_IDS.length);

    const seenShotIds = [];
    const assertValidIllustration = (ill, contextLabel) => {
      const meta = VALID_SCREENSHOT_MAP.get(ill.id);
      assert.ok(meta, `Unknown illustration id ${ill.id} on ${contextLabel}`);
      seenShotIds.push(ill.id);
      const expectedDark = `/help/${ill.id}-${locale}-dark.webp`;
      const expectedLight = meta.darkOnly ? expectedDark : `/help/${ill.id}-${locale}-light.webp`;
      assert.equal(ill.darkSrc, expectedDark, `Unexpected darkSrc on ${contextLabel}`);
      assert.equal(ill.lightSrc, expectedLight, `Unexpected lightSrc on ${contextLabel}`);
      assert.equal(ill.width, 1200);
      assert.equal(ill.height, 720);
      assert.ok(ill.alt.trim().length > 0, `Empty alt on ${contextLabel}`);
      assert.ok(ill.caption.trim().length > 0, `Empty caption on ${contextLabel}`);
    };

    for (const sec of model.sections) {
      assert.equal(typeof sec.leadNote, 'string');
      assert.ok(sec.leadNote.length > 0);
      assert.equal('diagram' in sec, false, `Legacy diagram field should not exist on ${locale}:${sec.id}`);

      if (sec.illustration) {
        assertValidIllustration(sec.illustration, `${locale}:${sec.id}`);
        for (const sub of sec.subsections) {
          assert.equal(sub.illustration, null, `Single-view subsection ${sec.id}.${sub.id} should not carry illustration`);
        }
      } else {
        for (const sub of sec.subsections) {
          assert.ok(sub.illustration, `Multi-tab subsection ${locale}:${sec.id}.${sub.id} must carry illustration`);
          assertValidIllustration(sub.illustration, `${locale}:${sec.id}.${sub.id}`);
        }
      }
    }

    assert.deepEqual(
      [...seenShotIds].sort(),
      [...EXPECTED_SCREENSHOT_IDS].sort(),
      `Model for ${locale} must reference every one of the 29 screenshots exactly once`
    );
    assert.equal(seenShotIds.length, 29);

    const liveLogsSec = model.sections.find((s) => s.id === 'live-logs');
    assert.equal(liveLogsSec.illustration.darkSrc, `/help/live-logs-${locale}-dark.webp`);
    assert.equal(liveLogsSec.illustration.lightSrc, `/help/live-logs-${locale}-dark.webp`);
  }

  const fallbackMissing = getAdminHelpModel();
  assert.equal(fallbackMissing.locale, 'ru');
  const fallbackUnknown = getAdminHelpModel('de');
  assert.equal(fallbackUnknown.locale, 'ru');
});

test('All 114 localized dark/light WebP screenshots exist on disk and are valid non-empty WebP files', () => {
  let fileCount = 0;
  for (const shot of ADMIN_HELP_SCREENSHOTS) {
    const themes = shot.darkOnly ? ['dark'] : ['dark', 'light'];
    for (const locale of ['ru', 'en']) {
      for (const theme of themes) {
        fileCount += 1;
        const filename = `${shot.id}-${locale}-${theme}.webp`;
        const filePath = path.join(PUBLIC_HELP_DIR, filename);
        assert.ok(fs.existsSync(filePath), `Missing help screenshot: public/help/${filename}`);
        const stat = fs.statSync(filePath);
        assert.ok(stat.size > 1000, `Help screenshot looks unexpectedly small (${stat.size} B): ${filename}`);
        const header = Buffer.alloc(12);
        const fd = fs.openSync(filePath, 'r');
        try {
          fs.readSync(fd, header, 0, 12, 0);
        } finally {
          fs.closeSync(fd);
        }
        assert.equal(header.subarray(0, 4).toString('ascii'), 'RIFF', `Invalid RIFF header in ${filename}`);
        assert.equal(header.subarray(8, 12).toString('ascii'), 'WEBP', `Invalid WEBP signature in ${filename}`);
      }
    }
  }
  assert.equal(fileCount, 114);
});

test('Visible help titles, prose, callouts, and screenshot labels do not leak banned raw internal identifiers', () => {
  for (const locale of ['ru', 'en']) {
    const model = getAdminHelpModel(locale);
    const visibleChunks = [];

    for (const grp of model.groups) {
      visibleChunks.push([`group:${grp.id}`, grp.label]);
    }
    for (const [lvlId, lvl] of Object.entries(model.levels)) {
      visibleChunks.push([`level:${lvlId}.label`, lvl.label]);
      visibleChunks.push([`level:${lvlId}.hint`, lvl.hint]);
    }
    for (const sec of model.sections) {
      visibleChunks.push([`${sec.id}.title`, sec.title]);
      visibleChunks.push([`${sec.id}.navTitle`, sec.navTitle]);
      visibleChunks.push([`${sec.id}.summary`, sec.summary]);
      visibleChunks.push([`${sec.id}.leadNote`, sec.leadNote]);
      if (sec.illustration) {
        visibleChunks.push([`${sec.id}.illustration.caption`, sec.illustration.caption]);
        visibleChunks.push([`${sec.id}.illustration.alt`, sec.illustration.alt]);
      }

      for (const sub of sec.subsections) {
        visibleChunks.push([`${sec.id}.${sub.id}.tabLabel`, sub.tabLabel]);
        visibleChunks.push([`${sec.id}.${sub.id}.title`, sub.title]);
        visibleChunks.push([`${sec.id}.${sub.id}.intro`, sub.intro]);
        if (sub.illustration) {
          visibleChunks.push([`${sec.id}.${sub.id}.illustration.caption`, sub.illustration.caption]);
          visibleChunks.push([`${sec.id}.${sub.id}.illustration.alt`, sub.illustration.alt]);
        }
        for (const opt of sub.options) {
          visibleChunks.push([`${sec.id}.${sub.id}.${opt.id}.name`, opt.name]);
          visibleChunks.push([`${sec.id}.${sub.id}.${opt.id}.description`, opt.description]);
          if (opt.advice) {
            visibleChunks.push([`${sec.id}.${sub.id}.${opt.id}.advice`, opt.advice]);
          }
        }
        for (let i = 0; i < sub.callouts.length; i += 1) {
          visibleChunks.push([`${sec.id}.${sub.id}.callout[${i}]`, sub.callouts[i].text]);
        }
      }
    }

    for (const [loc, text] of visibleChunks) {
      for (const pattern of BANNED_VISIBLE_PATTERNS) {
        assert.equal(
          pattern.test(text),
          false,
          `Banned raw identifier ${pattern} leaked into ${locale} ${loc}: "${text}"`
        );
      }
    }
  }
});
