#!/usr/bin/env node
/**
 * Generate anonymized real-UI WebP screenshots for `/admin/help`.
 *
 * Boots an isolated Express instance over a throwaway temp SQLite database seeded
 * exclusively with public-domain demo books and fictional accounts, then captures
 * 114 WebP screenshots (28 themed views × 2 locales × 2 themes + 1 dark-only view
 * × 2 locales) at 1200×720 via local Edge/Chrome CDP without extra npm dependencies.
 *
 * Usage:
 *   node scripts/capture-help-screenshots.mjs
 *
 * Optional env:
 *   UI_BROWSER   explicit Edge/Chrome executable path
 *   HELP_OUT     output directory (default: ./public/help)
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.resolve(process.env.HELP_OUT || path.join(ROOT_DIR, 'public', 'help'));
const WIDTH = 1200;
const HEIGHT = 720;
const WEBP_QUALITY = 82;

const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-help-shots-'));
const BROWSER_PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-help-cdp-'));

/* Force isolated environment BEFORE importing any server module so `data/library.db` is never touched. */
process.env.DATA_DIR = TMP_DATA_DIR;
process.env.LIBRARY_ROOT = path.join(TMP_DATA_DIR, 'library');
process.env.INPX_BOOTSTRAP_ADMIN_PASSWORD = 'DemoAdminPassword1!';
process.env.SESSION_SECRET = 'help-screenshot-demo-secret-not-for-production';
process.env.SKIP_DB_QUICK_CHECK = '1';
process.env.EVENTS_LOG_STDOUT = '0';
process.env.INPX_TEST_RUN = '1';
process.env.NODE_ENV = 'development';
delete process.env.FB2CNG_PATH;
delete process.env.FB2CNG_CONFIG_PATH;
fs.mkdirSync(process.env.LIBRARY_ROOT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function findBrowser() {
  if (process.env.UI_BROWSER) return process.env.UI_BROWSER;
  const candidates = process.platform === 'win32'
    ? [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    ]
    : [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || '';
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch { /* browser still starting */ }
    await sleep(150);
  }
  throw new Error(`DevTools endpoint did not start at ${url}`);
}

function launchBrowser(executable, port, profileDir) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    'about:blank',
  ];
  return spawn(executable, args, { stdio: 'ignore', windowsHide: true });
}

function stopBrowser(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.ready = new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('DevTools WebSocket failed')), { once: true });
    });
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails || {};
        this.consoleErrors.push(details.exception?.description || details.text || 'exception');
      }
    });
  }

  static async open(port) {
    const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' });
    if (!response.ok) throw new Error(`Cannot open DevTools target (${response.status})`);
    const target = await response.json();
    const client = new CDP(new WebSocket(target.webSocketDebuggerUrl));
    await client.ready;
    return client;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`DevTools timeout: ${method}`));
      }, 20000).unref?.();
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return result;
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed';
    throw new Error(detail);
  }
  return result.result?.value;
}

const SECTIONS = [
  { id: 'overview', route: '/admin', scrollY: 0 },
  { id: 'dashboard', route: '/admin', scrollToSelector: '.admin-layout-2col', scrollOffset: -72 },
  { id: 'sources', route: '/admin/sources#sources', scrollY: 0 },
  { id: 'sources-automation', route: '/admin/sources#automation', scrollY: 0 },
  { id: 'sources-tools', route: '/admin/sources#tools', scrollY: 0 },
  { id: 'duplicates', route: '/admin/duplicates#duplicates', waitForSelector: '#dup-results details', scrollToSelector: '.admin-dup-auto-clean', scrollOffset: -72 },
  { id: 'duplicates-suppressed', route: '/admin/duplicates#suppressed', waitForSelector: '#supp-wrap details', scrollY: 0 },
  { id: 'content', route: '/admin/content#catalog', scrollY: 0 },
  { id: 'content-collections', route: '/admin/content#collections', scrollY: 0 },
  { id: 'conversion', route: '/admin/conversion#delivery', scrollY: 0 },
  { id: 'conversion-converter', route: '/admin/conversion#converter', scrollY: 0 },
  { id: 'users', route: '/admin/users?selected=anna#users', scrollY: 0 },
  { id: 'users-activity', route: '/admin/users?selected=anna&section=activity#users', scrollY: 0 },
  { id: 'users-books', route: '/admin/users?selected=anna&section=books#users', scrollY: 0 },
  { id: 'users-access', route: '/admin/users#access', scrollY: 0 },
  { id: 'users-sso', route: '/admin/users#sso', scrollY: 0 },
  { id: 'smtp', route: '/admin/smtp', scrollY: 0 },
  { id: 'telegram', route: '/admin/telegram#connection', scrollY: 0 },
  { id: 'telegram-templates', route: '/admin/telegram#templates', scrollY: 0 },
  { id: 'appearance', route: '/admin/appearance#themes', scrollY: 0 },
  { id: 'appearance-site', route: '/admin/appearance#site', scrollY: 0 },
  { id: 'appearance-theme-style', route: '/admin/appearance/theme?theme=a1b2c3d4#theme', scrollY: 0 },
  { id: 'appearance-theme-background', route: '/admin/appearance/theme?theme=a1b2c3d4#background', scrollToSelector: '[data-admin-tabs="appearance"]', scrollOffset: -72 },
  { id: 'appearance-theme-brand', route: '/admin/appearance/theme?theme=a1b2c3d4#brand', scrollToSelector: '[data-admin-tabs="appearance"]', scrollOffset: -72 },
  { id: 'appearance-theme-effects', route: '/admin/appearance/theme?theme=a1b2c3d4#effects', scrollToSelector: '[data-admin-tabs="appearance"]', scrollOffset: -72 },
  { id: 'events', route: '/admin/events', scrollY: 0 },
  { id: 'update', route: '/admin/update#backup', scrollY: 0 },
  { id: 'update-updates', route: '/admin/update#updates', scrollY: 0 },
  { id: 'live-logs', route: '/admin/live-logs', themes: ['dark'], waitForSelector: '#logs .line', scrollY: 0 },
];

