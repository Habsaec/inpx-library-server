import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADMIN_HELP_SCREENSHOTS,
  getAdminHelpModel
} from '../../src/help/admin-help-schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SITE_DIR, '..');

const SRC_HELP_IMG_DIR = path.join(REPO_ROOT, 'public', 'help');
const DEST_HELP_IMG_DIR = path.join(SITE_DIR, 'public', 'help');

const LOCALE_CONFIG = [
  {
    locale: 'en',
    outDir: path.join(SITE_DIR, 'src', 'content', 'docs', 'admin-guide'),
    shotImport: '../../../components/AdminGuideShot.astro',
    overviewTitle: 'INPX Library Server wiki',
    overviewSidebarLabel: 'Wiki index',
    overviewDescription: 'Installation, catalog management, reading, backups and troubleshooting.',
    start: [
      '[Install the server](../install/) on your computer, NAS or in Docker.',
      '[Sign in and run the setup wizard](../getting-started/) to add books and choose who can access them.',
      '[Open the catalog](../reading/) and check that you can read a book. [Schedule backups](./update/) to protect your settings and reading data.',
    ],
    tabPill: (name) => `${name} tab`,
    jumpLabel: (targetTitle) => `Read more: ${targetTitle} →`
  },
  {
    locale: 'ru',
    outDir: path.join(SITE_DIR, 'src', 'content', 'docs', 'ru', 'admin-guide'),
    shotImport: '../../../../components/AdminGuideShot.astro',
    overviewTitle: 'Вики INPX Library Server',
    overviewSidebarLabel: 'Оглавление вики',
    overviewDescription: 'Установка, управление каталогом, чтение, резервные копии и диагностика.',
    start: [
      '[Установите сервер](../install/) на компьютер, NAS или в Docker.',
      '[Войдите и пройдите мастер настройки](../getting-started/). Добавьте книги и выберите, кому доступна библиотека.',
      '[Откройте каталог](../reading/) и проверьте, что книга читается. [Настройте резервные копии](./update/), чтобы сохранить настройки и данные читателей.',
    ],
    tabPill: (name) => `Вкладка «${name}»`,
    jumpLabel: (targetTitle) => `Подробнее: ${targetTitle} →`
  }
];

const CALLOUT_TO_ASIDE = {
  tip: 'tip',
  info: 'note',
  warning: 'caution'
};

/**
 * Escapes prose text so MDX/JSX never treats `<`, `>`, `{`, `}` or `&` as syntax.
 */
function escapeMdxText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;');
}

function sectionFilename(sectionId) {
  return sectionId === 'overview' ? 'index.mdx' : `${sectionId}.mdx`;
}

function relativeSectionHref(fromSectionId, targetSectionId) {
  if (fromSectionId === 'overview') {
    return targetSectionId === 'overview' ? './' : `./${targetSectionId}/`;
  }
  return targetSectionId === 'overview' ? '../' : `../${targetSectionId}/`;
}

function renderShot(illustration, locale) {
  if (!illustration) return '';
  const alt = illustration.alt || illustration.caption || '';
  const caption = illustration.caption || '';
  return [
    '<AdminGuideShot',
    `  id={${JSON.stringify(illustration.id)}}`,
    `  locale={${JSON.stringify(locale)}}`,
    `  darkOnly={${Boolean(illustration.darkOnly)}}`,
    `  alt={${JSON.stringify(alt)}}`,
    `  caption={${JSON.stringify(caption)}}`,
    '/>'
  ].join('\n');
}

