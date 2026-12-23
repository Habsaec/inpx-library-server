import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// GitHub Pages (project site). With a custom domain set base to '/' and site to the domain.
const SITE = process.env.SITE_URL || 'https://habsaec.github.io';
// `astro dev` serves from / so http://localhost:4321/ opens the site; builds use the Pages sub-path.
const BASE = process.env.SITE_BASE ?? (process.argv.includes('dev') ? '/' : '/inpx-library-server');

// English is the default (root) locale, Russian lives under /ru/.
// English pages used to live under /en/ — keep those links working.
const DOC_PAGES = ['install', 'getting-started', 'calibre', 'android', 'opds', 'configuration', 'troubleshooting', 'developers'];
const withBase = (path) => `${BASE.replace(/\/+$/, '')}${path}`;
const legacyEnRedirects = Object.fromEntries([
  ['/en', withBase('/')],
  ...DOC_PAGES.map((page) => [`/en/${page}`, withBase(`/${page}/`)]),
]);

// The index and the sidebar share the same localized Starlight entries.
const group = (label, ru, slugs) => ({
  label, translations: { ru }, items: slugs.map(slug => ({ slug })),
});

export default defineConfig({
  site: SITE,
  base: BASE,
  build: {
    inlineStylesheets: 'always',
  },
  redirects: legacyEnRedirects,
  integrations: [
    starlight({
      title: { en: 'INPX Library Server', ru: 'INPX Library Server' },
      description: 'Self-hosted library for INPX collections, Calibre and book folders — catalog, reader, OPDS, Android app.',
      logo: { src: './src/assets/logo.webp', alt: 'INPX Library Server' },
      favicon: '/favicon.png',
      defaultLocale: 'root',
      locales: {
        root: { label: 'English', lang: 'en' },
        ru: { label: 'Русский', lang: 'ru' },
      },
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/Habsaec/inpx-library-server' },
        { icon: 'heart', label: 'Support on Boosty / Поддержать проект на Boosty', href: 'https://boosty.to/habsaec/donate' },
      ],
      editLink: { baseUrl: 'https://github.com/Habsaec/inpx-library-server/edit/master/site/' },
      customCss: ['./src/styles/theme.css'],
      // Header with theme / language / links visible on phones too.
      components: { Header: './src/components/Header.astro', Sidebar: './src/components/Sidebar.astro' },
      // Our own src/content/docs/404.md is rendered by the docs route as /404 → 404.html.
      disable404Route: true,
      sidebar: [
        { slug: 'admin-guide' },
        group('Getting started', 'Начало работы', ['install', 'getting-started']),
        group('Books and catalog', 'Книги и каталог', [
          'admin-guide/sources', 'calibre', 'admin-guide/content', 'admin-guide/duplicates',
        ]),
        group('Reading and delivery', 'Чтение и доставка', [
          'reading', 'android', 'opds', 'admin-guide/conversion', 'admin-guide/smtp', 'admin-guide/telegram',
        ]),
        group('Library settings', 'Настройки библиотеки', [
          'admin-guide/users', 'admin-guide/appearance', 'admin-guide/theme-editor',
        ]),
        group('Server maintenance', 'Обслуживание сервера', [
          'admin-guide/dashboard', 'configuration', 'admin-guide/update',
        ]),
        group('Diagnostics', 'Диагностика', [
          'troubleshooting', 'admin-guide/events', 'admin-guide/live-logs',
        ]),
        { slug: 'developers' },
      ],
    }),
  ],
});