const SYNTHETIC_COVER_TOOLS_STATUS = {
  pdf: { available: true, tool: 'pdftoppm' },
  djvu: { available: false, tool: null },
  allAvailable: false,
  canInstall: false,
  installing: false,
  installHint: 'apt-get install -y poppler-utils djvulibre-bin',
};

const SYNTHETIC_RUNTIME_LOGS = [
  {
    createdAt: '07:55:00',
    createdAtIso: '2026-04-10T07:55:00.120Z',
    level: 'info',
    source: 'server',
    pid: 1024,
    hostname: 'library-server',
    uptimeSec: 1,
    message: 'INPX Library Server listening on port 3000',
    meta: { category: 'server', port: 3000 },
  },
  {
    createdAt: '08:00:12',
    createdAtIso: '2026-04-10T08:00:12.405Z',
    level: 'info',
    source: 'indexer',
    pid: 1024,
    hostname: 'library-server',
    uptimeSec: 312,
    message: 'Source scan completed: Home Library',
    meta: { category: 'indexer', sourceId: 1, added: 7, unchanged: 0, elapsedMs: 142 },
  },
  {
    createdAt: '08:15:30',
    createdAtIso: '2026-04-10T08:15:30.088Z',
    level: 'debug',
    source: 'http',
    pid: 1024,
    hostname: 'library-server',
    uptimeSec: 1230,
    message: 'GET /api/catalog?page=1 -> 200 (4 ms)',
    meta: { category: 'http', status: 200, durationMs: 4, cache: 'hit' },
  },
  {
    createdAt: '08:42:05',
    createdAtIso: '2026-04-10T08:42:05.614Z',
    level: 'info',
    source: 'auth',
    pid: 1024,
    hostname: 'library-server',
    uptimeSec: 2825,
    message: 'User signed in via web session',
    meta: { category: 'auth', username: 'anna', method: 'web' },
  },
  {
    createdAt: '08:50:19',
    createdAtIso: '2026-04-10T08:50:19.290Z',
    level: 'warn',
    source: 'covers',
    pid: 1024,
    hostname: 'library-server',
    uptimeSec: 3319,
    message: 'Optional DJVU cover renderer (ddjvu) is not installed; skipping DJVU thumbnails',
    meta: { category: 'covers', tool: 'ddjvu', action: 'skip' },
  },
  {
    createdAt: '09:00:05',
    createdAtIso: '2026-04-10T09:00:05.012Z',
    level: 'info',
    source: 'backup',
    pid: 1024,
    hostname: 'library-server',
    uptimeSec: 3905,
    message: 'Scheduled portable backup saved',
    meta: { category: 'operations', file: 'inpx-portable-2026-04-10T03-00-00Z.jsonl.gz', encrypted: false },
  },
];

const DEMO_BOOKS = [
  {
    id: 'demo-war-peace-epub',
    title: 'Война и мир',
    authors: 'Лев Толстой',
    genres: 'prose_classic',
    series: 'Русская классика',
    seriesNo: '1',
    ext: 'epub',
    lang: 'ru',
    size: 2457600,
    fileName: 'war-and-peace.epub',
    archiveName: '/books/library/tolstoy/war-and-peace.epub',
    date: '1869-01-01',
    importedAt: '2026-04-10 08:00:01',
  },
  {
    id: 'demo-war-peace-fb2',
    title: 'Война и мир',
    authors: 'Лев Толстой',
    genres: 'prose_classic',
    series: 'Русская классика',
    seriesNo: '1',
    ext: 'fb2',
    lang: 'ru',
    size: 3145728,
    fileName: 'war-and-peace.fb2',
    archiveName: '/books/library/tolstoy/war-and-peace.fb2',
    date: '1869-01-01',
    importedAt: '2026-04-10 08:00:02',
  },
  {
    id: 'demo-crime-punishment',
    title: 'Преступление и наказание',
    authors: 'Фёдор Достоевский',
    genres: 'prose_classic',
    series: 'Русская классика',
    seriesNo: '2',
    ext: 'fb2',
    lang: 'ru',
    size: 1620400,
    fileName: 'crime-and-punishment.fb2',
    archiveName: '/books/library/dostoevsky/crime-and-punishment.fb2',
    date: '1866-01-01',
    importedAt: '2026-04-10 08:00:03',
  },
  {
    id: 'demo-master-margarita',
    title: 'Мастер и Маргарита',
    authors: 'Михаил Булгаков',
    genres: 'prose_classic,sf_fantasy',
    series: '',
    seriesNo: '',
    ext: 'epub',
    lang: 'ru',
    size: 1184200,
    fileName: 'master-and-margarita.epub',
    archiveName: '/books/library/bulgakov/master-and-margarita.epub',
    date: '1967-01-01',
    importedAt: '2026-04-10 08:00:04',
  },
  {
    id: 'demo-eugene-onegin',
    title: 'Евгений Онегин',
    authors: 'Александр Пушкин',
    genres: 'poetry',
    series: '',
    seriesNo: '',
    ext: 'fb2',
    lang: 'ru',
    size: 482100,
    fileName: 'eugene-onegin.fb2',
    archiveName: '/books/library/pushkin/eugene-onegin.fb2',
    date: '1833-01-01',
    importedAt: '2026-04-10 08:00:05',
  },
  {
    id: 'demo-cherry-orchard',
    title: 'Вишнёвый сад',
    authors: 'Антон Чехов',
    genres: 'dramaturgy',
    series: '',
    seriesNo: '',
    ext: 'epub',
    lang: 'ru',
    size: 325800,
    fileName: 'cherry-orchard.epub',
    archiveName: '/books/library/chekhov/cherry-orchard.epub',
    date: '1904-01-01',
    importedAt: '2026-04-10 08:00:06',
  },
  {
    id: 'demo-pride-prejudice',
    title: 'Pride and Prejudice',
    authors: 'Jane Austen',
    genres: 'prose_classic',
    series: '',
    seriesNo: '',
    ext: 'epub',
    lang: 'en',
    size: 742400,
    fileName: 'pride-and-prejudice.epub',
    archiveName: '/books/library/austen/pride-and-prejudice.epub',
    date: '1813-01-01',
    importedAt: '2026-04-10 08:00:07',
  },
];