function renderSectionMdx(section, index, model, cfg, sectionsById) {
  const { locale, levels } = model;
  let usesBadge = false;
  let usesAside = false;
  let usesShot = Boolean(section.illustration);

  for (const sub of section.subsections) {
    if (sub.illustration) usesShot = true;
    if (sub.callouts.length > 0) usesAside = true;
    for (const opt of sub.options) {
      if (opt.level === 'core' || opt.level === 'advanced') {
        usesBadge = true;
      }
    }
  }

  const isOverview = section.id === 'overview';
  const pageTitle = isOverview ? cfg.overviewTitle : section.title;
  const sidebarLabel = isOverview ? cfg.overviewSidebarLabel : (section.navTitle || section.title);
  const sidebarOrder = isOverview ? 0 : index + 1;

  const lines = [
    '---',
    `title: ${JSON.stringify(pageTitle)}`,
    `description: ${JSON.stringify(isOverview ? cfg.overviewDescription : section.summary)}`,
    'editUrl: false',
    'sidebar:',
    `  label: ${JSON.stringify(sidebarLabel)}`,
    `  order: ${sidebarOrder}`,
    '---',
    ''
  ];

  const starlightImports = [];
  if (usesAside) starlightImports.push('Aside');
  if (usesBadge) starlightImports.push('Badge');
  if (starlightImports.length > 0) {
    lines.push(`import { ${starlightImports.join(', ')} } from '@astrojs/starlight/components';`);
  }
  if (isOverview) {
    lines.push(`import WikiIndex from ${JSON.stringify(cfg.shotImport.replace('AdminGuideShot', 'WikiIndex'))};`);
  }
  if (usesShot) {
    lines.push(`import AdminGuideShot from ${JSON.stringify(cfg.shotImport)};`);
  }
  if (starlightImports.length > 0 || usesShot) {
    lines.push('');
  }

  if (!isOverview && section.summary) {
    lines.push(escapeMdxText(section.summary));
    lines.push('');
  }

  if (!isOverview && section.leadNote) {
    lines.push(`<p class="ag-lead-note">${escapeMdxText(section.leadNote)}</p>`);
    lines.push('');
  }

  if (!isOverview && section.illustration) {
    lines.push(renderShot(section.illustration, locale));
    lines.push('');
  }

  for (const sub of section.subsections) {
    lines.push(`## ${escapeMdxText(sub.title)}`);
    lines.push('');

    if (isOverview && sub.id === 'quickstart') {
      lines.push(...cfg.start.map((step, i) => (i + 1) + '. ' + step), '');
      continue;
    }
    if (isOverview && sub.id === 'common-tasks') {
      lines.push('<WikiIndex />', '');
      if (section.illustration) lines.push(renderShot(section.illustration, locale), '');
      continue;
    }

    if (sub.tabLabel) {
      lines.push(`<p class="ag-tab-pill">${escapeMdxText(cfg.tabPill(sub.tabLabel))}</p>`);
      lines.push('');
    }

    if (sub.intro) {
      lines.push(escapeMdxText(sub.intro));
      lines.push('');
    }

    if (sub.illustration) {
      lines.push(renderShot(sub.illustration, locale));
      lines.push('');
    }

    if (sub.options.length > 0) {
      lines.push('<div class="ag-options">');
      for (const opt of sub.options) {
        const badgeTag =
          opt.level === 'core'
            ? `<Badge text={${JSON.stringify(levels.core.label)}} variant="tip" />`
            : opt.level === 'advanced'
              ? `<Badge text={${JSON.stringify(levels.advanced.label)}} variant="note" />`
              : '';

        lines.push('  <div class="ag-option">');
        lines.push('    <div class="ag-option-head">');
        lines.push(`      <strong class="ag-option-title">${escapeMdxText(opt.name)}</strong>`);
        if (badgeTag) {
          lines.push(`      ${badgeTag}`);
        }
        lines.push('    </div>');
        if (opt.description) {
          lines.push(`    <p class="ag-option-desc">${escapeMdxText(opt.description)}</p>`);
        }
        if (opt.advice) {
          lines.push(`    <p class="ag-option-advice">${escapeMdxText(opt.advice)}</p>`);
        }
        const readerPage = isOverview && {
          'web-and-lite': ['reading', 'Чтение в браузере', 'Reading in a browser'],
          'android-app': ['android', 'Приложение для Android', 'Android app'],
          'opds-koreader': ['opds', 'OPDS и KOReader', 'OPDS and KOReader']
        }[opt.id];
        if (readerPage) {
          const [slug, ru, en] = readerPage;
          lines.push(`    <a class="ag-jump" href="../${slug}/">${cfg.jumpLabel(locale === 'ru' ? ru : en)}</a>`);
        } else if (opt.targetSection) {
          const target = sectionsById.get(opt.targetSection);
          if (!target) {
            throw new Error(
              `Unknown targetSection "${opt.targetSection}" referenced in ${locale}/${section.id}/${opt.id}`
            );
          }
          const href = relativeSectionHref(section.id, target.id);
          const label = cfg.jumpLabel(target.navTitle || target.title);
          lines.push(`    <a class="ag-jump" href=${JSON.stringify(href)}>${escapeMdxText(label)}</a>`);
        }
        lines.push('  </div>');
      }
      lines.push('</div>');
      lines.push('');
    }

    for (const callout of sub.callouts) {
      const asideType = CALLOUT_TO_ASIDE[callout.type] || 'note';
      lines.push(`<Aside type=${JSON.stringify(asideType)}>`);
      lines.push(escapeMdxText(callout.text));
      lines.push('</Aside>');
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

async function syncLocaleDocs(cfg) {
  const model = getAdminHelpModel(cfg.locale);
  const sectionsById = new Map(model.sections.map((s) => [s.id, s]));

  await mkdir(cfg.outDir, { recursive: true });

  const expectedFiles = new Set();
  for (let i = 0; i < model.sections.length; i += 1) {
    const section = model.sections[i];
    const filename = sectionFilename(section.id);
    expectedFiles.add(filename);
    const mdx = renderSectionMdx(section, i, model, cfg, sectionsById);
    await writeFile(path.join(cfg.outDir, filename), mdx, 'utf8');
  }

  const existing = await readdir(cfg.outDir);
  for (const name of existing) {
    if (!expectedFiles.has(name)) {
      await rm(path.join(cfg.outDir, name), { recursive: true, force: true });
    }
  }

  return expectedFiles.size;
}

async function syncScreenshots() {
  await mkdir(DEST_HELP_IMG_DIR, { recursive: true });

  const expectedFiles = new Set();
  for (const shot of ADMIN_HELP_SCREENSHOTS) {
    for (const locale of ['en', 'ru']) {
      expectedFiles.add(`${shot.id}-${locale}-dark.webp`);
      if (!shot.darkOnly) {
        expectedFiles.add(`${shot.id}-${locale}-light.webp`);
      }
    }
  }

  const srcFiles = (await readdir(SRC_HELP_IMG_DIR)).filter((name) => name.endsWith('.webp'));
  const srcSet = new Set(srcFiles);
  const missing = [...expectedFiles].filter((name) => !srcSet.has(name));
  if (missing.length > 0) {
    throw new Error(`Missing admin help screenshots in public/help/: ${missing.join(', ')}`);
  }

  for (const name of srcFiles) {
    await copyFile(path.join(SRC_HELP_IMG_DIR, name), path.join(DEST_HELP_IMG_DIR, name));
  }

  const existing = await readdir(DEST_HELP_IMG_DIR);
  for (const name of existing) {
    if (!srcSet.has(name)) {
      await rm(path.join(DEST_HELP_IMG_DIR, name), { recursive: true, force: true });
    }
  }

  return srcFiles.length;
}

async function main() {
  const counts = [];
  for (const cfg of LOCALE_CONFIG) {
    const pageCount = await syncLocaleDocs(cfg);
    counts.push(`${cfg.locale}:${pageCount}`);
  }
  const imgCount = await syncScreenshots();
  console.log(`[sync-admin-guide] synced ${counts.join(', ')} MDX pages and ${imgCount} WebP screenshots.`);
}

main().catch((err) => {
  console.error('[sync-admin-guide] failed:', err);
  process.exitCode = 1;
});