function buildForbiddenPatterns() {
  const patterns = [
    { label: 'windows-drive-path', regex: '\\b[A-Za-z]:\\\\' },
    { label: 'windows-users-path', regex: 'C:/Users|Users\\\\' },
    { label: 'temp-dir-name', regex: 'inpx-help-shots-|inpx-help-cdp-' },
    { label: 'loopback-ip', regex: '127\\.0\\.0\\.1|localhost:\\d+' },
  ];
  try {
    const osUser = os.userInfo().username;
    if (osUser && osUser.length >= 3 && !['root', 'user', 'admin', 'node'].includes(osUser.toLowerCase())) {
      const escaped = osUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      patterns.push({ label: 'os-username', regex: escaped });
    }
  } catch { /* ignore */ }
  try {
    const host = os.hostname();
    if (host && host.length >= 4 && !['localhost', 'server'].includes(host.toLowerCase())) {
      const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      patterns.push({ label: 'os-hostname', regex: escaped });
    }
  } catch { /* ignore */ }
  return patterns;
}

async function seedDemoDatabase({
  db, initDb, hashPassword, setSetting, setMeta,
  refreshCatalogBookCounts, writeLibraryStatsSnapshot,
  createSortKey, runDuplicateScan, syncBundledCollections, matchCollectionsNow, appVersion,
}) {
  initDb();

  /* Clean any default tables before seeding synthetic data. */
  for (const table of [
    'user_activity_log', 'reading_history', 'read_books', 'bookmarks', 'book_series',
    'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog',
    'sources', 'system_events', 'suppressed_books', 'scan_schedule_log',
  ]) {
    try { db.exec(`DELETE FROM ${table}`); } catch { /* ignore */ }
  }

  /* Demo admin & reader accounts. */
  db.prepare(`
    UPDATE users
    SET email = ?, ereader_email = '', created_at = '2026-01-15 10:00:00', last_login_at = ?
    WHERE username = 'admin'
  `).run('admin@example.com', '2026-04-10 09:15:00');

  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('anna')) {
    db.prepare(`
      INSERT INTO users (username, password_hash, role, email, ereader_email, created_at, last_login_at, telegram_bot_allowed, ereader_email_allowed)
      VALUES ('anna', ?, 'user', ?, ?, '2026-02-01 12:30:00', ?, 1, 1)
    `).run(hashPassword('DemoReaderPassword1!'), 'reader@example.com', 'anna@kindle.example.com', '2026-04-10 08:42:00');
  }

  /* Synthetic book source (clean POSIX-style display path). */
  db.prepare(`
    INSERT INTO sources (id, name, type, path, enabled, last_indexed_at, book_count)
    VALUES (1, ?, 'folder', '/books/library', 1, '2026-04-10 08:00:00', ?)
  `).run('Домашняя библиотека', DEMO_BOOKS.length);

  setMeta('source_scan_report_1', JSON.stringify({
    scannedAt: '2026-04-10T08:00:00Z',
    lastSuccessAt: '2026-04-10T08:00:00Z',
    imported: DEMO_BOOKS.length,
    unchanged: 0,
    added: DEMO_BOOKS.length,
  }));
  setMeta('indexed_at', '2026-04-10T08:00:00Z');

  /* Insert classic public-domain books and catalog relations. */
  const insertBook = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no,
      title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords,
      imported_at, created_at, source_id
    ) VALUES (
      @id, @title, @authors, @genres, @series, @seriesNo,
      @titleSort, @authorSort, @seriesSort, @seriesIndex,
      @titleSearch, @authorsSearch, @seriesSearch, @genresSearch, '',
      @fileName, @archiveName, @size, @libId, 0, @ext, @date, @lang, '',
      @importedAt, @importedAt, 1
    )
  `);

  const upsertAuthor = db.prepare(`
    INSERT OR IGNORE INTO authors (name, display_name, sort_name, search_name)
    VALUES (?, ?, ?, ?)
  `);
  const getAuthorId = db.prepare('SELECT id FROM authors WHERE name = ?');
  const linkAuthor = db.prepare('INSERT OR IGNORE INTO book_authors (book_id, author_id) VALUES (?, ?)');

  const upsertSeries = db.prepare(`
    INSERT OR IGNORE INTO series_catalog (name, display_name, sort_name, search_name)
    VALUES (?, ?, ?, ?)
  `);
  const getSeriesId = db.prepare('SELECT id FROM series_catalog WHERE name = ?');
  const linkSeries = db.prepare('INSERT OR IGNORE INTO book_series (book_id, series_id) VALUES (?, ?)');

  const upsertGenre = db.prepare(`
    INSERT OR IGNORE INTO genres_catalog (name, display_name, sort_name, search_name)
    VALUES (?, ?, ?, ?)
  `);
  const getGenreId = db.prepare('SELECT id FROM genres_catalog WHERE name = ?');
  const linkGenre = db.prepare('INSERT OR IGNORE INTO book_genres (book_id, genre_id) VALUES (?, ?)');

  db.transaction(() => {
    DEMO_BOOKS.forEach((b, idx) => {
      const titleKey = createSortKey(b.title);
      const authorKey = createSortKey(b.authors);
      const seriesKey = b.series ? createSortKey(b.series) : '';
      const genreKeys = b.genres.split(',').map((g) => g.trim()).filter(Boolean);

      insertBook.run({
        id: b.id,
        title: b.title,
        authors: b.authors,
        genres: b.genres,
        series: b.series,
        seriesNo: b.seriesNo,
        titleSort: titleKey,
        authorSort: authorKey,
        seriesSort: seriesKey,
        seriesIndex: Number(b.seriesNo) || 0,
        titleSearch: titleKey,
        authorsSearch: authorKey,
        seriesSearch: seriesKey,
        genresSearch: genreKeys.join(' '),
        fileName: b.fileName,
        archiveName: b.archiveName,
        size: b.size,
        libId: String(10001 + idx),
        ext: b.ext,
        date: b.date,
        lang: b.lang,
        importedAt: b.importedAt,
      });

      upsertAuthor.run(b.authors, b.authors, authorKey, authorKey);
      const authorRow = getAuthorId.get(b.authors);
      if (authorRow) linkAuthor.run(b.id, authorRow.id);

      if (b.series) {
        upsertSeries.run(b.series, b.series, seriesKey, seriesKey);
        const seriesRow = getSeriesId.get(b.series);
        if (seriesRow) linkSeries.run(b.id, seriesRow.id);
      }

      for (const genre of genreKeys) {
        const gKey = createSortKey(genre);
        upsertGenre.run(genre, genre, gKey, gKey);
        const genreRow = getGenreId.get(genre);
        if (genreRow) linkGenre.run(b.id, genreRow.id);
      }
    });
  })();

  /* Demo reading activity for `anna` so `/admin/users` inspector has realistic metrics. */
  db.prepare(`
    INSERT OR IGNORE INTO reading_history (username, book_id, last_opened_at, open_count)
    VALUES ('anna', 'demo-master-margarita', '2026-04-10 08:30:00', 4)
  `).run();
  db.prepare(`
    INSERT OR IGNORE INTO read_books (username, book_id, created_at)
    VALUES ('anna', 'demo-eugene-onegin', '2026-04-08 21:15:00')
  `).run();
  const insertActivity = db.prepare(`
    INSERT INTO user_activity_log (username, action, book_id, book_title, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insertActivity.run('anna', 'open_book', 'demo-master-margarita', 'Мастер и Маргарита', JSON.stringify({}), '2026-04-10 08:30:00');
  insertActivity.run('anna', 'download_book', 'demo-war-peace-epub', 'Война и мир', JSON.stringify({ format: 'epub' }), '2026-04-09 19:20:00');
  insertActivity.run('anna', 'read_book', 'demo-eugene-onegin', 'Евгений Онегин', JSON.stringify({}), '2026-04-08 21:15:00');
  insertActivity.run('anna', 'login', null, '', JSON.stringify({ method: 'web' }), '2026-04-10 08:42:00');

  /* Clean synthetic system events (zero real IPs, zero real paths). */
  const insertEvent = db.prepare(`
    INSERT INTO system_events (level, category, message, details, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  insertEvent.run('info', 'server', 'server started', JSON.stringify({ version: appVersion }), '2026-04-10 07:55:00');
  insertEvent.run('info', 'indexer', 'source scan completed', JSON.stringify({ source: 'Home Library', books: DEMO_BOOKS.length, added: DEMO_BOOKS.length }), '2026-04-10 08:00:12');
  insertEvent.run('info', 'operations', 'portable backup created', JSON.stringify({ file: 'inpx-portable-2026-04-10T03-00-00Z.jsonl.gz', encrypted: false }), '2026-04-10 03:00:05');
  insertEvent.run('info', 'auth', 'user signed in', JSON.stringify({ username: 'admin', method: 'web' }), '2026-04-10 09:15:00');

  /* Demo suppressed classic book so `/admin/duplicates#suppressed` shows populated hidden list + Restore actions. */
  db.prepare(`
    INSERT INTO suppressed_books (book_id, title, authors, reason, suppressed_at)
    VALUES ('demo-anna-karenina-rtf', 'Анна Каренина', 'Лев Толстой', 'auto_clean', '2026-04-10 08:10:00')
  `).run();

  /* Demo scan schedule run history so `/admin/sources#automation` shows populated run log. */
  const insertSchedLog = db.prepare(`
    INSERT INTO scan_schedule_log (ran_at, mode, full, status, message)
    VALUES (?, ?, ?, ?, ?)
  `);
  insertSchedLog.run('2026-04-09 03:00:01', 'daily', 0, 'ok', '');
  insertSchedLog.run('2026-04-10 03:00:02', 'daily', 0, 'ok', '');

  /* Clean demo settings (no secrets, no real hosts). */
  setSetting('site_name', 'Домашняя библиотека');
  setSetting('default_locale', 'auto');
  setSetting('allow_registration', '0');
  setSetting('registration_invite_token', 'demo-family-invite');
  setSetting('allow_anonymous_browse', '0');
  setSetting('allow_anonymous_download', '0');
  setSetting('allow_anonymous_opds', '0');
  setSetting('password_reset_enabled', '0');
  setSetting('public_base_url', '');
  setSetting('scan_schedule_mode', 'daily');
  setSetting('scan_schedule_time', '03:00');
  setSetting('scan_schedule_full', '0');
  setSetting('folder_watch_enabled', '1');
  setSetting('folder_watch_quiet_sec', '60');
  setSetting('download_filename_style', 'translit');
  setSetting('fb2_webp_images', 'convert');
  setSetting('overwrite_fb2_info', '0');
  setSetting('ui_theme_sets_schema', '2');
  setSetting('ui_theme_schedule', JSON.stringify({ mode: 'calendar' }));
  setSetting('ui_theme_sets', JSON.stringify([
    {
      id: 'a1b2c3d4',
      name: 'Зимняя',
      from: '01-01',
      to: '01-15',
      settings: {
        ui_accent_dark: '#6aa6e8',
        ui_accent_light: '#2d68a8',
        ui_glass_color_dark: '#141a26',
        ui_glass_color_light: '#f3f7fc',
      },
    },
  ]));

  /* Rebuild FTS, catalog counts, stats snapshot, duplicate scan snapshot, and curated collections. */
  try {
    db.exec(`INSERT INTO books_fts(books_fts) VALUES('rebuild')`);
    setMeta('books_fts_dirty', '0');
  } catch { /* ignore */ }
  try { refreshCatalogBookCounts(); } catch { /* ignore */ }
  try { writeLibraryStatsSnapshot(); } catch { /* ignore */ }
  try {
    syncBundledCollections();
    await matchCollectionsNow();
  } catch (err) {
    console.warn('[help-shots] collections seed warning:', err.message);
  }
  const scanMeta = runDuplicateScan();
  setMeta('duplicates_last_scan', JSON.stringify({
    ...scanMeta,
    scannedAt: '2026-04-10T08:05:00.000Z',
  }));

  /* Create 1 small synthetic stored portable backup file so `/admin/update` shows a populated table. */
  const backupsDir = path.join(TMP_DATA_DIR, 'backups', 'portable');
  fs.mkdirSync(backupsDir, { recursive: true });
  const dummyBackup = gzipSync(
    JSON.stringify({ format: 'inpx-portable-backup', version: 1, appVersion }) + '\n'
    + JSON.stringify({ t: 'setting', r: { key: 'site_name', value: 'Home Library' } }) + '\n',
  );
  fs.writeFileSync(path.join(backupsDir, 'inpx-portable-2026-04-10T03-00-00Z.jsonl.gz'), dummyBackup);
}

function switchLocaleDemoLabels({ db, setSetting, setSiteName, invalidateUiCustomizationCache, clearPageDataCache }, locale) {
  const isEn = locale === 'en';
  const siteName = isEn ? 'Home Library' : 'Домашняя библиотека';
  const themeName = isEn ? 'Winter' : 'Зимняя';
  setSetting('site_name', siteName);
  setSiteName(siteName);
  db.prepare('UPDATE sources SET name = ? WHERE id = 1').run(siteName);
  setSetting('ui_theme_sets', JSON.stringify([
    {
      id: 'a1b2c3d4',
      name: themeName,
      from: '01-01',
      to: '01-15',
      settings: {
        ui_accent_dark: '#6aa6e8',
        ui_accent_light: '#2d68a8',
        ui_glass_color_dark: '#141a26',
        ui_glass_color_light: '#f3f7fc',
      },
    },
  ]));
  invalidateUiCustomizationCache();
  clearPageDataCache();
}

async function startIsolatedServer() {
  const [
    { default: express },
    { default: cookieParser },
    { config },
    { hashPassword },
    dbMod,
    inpxMod,
    i18nMod,
    { createSortKey },
    { registerAdminRoutes },
    { registerBrowseApiRoutes },
    { registerHealthRoutes },
    { registerLiveLogsRoutes },
    { syncBundledCollections, matchCollectionsNow },
    templates,
    { getPublicUiSettingsJson, invalidateUiCustomizationCache, serveUiAsset },
    { clearPageDataCache },
    { stopQueryWorker },
  ] = await Promise.all([
    import('express'),
    import('cookie-parser'),
    import('../src/config.js'),
    import('../src/auth.js'),
    import('../src/db.js'),
    import('../src/inpx.js'),
    import('../src/i18n.js'),
    import('../src/text-normalize.js'),
    import('../src/routes/admin.js'),
    import('../src/routes/browse-api.js'),
    import('../src/routes/health.js'),
    import('../src/routes/live-logs.js'),
    import('../src/collections.js'),
    import('../src/templates.js'),
    import('../src/services/ui-customization.js'),
    import('../src/services/cache.js'),
    import('../src/services/query-pool.js'),
  ]);

  const appVersion = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '1.0.0';

  await seedDemoDatabase({
    ...dbMod,
    hashPassword,
    createSortKey,
    runDuplicateScan: inpxMod.runDuplicateScan,
    syncBundledCollections,
    matchCollectionsNow,
    appVersion,
  });

  const operationsState = {
    reindexRunning: false,
    repairRunning: false,
    ftsRebuildRunning: false,
    sidecarRunning: false,
    sourceDeleteRunning: false,
    dupCleanRunning: false,
    dupCleanProgress: null,
    lastReindexRequestedAt: null,
    lastFtsRebuildRequestedAt: null,
    lastSidecarRequestedAt: null,
    lastSourceDeleteRequestedAt: null,
    lastRestartRequestedAt: null,
    lastStopRequestedAt: null,
  };

  const getCachedStats = () => inpxMod.getStats();

  /* Clean synthetic telemetry so screenshots never reveal host hardware specs or local file paths. */
  const getOperationsSnapshot = () => {
    const stats = getCachedStats();
    return {
      ...operationsState,
      pid: 1024,
      nodeVersion: process.version,
      platform: 'linux',
      uptimeSeconds: 4 * 86400 + 12 * 3600 + 18 * 60,
      serviceValidation: {
        ok: true,
        checks: {
          libraryRootExists: true,
          inpxFileExists: true,
          dbExists: true,
          adminUserExists: true,
          sessionSecretConfigured: true,
          sessionMaxAgeValid: true,
          loginRateLimitValid: true,
        },
      },
      dbPath: '/data/library.db',
      inpxFile: '',
      dbSizeBytes: 50_541_363,
      dbUpdatedAt: '2026-04-10T08:00:12.000Z',
      cacheCount: DEMO_BOOKS.length,
      cacheApproxBytes: 12_900_000,
      bookmarkCount: 4,
      historyCount: 3,
      totalUsers: 2,
      onlineUsers: 1,
      memoryMB: 184,
      systemMemoryMB: 4096,
      heapUsedMB: 62,
      heapTotalMB: 96,
      diskTotalMB: 512_000,
      diskFreeMB: 389_120,
      cpuPercent: 2.4,
      cpuAll: 2.4,
      cpuSingle: 9.6,
      loopLagP50Ms: 1.2,
      loopLagP99Ms: 4.8,
      loopLagMaxMs: 8.1,
      appVersion,
      sources: dbMod.getSources(),
      totalBooks: Number(stats.totalBooks) || DEMO_BOOKS.length,
      totalAuthors: Number(stats.totalAuthors) || 6,
      totalSeries: Number(stats.totalSeries) || 1,
      suppressedCount: 1,
      deletedCount: 0,
      showDeletedBooks: false,
      dbBreakdown: {
        supported: true,
        total: 50_541_363,
        segments: [
          { key: 'books', bytes: 24_200_000, pct: 47.9 },
          { key: 'catalogs', bytes: 9_800_000, pct: 19.4 },
          { key: 'covers', bytes: 12_900_000, pct: 25.5 },
          { key: 'activity', bytes: 1_900_000, pct: 3.8 },
          { key: 'other', bytes: 1_741_363, pct: 3.4 },
        ],
      },
      lastIndexImported: DEMO_BOOKS.length,
      lastIndexUnique: DEMO_BOOKS.length - 1,
      lastIndexArchives: 0,
      lastIndexedAt: '2026-04-10T08:00:12.000Z',
      ftsStatus: { status: 'ok', booksCount: DEMO_BOOKS.length, ftsDocCount: DEMO_BOOKS.length },
    };
  };

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(cookieParser());
  app.use((req, res, next) => i18nMod.runWithLocale(req, () => next()));
  app.get('/set-lang', (req, res) => {
    const lang = req.query.lang === 'en' ? 'en' : 'ru';
    res.cookie('lang', lang, { path: '/', sameSite: 'lax', httpOnly: false });
    res.redirect('/admin');
  });
  app.use((req, res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    req.csrfToken = 'demo-csrf-token';
    next();
  });

  app.get('/i18n/:locale.js', (req, res) => {
    const asset = i18nMod.getClientI18nScript(String(req.params.locale || ''));
    if (!asset) return res.status(404).end();
    res.type('application/javascript');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(asset.script);
  });
  app.get('/api/settings/ui', (req, res) => res.json(getPublicUiSettingsJson()));
  app.get('/custom/ui/:asset', (req, res) => {
    if (!serveUiAsset(String(req.params.asset || ''), res, String(req.query.s || ''))) {
      res.status(404).end();
    }
  });
  app.use(express.static(config.publicDir, { etag: false, lastModified: false }));

  /* Treat synthetic `/books/library` path as healthy so `/admin/sources` does not flag it red. */
  app.get('/api/admin/sources/:id/check-path', (req, res) => {
    res.json({ ok: true, exists: true, type: 'folder', path: '/books/library' });
  });

  /* Normalized cover tools JSON so host OS / binary paths never leak into `/admin/sources#tools`. */
  app.get('/admin/sources/cover-tools-status', (req, res) => {
    res.json({ ...SYNTHETIC_COVER_TOOLS_STATUS, progress: { running: false, phase: 'idle' } });
  });

  /* Anonymized runtime logs API + SSE stream for `/admin/live-logs`. */
  const sseClients = new Set();
  app.get('/api/admin/runtime-logs', (req, res) => {
    res.json({ ok: true, logs: SYNTHETIC_RUNTIME_LOGS });
  });
  app.get('/api/admin/runtime-logs/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: 'snapshot', logs: SYNTHETIC_RUNTIME_LOGS })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  const noop = () => {};
  registerHealthRoutes(app, { getCachedStats, getServiceValidation: () => getOperationsSnapshot().serviceValidation });
  registerBrowseApiRoutes(app);
  registerLiveLogsRoutes(app, { requireAdminWeb: (_req, _res, next) => next() });
  const wrappedTemplates = Object.fromEntries([
    'renderOperations', 'renderAdminUsers', 'renderAdminUpdate', 'renderAdminSmtp', 'renderAdminTelegram',
    'renderAdminEvents', 'renderAdminSources', 'renderAdminDuplicates', 'renderAdminContent',
    'renderAdminAppearance', 'renderAdminAppearanceTheme', 'renderAdminHelp',
  ].map((name) => [name, templates[name]]));
  wrappedTemplates.renderAdminSources = (opts) => templates.renderAdminSources({
    ...opts,
    coverToolsStatus: SYNTHETIC_COVER_TOOLS_STATUS,
    scanScheduleNextRunAt: '2026-04-11T03:00:00.000Z',
    folderWatch: {
      config: { enabled: true, quietSec: 60 },
      status: { enabled: true, sources: { 1: { status: 'watching' } } },
    },
  });
  registerAdminRoutes(app, {
    operationsState,
    getOperationsSnapshot,
    getServiceValidation: () => getOperationsSnapshot().serviceValidation,
    getCachedStats,
    clearBookDetailsCache: () => 0,
    getDetailsFull: async () => null,
    buildPublicSettingsExport: () => ({}),
    runRepairMetadata: () => false,
    bookFlibustaSidecarEffective: () => false,
    gracefulExit: noop,
    setAllowAnonymousDownload: noop,
    setSiteName: templates.setSiteName,
    restartTelegramBot: noop,
    isTelegramBotRunning: () => false,
    testAnnounceNewBooksInTelegram: async () => ({}),
    syncTelegramBotProfilePhoto: async () => ({}),
    templates: wrappedTemplates,
  });

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    baseUrl,
    setLocaleLabels: (locale) => switchLocaleDemoLabels({
      db: dbMod.db,
      setSetting: dbMod.setSetting,
      setSiteName: templates.setSiteName,
      invalidateUiCustomizationCache,
      clearPageDataCache,
    }, locale),
    close: async () => {
      for (const client of sseClients) {
        try { client.end(); } catch { /* ignore */ }
      }
      sseClients.clear();
      await new Promise((resolve) => server.close(resolve));
      try { stopQueryWorker(); } catch { /* ignore */ }
      try { dbMod.db.close(); } catch { /* ignore */ }
    },
  };
}

async function waitForPageReady(cdp, expectedRoute, waitForSelector) {
  const expectedPath = expectedRoute.split('#')[0].split('?')[0];
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(cdp, `(() => {
        if (document.readyState !== 'complete') return 'loading';
        if (location.pathname !== ${JSON.stringify(expectedPath)}) return 'wrong-path:' + location.pathname;
        const sel = ${JSON.stringify(waitForSelector || '')};
        if (sel && !document.querySelector(sel)) return 'waiting-selector';
        return 'ready';
      })()`);
      if (state === 'ready') break;
    } catch { /* navigation still in progress */ }
    await sleep(100);
  }
  await evaluate(cdp, 'document.fonts ? document.fonts.ready.then(() => true) : true').catch(() => {});
  await evaluate(cdp, `Promise.all([...document.images].map((img) => img.complete ? true : new Promise((r) => { img.onload = img.onerror = () => r(true); setTimeout(() => r(true), 1500); })))`).catch(() => {});
  await sleep(250);
}

async function sanitizeAndAuditDom(cdp, { section, locale, theme, forbiddenPatterns }) {
  const hashTab = section.route.includes('#') ? section.route.split('#')[1] : '';
  const result = await evaluate(cdp, `(() => {
    const locale = ${JSON.stringify(locale)};
    const sectionId = ${JSON.stringify(section.id)};
    const theme = ${JSON.stringify(theme)};
    const expectedTab = ${JSON.stringify(hashTab)};

    /* Enforce requested theme cleanly. */
    try { localStorage.setItem('theme-preference', theme); } catch {}
    document.documentElement.dataset.theme = theme;
    document.documentElement.removeAttribute('data-eink');

    /* Ensure the requested hash tab is active (never stale). */
    let tabError = '';
    if (expectedTab) {
      const tabBtn = document.querySelector('[data-admin-tab="' + expectedTab + '"]');
      if (tabBtn) {
        if (tabBtn.getAttribute('aria-selected') !== 'true') {
          tabBtn.click();
        }
        const panel = document.querySelector('[data-admin-tab-panel="' + expectedTab + '"]');
        if (!panel || panel.hidden) {
          tabError = 'Tab panel "' + expectedTab + '" remained hidden';
        }
      }
    }

    /* Disable CSS transitions/animations so captures are crisp and deterministic. */
    if (!document.getElementById('help-shot-freeze-style')) {
      const st = document.createElement('style');
      st.id = 'help-shot-freeze-style';
      st.textContent = '*, *::before, *::after { transition: none !important; animation: none !important; }';
      document.head.appendChild(st);
    }

    /* Replace any local loopback URLs if rendered in inputs, placeholders, hints, copy attributes, or text nodes. */
    const replaceLoopback = (str) => String(str || '')
      .replace(/https?:\\/\\/127\\.0\\.0\\.1:\\d+/g, 'https://books.example.com')
      .replace(/127\\.0\\.0\\.1:\\d+/g, 'books.example.com')
      .replace(/https?:\\/\\/localhost:\\d+/g, 'https://books.example.com')
      .replace(/localhost:\\d+/g, 'books.example.com');

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeValue && /(127\\.0\\.0\\.1|localhost:\\d+)/.test(node.nodeValue)) {
        node.nodeValue = replaceLoopback(node.nodeValue);
      }
    }
    for (const el of document.querySelectorAll('input, textarea')) {
      if (el.value) el.value = replaceLoopback(el.value);
      if (el.placeholder) el.placeholder = replaceLoopback(el.placeholder);
    }
    for (const el of document.querySelectorAll('[data-copy-text]')) {
      const cur = el.getAttribute('data-copy-text');
      if (cur) el.setAttribute('data-copy-text', replaceLoopback(cur));
    }

    /* Normalize real host RAM / DB size context inside DB Memory card on /admin so host specs never leak. */
    if (sectionId === 'overview' || sectionId === 'dashboard') {
      const dbCard = document.querySelector('form[action="/admin/settings/db-memory"]')?.closest('.admin-card');
      if (dbCard) {
        const sub = dbCard.querySelector('.admin-card-subtitle');
        if (sub) {
          sub.textContent = locale === 'en'
            ? 'Page cache and memory-mapped I/O · 4.0 GB RAM, 48 MB DB'
            : 'Кэш страниц и отображение в память · 4,0 ГБ ОЗУ, БД 48 МБ';
        }
        const rows = dbCard.querySelectorAll('tbody tr');
        const synthVals = locale === 'en'
          ? [['64 MB', '64 MB', '64'], ['128 MB', '128 MB', '128']]
          : [['64 МБ', '64 МБ', '64'], ['128 МБ', '128 МБ', '128']];
        rows.forEach((tr, idx) => {
          const vals = synthVals[idx];
          if (!vals) return;
          const nowCell = tr.querySelector('.db-memory-now');
          const recCell = tr.querySelector('.db-memory-rec');
          const inp = tr.querySelector('input[type="number"]');
          if (nowCell) nowCell.textContent = vals[0];
          if (recCell) {
            recCell.textContent = vals[1];
            recCell.classList.add('is-match');
          }
          if (inp) inp.value = vals[2];
        });
      }

      /* Draw subtle steady sparkline paths in CPU / RAM monitor tiles so graphs look populated. */
      const drawSpark = (sel, points, stroke) => {
        const svg = document.querySelector(sel);
        if (!svg) return;
        svg.setAttribute('viewBox', '0 0 240 44');
        const pathD = points.map((y, i) => (i === 0 ? 'M' : 'L') + (i * 20) + ',' + y).join(' ');
        const areaD = pathD + ' L240,44 L0,44 Z';
        svg.innerHTML =
          '<path d="' + areaD + '" fill="' + stroke + '" fill-opacity="0.14"></path>' +
          '<path d="' + pathD + '" fill="none" stroke="' + stroke + '" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"></path>';
      };
      drawSpark('[data-operations-field="monitorCpuSpark"]', [34, 32, 35, 30, 29, 31, 33, 28, 30, 32, 31, 30, 32], '#3fb95e');
      drawSpark('[data-operations-field="monitorMemSpark"]', [26, 26, 25, 25, 25, 24, 25, 25, 24, 24, 25, 24, 24], '#58a6ff');
    }

    /* Section-specific deterministic disclosure states so screenshots show populated UI. */
    if (sectionId === 'sources-automation') {
      document.querySelectorAll('.scan-schedule-log-wrap').forEach((d) => { d.open = true; });
    }
    if (sectionId === 'duplicates') {
      document.querySelectorAll('#dup-results details').forEach((d) => { d.open = true; });
    }
    if (sectionId === 'duplicates-suppressed') {
      document.querySelectorAll('#supp-wrap details').forEach((d) => { d.open = true; });
    }
    if (sectionId === 'content') {
      const langCollapse = document.querySelector('[data-admin-collapse="content-languages"]');
      if (langCollapse) langCollapse.open = true;
    }
    if (sectionId === 'appearance') {
      const schedCollapse = document.querySelector('[data-admin-collapse="appearance-schedule"]');
      if (schedCollapse) schedCollapse.open = true;
    }
    if (sectionId === 'live-logs') {
      const ctxList = document.querySelectorAll('#logs details.ctx');
      if (ctxList[0]) ctxList[0].open = true;
    }

    /* Ensure the active admin sidebar item (e.g. Backup & update near bottom) is visible. */
    const activeNav = document.querySelector('.sidebar .is-active, .sidebar [aria-current="page"]');
    if (activeNav && typeof activeNav.scrollIntoView === 'function') {
      activeNav.scrollIntoView({ block: 'nearest' });
    }

    /* Apply deterministic scroll framing. */
    const scrollToSelector = ${JSON.stringify(section.scrollToSelector || '')};
    const scrollOffset = ${Number(section.scrollOffset || 0)};
    if (scrollToSelector) {
      const target = document.querySelector(scrollToSelector);
      if (target) {
        const y = Math.max(0, Math.round(target.getBoundingClientRect().top + window.scrollY + scrollOffset));
        window.scrollTo(0, y);
      } else {
        window.scrollTo(0, ${Number(section.scrollY || 0)});
      }
    } else {
      window.scrollTo(0, ${Number(section.scrollY || 0)});
    }

    /* Privacy audit over visible DOM text and form inputs/placeholders. */
    const visibleText = document.body.innerText || '';
    const fieldValues = [...document.querySelectorAll('input, textarea, select')].map((el) => [
      el.value || '',
      el.placeholder || '',
    ].join(' ')).join('\\n');
    const combined = visibleText + '\\n' + fieldValues;
    const patterns = ${JSON.stringify(forbiddenPatterns)};
    const leaks = [];
    for (const p of patterns) {
      const re = new RegExp(p.regex, 'i');
      const m = re.exec(combined);
      if (m) leaks.push({ label: p.label, match: m[0] });
    }
    return {
      tabError,
      leaks,
      scrollY: Math.round(window.scrollY),
      theme: document.documentElement.dataset.theme,
      lang: document.documentElement.lang,
    };
  })()`);

  if (result.tabError) {
    throw new Error(`TAB SWITCH FAILED on ${section.id}-${locale}-${theme}: ${result.tabError}`);
  }
  if (result.leaks && result.leaks.length > 0) {
    throw new Error(
      `PRIVACY AUDIT FAILED on ${section.id}-${locale}-${theme}: `
      + result.leaks.map((l) => `${l.label} ("${l.match}")`).join(', '),
    );
  }
  await sleep(120);
  return result;
}

async function main() {
  const executable = findBrowser();
  if (!executable) {
    throw new Error('No local Edge/Chrome found. Set UI_BROWSER to the browser executable.');
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const cdpPort = await getFreePort();
  const forbiddenPatterns = buildForbiddenPatterns();
  const isolated = await startIsolatedServer();
  const browser = launchBrowser(executable, cdpPort, BROWSER_PROFILE_DIR);
  let cdp;

  try {
    await waitForHttp(`http://127.0.0.1:${cdpPort}/json/version`);
    cdp = await CDP.open(cdpPort);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: WIDTH,
      screenHeight: HEIGHT,
    });

    let count = 0;
    let totalBytes = 0;
    const expectedFiles = new Set();

    for (const locale of ['ru', 'en']) {
      isolated.setLocaleLabels(locale);
      await cdp.send('Network.setCookie', {
        name: 'lang',
        value: locale,
        url: isolated.baseUrl,
        path: '/',
      });

      for (const theme of ['dark', 'light']) {
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: theme }],
        });

        /* Set theme preference in localStorage on origin before walking routes. */
        await cdp.send('Page.navigate', { url: `${isolated.baseUrl}/admin` });
        await waitForPageReady(cdp, '/admin');
        await evaluate(cdp, `localStorage.setItem('theme-preference', ${JSON.stringify(theme)})`);

        let prevDocBase = '/admin';
        for (const section of SECTIONS) {
          const allowedThemes = section.themes || ['dark', 'light'];
          if (!allowedThemes.includes(theme)) continue;

          /* Clear sessionStorage before navigating so attachAdminTabs never restores a stale tab. */
          await evaluate(cdp, 'try { sessionStorage.clear(); } catch {}').catch(() => {});

          /* If pathname+search matches the previous shot, bounce through about:blank so hash navigation triggers a full load. */
          const nextDocBase = section.route.split('#')[0];
          if (nextDocBase === prevDocBase) {
            await cdp.send('Page.navigate', { url: 'about:blank' });
            await sleep(40);
          }
          prevDocBase = nextDocBase;

          await cdp.send('Page.navigate', { url: `${isolated.baseUrl}${section.route}` });
          await waitForPageReady(cdp, section.route, section.waitForSelector);
          await sanitizeAndAuditDom(cdp, { section, locale, theme, forbiddenPatterns });

          const { data } = await cdp.send('Page.captureScreenshot', {
            format: 'webp',
            quality: WEBP_QUALITY,
            fromSurface: true,
          });
          const buf = Buffer.from(data, 'base64');
          const filename = `${section.id}-${locale}-${theme}.webp`;
          expectedFiles.add(filename);
          fs.writeFileSync(path.join(OUT_DIR, filename), buf);
          count += 1;
          totalBytes += buf.length;
        }
      }
    }

    /* Remove any stale .webp files not in the current manifest. */
    let removed = 0;
    for (const entry of fs.readdirSync(OUT_DIR)) {
      if (entry.toLowerCase().endsWith('.webp') && !expectedFiles.has(entry)) {
        fs.unlinkSync(path.join(OUT_DIR, entry));
        removed += 1;
      }
    }

    const kb = (totalBytes / 1024).toFixed(1);
    const mb = (totalBytes / (1024 * 1024)).toFixed(2);
    console.log(`[help-shots] captured ${count} WebP screenshots (${WIDTH}x${HEIGHT}, q=${WEBP_QUALITY}) in ${OUT_DIR} (${kb} KB / ${mb} MB)${removed ? `, removed ${removed} stale` : ''}`);
    if (cdp.consoleErrors.length) {
      console.warn(`[help-shots] console errors (${cdp.consoleErrors.length}):`);
      for (const err of cdp.consoleErrors.slice(0, 10)) console.warn(`  - ${err}`);
    }
  } finally {
    if (cdp) cdp.close();
    stopBrowser(browser);
    await isolated.close().catch(() => {});
    for (const dir of [BROWSER_PROFILE_DIR, TMP_DATA_DIR]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold handle briefly */ }
    }
  }
}

main().catch((error) => {
  console.error('[help-shots] FAILED:', error.stack || error.message);
  process.exitCode = 1;
});
