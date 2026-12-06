import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { normalizeLookupEmail } from './utils/email-address.js';
import { formatGenreLabel, withGenreNameEn } from './genre-map.js';
import Database from 'better-sqlite3';
import { config, parseTelegramApiBase } from './config.js';
import { appendIndexDiaryLine } from './services/file-log.js';
import { hashPassword } from './auth.js';
import { runMigrations } from './services/migrations.js';
import { resolveIndexImportMode } from './index-import-mode.js';
import { createSortKey } from './text-normalize.js';
import { IDLE_MS, sessionStatusFromActivityAt } from '../public/position-sync.js';
import { queryAsync } from './services/query-pool.js';
import { hasActiveRequests } from './services/perf-metrics.js';

/* scrypt is deliberately slow (~25 ms); the secret is fixed per process, so derive once.
   Uncached, the Telegram token decrypt on every signed-in book page was ~40% of CPU. */
let _encKey = null;
let _encKeySecret = null;
function deriveEncKey() {
  if (!_encKey || _encKeySecret !== config.sessionSecret) {
    _encKeySecret = config.sessionSecret;
    _encKey = crypto.scryptSync(config.sessionSecret, 'smtp-enc-salt', 32);
  }
  return _encKey;
}

export function encryptValue(plaintext) {
  if (!plaintext) return '';
  const key = deriveEncKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return iv.toString('hex') + ':' + tag.toString('hex') + ':' + enc.toString('hex');
}

export function decryptValue(stored) {
  if (!stored || !stored.includes(':')) return stored;
  const parts = stored.split(':');
  if (parts.length !== 3) return stored;
  try {
    const [ivHex, tagHex, encHex] = parts;
    const key = deriveEncKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return decipher.update(Buffer.from(encHex, 'hex'), undefined, 'utf8') + decipher.final('utf8');
  } catch {
    console.warn('[WARN] Failed to decrypt a stored value — session secret may have changed. Re-enter the value in admin panel.');
    return '';
  }
}

fs.mkdirSync(config.dataDir, { recursive: true });

const productionDbPath = path.resolve(config.rootDir, 'data', 'library.db');
const resolvedDbPath = path.resolve(config.dbPath);
const isTestProcess = Boolean(process.env.NODE_TEST_CONTEXT) || process.argv.includes('--test');
if (
  process.env.ALLOW_PRODUCTION_TEST_DB !== '1'
  && resolvedDbPath === productionDbPath
  && isTestProcess
) {
  throw new Error(
    '[test] Refusing to open production data/library.db. Run "npm test" (loads test/test-env.js) or set DATA_DIR to an isolated directory.'
  );
}

export const db = new Database(config.dbPath, { timeout: 30000 });
db.function('lower_unicode', { deterministic: true }, (text) => String(text || '').toLowerCase());
db.function('archive_stem', { deterministic: true }, (name) => String(name || '')
  .replace(/\\/g, '/')
  .toLowerCase()
  .split('lib.flib/').join('')
  .split('lib.rus/').join('')
  .replace(/\.zip$/i, '')
  .replace(/\.7z$/i, ''));
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 30000');
const appliedTimeout = db.pragma('busy_timeout', { simple: true });
if (appliedTimeout !== 30000) {
  throw new Error(`[db] CRITICAL: busy_timeout could not be set (requested 30000, got ${appliedTimeout})`);
}
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
/* 0 = autocheckpoint выключен; периодический PASSIVE checkpoint в worker остаётся. */
db.pragma(`wal_autocheckpoint = ${config.sqliteWalAutocheckpoint}`);
/* Startup values from env / perf profile; Admin → Dashboard can override them at runtime
   (applyDbMemorySettings). Code that temporarily drops mmap restores _mmapSize. */
let _cacheSizeKb = config.sqliteCacheSizeMb * 1024;
let _mmapSize = config.sqliteMmapSizeMb * 1024 * 1024;
db.pragma(`cache_size = -${_cacheSizeKb}`);        // configurable page cache
db.pragma(`mmap_size = ${_mmapSize}`);              // configurable memory-mapped I/O
db.pragma('temp_store = MEMORY');       // temp tables in RAM

// Enable incremental auto-vacuum so deleted pages can be reclaimed
// without a full VACUUM (which can't truncate the file while mmap is active).
{
  const av = db.pragma('auto_vacuum', { simple: true });
  if (av === 0) {
    // Switching from NONE to INCREMENTAL requires a one-time VACUUM.
    // Temporarily release mmap so the file can be truncated.
    db.pragma('mmap_size = 0');
    db.pragma('auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
    db.pragma(`mmap_size = ${_mmapSize}`);
    console.log('[db] auto_vacuum switched to INCREMENTAL (one-time VACUUM)');
  }
}

// Force WAL checkpoint on startup to clear stale locks from crashed processes
try { db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* ignore if locked briefly */ }

const WAL_TRUNCATE_MIN_BYTES = 32 * 1024 * 1024;

function walFileSize() {
  try {
    return fs.statSync(`${config.dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

/**
 * Усечь WAL, если он разросся. busy_timeout короткий: не ждать HTTP-читателей
 * минутами (TRUNCATE/RESTART после удаления источника подвешивали все страницы).
 */
export function tryIdleWalTruncate() {
  const size = walFileSize();
  if (size < WAL_TRUNCATE_MIN_BYTES) {
    return { ok: true, skipped: true, size };
  }
  const prevBusy = db.pragma('busy_timeout', { simple: true });
  try {
    db.pragma('busy_timeout = 50');
    const result = db.pragma('wal_checkpoint(TRUNCATE)');
    const info = result[0] || {};
    const newSize = walFileSize();
    if (info.busy === 0) {
      console.log(`[db] WAL TRUNCATE ${size} → ${newSize} bytes`);
    }
    return { ok: info.busy === 0, size, newSize, info };
  } catch (err) {
    return { ok: false, size, error: err.message };
  } finally {
    db.pragma(`busy_timeout = ${Number(prevBusy) || 30000}`);
  }
}

/**
 * Полный checkpoint+TRUNCATE, пока нет HTTP-читателей (старт процесса).
 * После массового DELETE WAL может быть несколько ГБ; PASSIVE файл не ужимает.
 */
export function compactWalExclusive() {
  const size = walFileSize();
  if (size < WAL_TRUNCATE_MIN_BYTES) {
    return { skipped: true, size };
  }
  console.log(`[db] WAL ${(size / 1e9).toFixed(2)} GB — checkpoint TRUNCATE до запуска HTTP…`);
  const t0 = Date.now();
  const prevBusy = db.pragma('busy_timeout', { simple: true });
  db.pragma('mmap_size = 0');
  db.pragma('busy_timeout = 600000');
  try {
    const result = db.pragma('wal_checkpoint(TRUNCATE)');
    const info = result[0] || {};
    const newSize = walFileSize();
    const ms = Date.now() - t0;
    console.log(`[db] WAL TRUNCATE ${ms}ms busy=${info.busy ?? '?'} ${size} → ${newSize} bytes`);
    if (info.busy !== 0) {
      console.warn('[db] WAL TRUNCATE не завершён (busy). Файл может остаться большим.');
    }
    return { ok: info.busy === 0, size, newSize, info, ms };
  } catch (err) {
    console.warn('[db] WAL TRUNCATE failed:', err.message);
    return { ok: false, size, error: err.message, ms: Date.now() - t0 };
  } finally {
    db.pragma(`busy_timeout = ${Number(prevBusy) || 30000}`);
    db.pragma(`mmap_size = ${_mmapSize}`);
  }
}

/**
 * PRAGMA quick_check reads the whole DB file. On multi‑GB libraries with a cold
 * OS page cache this can take minutes, blocks the event loop, and used to delay
 * HTTP bind until it finished. Large DBs skip it unless DB_QUICK_CHECK=1.
 */
function runStartupIntegrityCheck() {
  try {
    const t0 = Date.now();
    const result = db.pragma('quick_check');
    const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
    if (result[0]?.quick_check !== 'ok') {
      console.error('[db] DATABASE INTEGRITY WARNING:', result);
      // logSystemEvent deferred to avoid circular import at module init
      import('./services/system-events.js').then((m) =>
        m.logSystemEvent('error', 'database', 'integrity check failed at startup', { result, seconds })
      ).catch(() => {});
    } else {
      console.log(`[db] integrity check passed (${seconds}s)`);
      if (seconds >= 5) {
        import('./services/system-events.js').then((m) =>
          m.logSystemEvent('info', 'database', 'startup integrity check completed', { seconds })
        ).catch(() => {});
      }
    }
  } catch (err) {
    console.error('[db] integrity check error:', err.message);
  }
}

function envFlagTrue(name) {
  return ['1', 'true', 'yes'].includes(String(process.env[name] || '').trim().toLowerCase());
}

const LARGE_DB_QUICK_CHECK_MB = 256;
let dbFileSizeMb = 0;
try {
  dbFileSizeMb = fs.statSync(config.dbPath).size / (1024 * 1024);
} catch {
  dbFileSizeMb = 0;
}

if (envFlagTrue('SKIP_DB_QUICK_CHECK')) {
  console.log('[db] integrity check skipped (SKIP_DB_QUICK_CHECK)');
} else if (dbFileSizeMb >= LARGE_DB_QUICK_CHECK_MB && !envFlagTrue('DB_QUICK_CHECK')) {
  console.log(
    `[db] integrity check skipped on large DB (${dbFileSizeMb.toFixed(0)} MB). ` +
      'Set DB_QUICK_CHECK=1 to force, or SKIP_DB_QUICK_CHECK=1 to silence this message.'
  );
} else {
  // After listen: do not block port bind. Still freezes the loop for the scan duration.
  setImmediate(runStartupIntegrityCheck);
}

function ensureUsersSchema() {
  const columns = db.prepare(`PRAGMA table_info(users)`).all();
  const hasPasswordHash = columns.some((column) => column.name === 'password_hash');
  const hasRole = columns.some((column) => column.name === 'role');

  if (!hasPasswordHash) {
    db.exec(`ALTER TABLE users ADD COLUMN password_hash TEXT`);
  }

  if (!hasRole) {
    db.exec(`ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'`);
  }

  const hasEreaderEmail = columns.some((column) => column.name === 'ereader_email');
  if (!hasEreaderEmail) {
    db.exec(`ALTER TABLE users ADD COLUMN ereader_email TEXT DEFAULT ''`);
  }

  const hasSessionGen = columns.some((column) => column.name === 'session_gen');
  if (!hasSessionGen) {
    db.exec(`ALTER TABLE users ADD COLUMN session_gen INTEGER NOT NULL DEFAULT 0`);
  }

  const hasBlocked = columns.some((column) => column.name === 'blocked');
  if (!hasBlocked) {
    db.exec(`ALTER TABLE users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0`);
  }

  const hasTelegramId = columns.some((column) => column.name === 'telegram_id');
  if (!hasTelegramId) {
    db.exec(`ALTER TABLE users ADD COLUMN telegram_id TEXT DEFAULT NULL`);
  }

  const hasTelegramLinkedAt = columns.some((column) => column.name === 'telegram_linked_at');
  if (!hasTelegramLinkedAt) {
    db.exec(`ALTER TABLE users ADD COLUMN telegram_linked_at TEXT DEFAULT NULL`);
  }

  const hasTelegramBotAllowed = columns.some((column) => column.name === 'telegram_bot_allowed');
  if (!hasTelegramBotAllowed) {
    db.exec(`ALTER TABLE users ADD COLUMN telegram_bot_allowed INTEGER NOT NULL DEFAULT 1`);
  }

  const hasEreaderEmailAllowed = columns.some((column) => column.name === 'ereader_email_allowed');
  if (!hasEreaderEmailAllowed) {
    db.exec(`ALTER TABLE users ADD COLUMN ereader_email_allowed INTEGER NOT NULL DEFAULT 1`);
  }

  const hasEmail = columns.some((column) => column.name === 'email');
  if (!hasEmail) {
    db.exec(`ALTER TABLE users ADD COLUMN email TEXT DEFAULT ''`);
  }

  const hasLocalPassword = columns.some((column) => column.name === 'has_local_password');
  if (!hasLocalPassword) {
    db.exec(`ALTER TABLE users ADD COLUMN has_local_password INTEGER NOT NULL DEFAULT 1`);
  }

  const hasUiHomeView = columns.some((column) => column.name === 'ui_home_view');
  if (!hasUiHomeView) {
    db.exec(`ALTER TABLE users ADD COLUMN ui_home_view TEXT NOT NULL DEFAULT 'grid'`);
  }

  const hasUiCatalogView = columns.some((column) => column.name === 'ui_catalog_view');
  if (!hasUiCatalogView) {
    db.exec(`ALTER TABLE users ADD COLUMN ui_catalog_view TEXT NOT NULL DEFAULT 'grid'`);
  }

  const hasContentLangs = columns.some((column) => column.name === 'content_langs');
  if (!hasContentLangs) {
    db.exec(`ALTER TABLE users ADD COLUMN content_langs TEXT NOT NULL DEFAULT ''`);
  }

  if (!columns.some((column) => column.name === 'hide_read')) {
    db.exec(`ALTER TABLE users ADD COLUMN hide_read INTEGER NOT NULL DEFAULT 0`);
  }

  if (!columns.some((column) => column.name === 'download_format')) {
    db.exec(`ALTER TABLE users ADD COLUMN download_format TEXT NOT NULL DEFAULT ''`);
  }

  if (!columns.some((column) => column.name === 'home_layout')) {
    db.exec(`ALTER TABLE users ADD COLUMN home_layout TEXT NOT NULL DEFAULT ''`);
  }

  if (!columns.some((column) => column.name === 'telegram_digest')) {
    db.exec(`ALTER TABLE users ADD COLUMN telegram_digest INTEGER NOT NULL DEFAULT 0`);
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique
    ON users(email)
    WHERE email IS NOT NULL AND email != ''
  `);
}

function ensureTelegramChatsSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_chats (
      chat_id TEXT PRIMARY KEY,
      chat_type TEXT NOT NULL DEFAULT 'private',
      title TEXT NOT NULL DEFAULT '',
      registered_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      announce_enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_telegram_chats_announce ON telegram_chats(announce_enabled);
  `);
}

function ensureTelegramLinkSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_link_tokens (
      token TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_telegram_link_tokens_username ON telegram_link_tokens(username);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram_id ON users(telegram_id) WHERE telegram_id IS NOT NULL;
  `);
  dedupeTelegramIds();
}

function ensurePasswordResetSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_username ON password_reset_tokens(username);
  `);
}

function ensureAppPairingSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_pairing_tokens (
      token TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_app_pairing_tokens_username ON app_pairing_tokens(username);
  `);
}


function dedupeTelegramIds() {
  const duplicateIds = db.prepare(`
    SELECT telegram_id AS telegramId
    FROM users
    WHERE telegram_id IS NOT NULL
    GROUP BY telegram_id
    HAVING COUNT(*) > 1
  `).all();
  for (const row of duplicateIds) {
    const owners = db.prepare(`
      SELECT username
      FROM users
      WHERE telegram_id = ?
      ORDER BY COALESCE(telegram_linked_at, created_at) DESC, username ASC
    `).all(row.telegramId);
    for (const owner of owners.slice(1)) {
      unlinkTelegram(owner.username);
    }
  }
}

function ensureBooksSchema() {
  const columns = db.prepare(`PRAGMA table_info(books)`).all();
  const initialColumnNames = new Set(columns.map((column) => column.name));

  if (!initialColumnNames.has('title_sort')) {
    db.exec(`ALTER TABLE books ADD COLUMN title_sort TEXT`);
  }

  if (!initialColumnNames.has('author_sort')) {
    db.exec(`ALTER TABLE books ADD COLUMN author_sort TEXT`);
  }

  if (!initialColumnNames.has('series_sort')) {
    db.exec(`ALTER TABLE books ADD COLUMN series_sort TEXT`);
  }

  if (!initialColumnNames.has('series_index')) {
    db.exec(`ALTER TABLE books ADD COLUMN series_index INTEGER DEFAULT 0`);
  }

  if (!initialColumnNames.has('title_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN title_search TEXT`);
  }

  if (!initialColumnNames.has('authors_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN authors_search TEXT`);
  }

  if (!initialColumnNames.has('series_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN series_search TEXT`);
  }

  if (!initialColumnNames.has('genres_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN genres_search TEXT`);
  }

  if (!initialColumnNames.has('keywords_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN keywords_search TEXT`);
  }

  if (!initialColumnNames.has('imported_at')) {
    db.exec(`ALTER TABLE books ADD COLUMN imported_at TEXT`);
  }

  if (!initialColumnNames.has('source_id')) {
    db.exec(`ALTER TABLE books ADD COLUMN source_id INTEGER REFERENCES sources(id) ON DELETE CASCADE`);
  }

  const detailsCols = db.prepare(`PRAGMA table_info(book_details_cache)`).all();
  const detailsNames = new Set(detailsCols.map((c) => c.name));
  if (!detailsNames.has('annotation_is_html')) {
    db.exec(`ALTER TABLE book_details_cache ADD COLUMN annotation_is_html INTEGER NOT NULL DEFAULT 0`);
  }
  // FB2 <publish-info>: year + ISBN. meta_version 0 = not read yet (rows cached before these columns).
  if (!detailsNames.has('publish_year')) {
    db.exec(`ALTER TABLE book_details_cache ADD COLUMN publish_year INTEGER`);
  }
  if (!detailsNames.has('isbn')) {
    db.exec(`ALTER TABLE book_details_cache ADD COLUMN isbn TEXT`);
  }
  if (!detailsNames.has('meta_version')) {
    db.exec(`ALTER TABLE book_details_cache ADD COLUMN meta_version INTEGER NOT NULL DEFAULT 0`);
  }
  // 1 = the book itself was read and the annotation is final («nothing there» included). 0 = the
  // row was written before the file could be read (card opened before the download) — such a row
  // must not answer forever, getOrExtractBookDetails reads the book again. See src/fb2.js.
  if (!detailsNames.has('annotation_resolved')) {
    db.exec(`ALTER TABLE book_details_cache ADD COLUMN annotation_resolved INTEGER NOT NULL DEFAULT 0`);
  }

  const backfillManagedColumns = [
    'title_sort',
    'author_sort',
    'series_sort',
    'series_index',
    'title_search',
    'authors_search',
    'series_search',
    'genres_search',
    'keywords_search',
    'imported_at'
  ];
  const addedManagedColumn = backfillManagedColumns.some((c) => !initialColumnNames.has(c));
  const nullProbeSql = `
    SELECT 1 FROM books WHERE
      title_sort IS NULL OR author_sort IS NULL OR series_sort IS NULL OR series_index IS NULL OR
      title_search IS NULL OR authors_search IS NULL OR series_search IS NULL OR
      genres_search IS NULL OR keywords_search IS NULL OR imported_at IS NULL
    LIMIT 1
  `;
  const hasNulls = Boolean(db.prepare(nullProbeSql).get());

  if (addedManagedColumn || hasNulls) {
    db.exec(`
      UPDATE books SET
        title_sort = COALESCE(title_sort, ''),
        author_sort = COALESCE(author_sort, ''),
        series_sort = COALESCE(series_sort, ''),
        series_index = COALESCE(series_index, 0),
        title_search = COALESCE(title_search, ''),
        authors_search = COALESCE(authors_search, ''),
        series_search = COALESCE(series_search, ''),
        genres_search = COALESCE(genres_search, ''),
        keywords_search = COALESCE(keywords_search, ''),
        imported_at = COALESCE(imported_at, created_at, CURRENT_TIMESTAMP)
      WHERE
        title_sort IS NULL OR author_sort IS NULL OR series_sort IS NULL OR series_index IS NULL OR
        title_search IS NULL OR authors_search IS NULL OR series_search IS NULL OR
        genres_search IS NULL OR keywords_search IS NULL OR imported_at IS NULL
    `);
  }

  // Migrate books_fts to index normalized search columns
  const ftsCols = db.prepare(`PRAGMA table_info(books_fts)`).all();
  const ftsNames = new Set(ftsCols.map((c) => c.name));
  if (ftsNames.has('title') || !ftsNames.has('title_search')) {
    db.exec(`DROP TABLE IF EXISTS books_fts;`);
    db.exec(`CREATE VIRTUAL TABLE books_fts USING fts5(
      id UNINDEXED,
      title_search,
      authors_search,
      genres_search,
      series_search,
      keywords_search,
      content='books',
      content_rowid='rowid'
    );`);
    setMeta('books_fts_dirty', '1');
  }
}

function migrateBookReviewsLazySchema() {
  if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='book_reviews'`).get()) {
    return;
  }
  const cols = db.prepare(`PRAGMA table_info(book_reviews)`).all();
  const names = new Set(cols.map((c) => c.name));
  if (names.has('review_shard')) return;

  db.pragma('foreign_keys = OFF');
  try {
    db.exec(`
      CREATE TABLE book_reviews_new (
        book_id TEXT PRIMARY KEY,
        source_id INTEGER,
        body TEXT,
        review_shard TEXT,
        entry_key TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
      );
    `);
    db.exec(`
      INSERT INTO book_reviews_new (book_id, source_id, body, review_shard, entry_key, updated_at)
      SELECT book_id, source_id, body, NULL, NULL, updated_at FROM book_reviews;
    `);
    db.exec(`DROP TABLE book_reviews`);
    db.exec(`ALTER TABLE book_reviews_new RENAME TO book_reviews`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_book_reviews_source_id ON book_reviews(source_id);`);
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function ensureFlibustaSidecarSchema() {
  const srcCols = db.prepare(`PRAGMA table_info(sources)`).all();
  if (!srcCols.some((c) => c.name === 'flibusta_sidecar')) {
    db.exec(`ALTER TABLE sources ADD COLUMN flibusta_sidecar INTEGER NOT NULL DEFAULT 0`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS book_reviews (
      book_id TEXT PRIMARY KEY,
      source_id INTEGER,
      body TEXT,
      review_shard TEXT,
      entry_key TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_book_reviews_source_id ON book_reviews(source_id);

    CREATE TABLE IF NOT EXISTS flibusta_author_shard (
      author_key TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      shard_name TEXT NOT NULL,
      entry_path TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (author_key, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_flibusta_author_shard_source ON flibusta_author_shard(source_id);

    CREATE TABLE IF NOT EXISTS flibusta_author_portrait (
      author_key TEXT PRIMARY KEY,
      zip_name TEXT NOT NULL,
      entry_path TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  migrateBookReviewsLazySchema();

  const tbl = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='flibusta_author_bio'`).get();
  if (tbl) {
    db.exec('DROP TABLE flibusta_author_bio');
  }
}

const ALLOWED_CATALOG_TABLES = new Set(['authors', 'series_catalog', 'genres_catalog']);

/** `on_home` — полка (обычная и умная) закреплена на главной странице пользователя. */
function ensureShelfHomeColumns() {
  for (const table of ['shelves', 'smart_shelves']) {
    const names = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    if (names.size && !names.has('on_home')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN on_home INTEGER NOT NULL DEFAULT 0`);
    }
  }
}

function ensureCatalogSchema(tableName) {
  if (!ALLOWED_CATALOG_TABLES.has(tableName)) {
    throw new Error(`Invalid catalog table: ${tableName}`);
  }
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const columnNames = new Set(columns.map((column) => column.name));

  if (!columnNames.has('display_name')) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN display_name TEXT`);
  }

  if (!columnNames.has('sort_name')) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN sort_name TEXT`);
  }

  if (!columnNames.has('search_name')) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN search_name TEXT`);
  }

  const needsBackfill = !columnNames.has('display_name') || !columnNames.has('sort_name') || !columnNames.has('search_name');
  if (needsBackfill) {
    backfillCatalogNames(tableName, true);
  }
}

/**
 * The old SQLite LOWER() migration left Cyrillic search keys partly uppercase. Backfill in
 * bounded primary-key batches so even a large catalog fits in memory and releases its write lock.
 */
function backfillCatalogNames(tableName, repairLegacyKeys) {
  const select = db.prepare(`
    SELECT id, name, display_name AS displayName, sort_name AS sortName, search_name AS searchName
    FROM ${tableName}
    WHERE id > ? ${repairLegacyKeys ? '' : "AND (search_name IS NULL OR search_name = '')"}
    ORDER BY id LIMIT 512
  `);
  const update = db.prepare(`
    UPDATE ${tableName}
    SET display_name = COALESCE(NULLIF(display_name, ''), ?),
        sort_name = COALESCE(NULLIF(sort_name, ''), ?), search_name = ?
    WHERE id = ? AND search_name IS ?
  `);
  const write = db.transaction((changes) => {
    let updated = 0;
    for (const fields of changes) updated += update.run(...fields).changes;
    return updated;
  });
  let total = 0;
  for (let cursor = 0; ; ) {
    const rows = select.all(cursor);
    if (!rows.length) return total;
    cursor = rows.at(-1).id;
    const changes = [];
    for (const row of rows) {
      const displayName = row.displayName || row.name;
      const key = !row.sortName || !row.searchName ? createSortKey(row.name) : '';
      const sortName = row.sortName || key;
      const existing = row.searchName;
      const searchName = repairLegacyKeys && existing
        ? existing.split(' | ').map(createSortKey).filter(Boolean).join(' | ') || createSortKey(row.name)
        : existing || key;
      if (displayName === row.displayName && sortName === row.sortName && searchName === row.searchName) continue;
      changes.push([displayName, sortName, searchName, row.id, existing]);
    }
    if (!changes.length) continue;
    total += write.immediate(changes);
  }
}

const CATALOG_SEARCH_KEY_META = 'catalog_search_name_sort_key_v2';

export function backfillCatalogSearchNames() {
  try {
    const repairLegacyKeys = getMeta(CATALOG_SEARCH_KEY_META) !== 'done';
    let changed = 0;
    for (const table of ALLOWED_CATALOG_TABLES) changed += backfillCatalogNames(table, repairLegacyKeys);
    if (repairLegacyKeys) setMeta(CATALOG_SEARCH_KEY_META, 'done');
    if (changed > 0) console.log(`[db] catalog.search_name backfilled for ${changed} row(s)`);
    return changed;
  } catch (error) {
    console.warn('[db] catalog.search_name backfill failed:', error.message);
    return 0;
  }
}

function seedDefaultAdmin() {
  const DEFAULT_ADMIN_USERNAME = 'admin';

  const adminCount = db.prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'`).get().cnt;
  if (adminCount > 0) {
    return;
  }

  const existing = db.prepare(`SELECT username, password_hash AS passwordHash, role FROM users WHERE username = ?`).get(DEFAULT_ADMIN_USERNAME);
  if (!existing) {
    db.prepare(`
      INSERT INTO users(username, password_hash, role)
      VALUES(?, ?, 'admin')
    `).run(DEFAULT_ADMIN_USERNAME, hashPassword(getBootstrapAdminPassword()));
    console.log(`[init] Admin user created: ${DEFAULT_ADMIN_USERNAME}`);
    return;
  }

  if (!existing.passwordHash) {
    db.prepare(`
      UPDATE users
      SET password_hash = ?, role = 'admin'
      WHERE username = ?
    `).run(hashPassword(getBootstrapAdminPassword()), DEFAULT_ADMIN_USERNAME);
    console.log('[init] Local password initialized for admin.');
    return;
  }

  if (existing.role !== 'admin') {
    db.prepare(`UPDATE users SET role = 'admin' WHERE username = ?`).run(DEFAULT_ADMIN_USERNAME);
  }
}

function getBootstrapAdminPassword() {
  const configured = process.env.INPX_BOOTSTRAP_ADMIN_PASSWORD;
  if (configured) return configured;

  const passwordFile = path.join(config.dataDir, '.initial-admin-password');
  const password = crypto.randomBytes(24).toString('base64url');
  try {
    fs.writeFileSync(passwordFile, password + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error?.code === 'EEXIST' && fs.lstatSync(passwordFile).isFile()) {
      const saved = fs.readFileSync(passwordFile, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{32}$/.test(saved)) return saved;
    }
    throw new Error('Cannot write the initial admin password. Set INPX_BOOTSTRAP_ADMIN_PASSWORD or check the data directory permissions.', { cause: error });
  }
  console.log(`[init] Initial admin password saved to ${passwordFile}`);
  return password;
}

let _stmtGetUser = null;
export function getUserByUsername(username) {
  _stmtGetUser ??= db.prepare(`
    SELECT username, password_hash AS passwordHash, role, created_at AS createdAt,
           COALESCE(session_gen, 0) AS sessionGen, COALESCE(blocked, 0) AS blocked,
           telegram_id AS telegramId, telegram_linked_at AS telegramLinkedAt,
           COALESCE(telegram_bot_allowed, 1) AS telegramBotAllowed,
           COALESCE(ereader_email_allowed, 1) AS ereaderEmailAllowed,
           COALESCE(email, '') AS email,
           COALESCE(has_local_password, 1) AS hasLocalPassword
    FROM users
    WHERE username = ?
  `);
  return _stmtGetUser.get(username);
}

let _stmtGetUserByTelegramId = null;
export function getUserByTelegramId(telegramId) {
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

export function isTelegramBotAllowedForUser(user) {
  if (!user || user.blocked) return false;
  return Number(user.telegramBotAllowed ?? 1) !== 0;
}

export function isEreaderEmailAllowedForUser(user) {
  if (!user || user.blocked) return false;
  return Number(user.ereaderEmailAllowed ?? 1) !== 0;
}

export function setUserTelegramBotAllowed(username, allowed) {
  const normalizedUsername = String(username || '').trim();
  const existing = getUserByUsername(normalizedUsername);
  if (!existing) throw new Error('User not found');
  db.prepare(`
    UPDATE users SET telegram_bot_allowed = ? WHERE username = ?
  `).run(allowed ? 1 : 0, normalizedUsername);
  return getUserByUsername(normalizedUsername);
}

export function setUserEreaderEmailAllowed(username, allowed) {
  const normalizedUsername = String(username || '').trim();
  const existing = getUserByUsername(normalizedUsername);
  if (!existing) throw new Error('User not found');
  db.prepare(`
    UPDATE users SET ereader_email_allowed = ? WHERE username = ?
  `).run(allowed ? 1 : 0, normalizedUsername);
  return getUserByUsername(normalizedUsername);
}

export function normalizeTelegramId(value) {
  const s = String(value ?? '').trim();
  if (!/^\d{5,20}$/.test(s)) return null;
  return s;
}

const TELEGRAM_LINK_TOKEN_TTL_MS = 10 * 60_000;

function pruneExpiredTelegramLinkTokens() {
  db.prepare(`DELETE FROM telegram_link_tokens WHERE expires_at < datetime('now')`).run();
}

export function createTelegramLinkToken(username) {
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

const APP_PAIRING_TOKEN_TTL_MS = 10 * 60_000;

function pruneExpiredAppPairingTokens() {
  db.prepare(`DELETE FROM app_pairing_tokens WHERE expires_at < datetime('now')`).run();
}

export function createAppPairingToken(username) {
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
 * A valid code with no free device slot remains available until its normal expiration.
 */
export function consumeAppPairingToken(token, issueDevice) {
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
    if (!issueDevice || device) db.prepare('DELETE FROM app_pairing_tokens WHERE token = ?').run(normalizedToken);
    return issueDevice ? { username: row.username, device } : { username: row.username };
  }).immediate();
}

const PASSWORD_RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

function pruneExpiredPasswordResetTokens() {
  db.prepare(`DELETE FROM password_reset_tokens WHERE expires_at < datetime('now')`).run();
}

export function normalizePasswordResetEmail(raw) {
  return normalizeLookupEmail(raw);
}

export function isPasswordResetEnabled() {
  return getSetting('password_reset_enabled') === '1';
}

export function getPublicBaseUrlSetting() {
  return String(getSetting('public_base_url') || '').trim().replace(/\/+$/, '');
}

export function setPasswordResetSettings({ enabled, publicBaseUrl }) {
  setSetting('password_reset_enabled', enabled ? '1' : '0');
  setSetting('public_base_url', String(publicBaseUrl || '').trim().replace(/\/+$/, ''));
}

export function isPasswordResetConfigured() {
  if (!isPasswordResetEnabled()) return false;
  if (!getSmtpSettings().host) return false;
  return Boolean(getPublicBaseUrlSetting() || config.publicBaseUrl);
}

let _stmtGetUserByEreaderEmail = null;
export function getUserByEreaderEmail(email) {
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
export function getUserByResetEmail(email) {
  const byAccount = getUserByEmail(email);
  if (byAccount && !byAccount.blocked) return byAccount;
  return getUserByEreaderEmail(email);
}

/** `toEmail` — адрес, по которому найден пользователь; иначе email аккаунта, затем e-reader email. */
export function createPasswordResetToken(username, toEmail = '') {
  const normalizedUsername = String(username || '').trim();
  const user = getUserByUsername(normalizedUsername);
  if (!user) throw new Error('User not found');
  if (user.blocked) throw new Error('Account is blocked');
  const recipient = normalizePasswordResetEmail(toEmail)
    || normalizePasswordResetEmail(user.email)
    || normalizePasswordResetEmail(getEreaderEmail(normalizedUsername));
  if (!recipient) throw new Error('E-reader email is not set');

  db.prepare('DELETE FROM password_reset_tokens WHERE username = ?').run(normalizedUsername);
  pruneExpiredPasswordResetTokens();

  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
  db.prepare(`
    INSERT INTO password_reset_tokens(token, username, expires_at)
    VALUES(?, ?, ?)
  `).run(token, normalizedUsername, expiresAt);
  return { token, expiresAt, email: recipient, ereaderEmail: recipient };
}

export function validatePasswordResetToken(token) {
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

export function completePasswordReset(token, newPassword) {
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

export function completeTelegramLink(token, telegramId) {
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

export function unlinkTelegram(username) {
  const normalizedUsername = String(username || '').trim();
  db.prepare(`
    UPDATE users SET telegram_id = NULL, telegram_linked_at = NULL WHERE username = ?
  `).run(normalizedUsername);
  db.prepare('DELETE FROM telegram_link_tokens WHERE username = ?').run(normalizedUsername);
}

export function unlinkTelegramByTelegramId(telegramId) {
  const user = getUserByTelegramId(telegramId);
  if (!user) return false;
  unlinkTelegram(user.username);
  return true;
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

export function setUserTelegramId(username, telegramId) {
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

export function getTelegramBotUsername() {
  return getMeta('telegram_bot_username') || '';
}

let _stmtListUsers = null;
export function listUsers() {
  _stmtListUsers ??= db.prepare(`
    SELECT u.username, u.role, u.created_at AS createdAt,
      COALESCE(u.blocked, 0) AS blocked,
      u.telegram_id AS telegramId,
      u.telegram_linked_at AS telegramLinkedAt,
      COALESCE(u.telegram_bot_allowed, 1) AS telegramBotAllowed,
      COALESCE(u.ereader_email_allowed, 1) AS ereaderEmailAllowed,
      COALESCE(u.ereader_email, '') AS ereaderEmail,
      COALESCE(u.email, '') AS email,
      (SELECT COUNT(*) FROM reading_history rh WHERE rh.username = u.username) AS readingCount,
      (SELECT MAX(rh.last_opened_at) FROM reading_history rh WHERE rh.username = u.username) AS lastReadAt
    FROM users u
    ORDER BY role DESC, username ASC
  `);
  return _stmtListUsers.all();
}

let _stmtCountAdmins = null;
export function hasAdminUser() {
  _stmtCountAdmins ??= db.prepare(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`);
  const row = _stmtCountAdmins.get();
  return Number(row?.count || 0) > 0;
}

export function countAdminUsers() {
  _stmtCountAdmins ??= db.prepare(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`);
  const row = _stmtCountAdmins.get();
  return Number(row?.count || 0);
}

export function upsertUser({ username, password, role = 'user' }) {
  const normalizedUsername = String(username || '').trim();
  const normalizedRole = role === 'admin' ? 'admin' : 'user';
  if (!normalizedUsername) {
    throw new Error('Username is required');
  }
  if (normalizedUsername.length > 50) throw new Error('Логин не должен быть длиннее 50 символов');
  if (!/^[a-zA-Z0-9_.-]+$/.test(normalizedUsername)) throw new Error('Логин может содержать только латинские буквы, цифры, точку, дефис и подчёркивание');

  const normalizedPassword = String(password || '');
  validatePassword(normalizedPassword);
  const passwordHash = hashPassword(normalizedPassword);
  db.prepare(`
    INSERT INTO users(username, password_hash, role)
    VALUES(?, ?, ?)
    ON CONFLICT(username) DO UPDATE SET
      password_hash = excluded.password_hash,
      role = excluded.role
  `).run(normalizedUsername, passwordHash, normalizedRole);

  return getUserByUsername(normalizedUsername);
}

export function updateUser({ username, password = '', role = 'user' }) {
  const normalizedUsername = String(username || '').trim();
  const normalizedRole = role === 'admin' ? 'admin' : 'user';
  const existing = getUserByUsername(normalizedUsername);
  if (!existing) {
    throw new Error('User not found');
  }

  if (existing.role === 'admin' && normalizedRole !== 'admin' && countAdminUsers() <= 1) {
    throw new Error('Cannot remove the last admin');
  }

  if (String(password || '')) {
    validatePassword(password);
    db.prepare(`
      UPDATE users
      SET password_hash = ?, role = ?, session_gen = COALESCE(session_gen, 0) + 1
      WHERE username = ?
    `).run(hashPassword(password), normalizedRole, normalizedUsername);
  } else {
    db.prepare(`
      UPDATE users
      SET role = ?
      WHERE username = ?
    `).run(normalizedRole, normalizedUsername);
  }

  return getUserByUsername(normalizedUsername);
}

export function deleteUser(username) {
  const normalizedUsername = String(username || '').trim();
  return db.transaction(() => {
    const existing = getUserByUsername(normalizedUsername);
    if (!existing) {
      return 0;
    }

    if (existing.role === 'admin' && countAdminUsers() <= 1) {
      throw new Error('Cannot delete the last admin');
    }

    db.prepare(`DELETE FROM reader_bookmarks WHERE username = ?`).run(normalizedUsername);
    db.prepare(`DELETE FROM reading_positions WHERE username = ?`).run(normalizedUsername);
    db.prepare(`DELETE FROM bookmarks WHERE username = ?`).run(normalizedUsername);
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
    for (const table of ['read_books', 'book_ratings', 'reader_annotations', 'reader_book_revisions', 'user_reader_revisions', 'want_to_read', 'user_downloads', 'reading_goals', 'collection_pins', 'not_recommended_authors']) {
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
  })();
}

let _stmtBlockUser = null;
export function blockUser(username) {
  _stmtBlockUser ??= db.prepare(`UPDATE users SET blocked = 1 WHERE username = ?`);
  _stmtBlockUser.run(String(username || '').trim());
}

let _stmtUnblockUser = null;
export function unblockUser(username) {
  _stmtUnblockUser ??= db.prepare(`UPDATE users SET blocked = 0 WHERE username = ?`);
  _stmtUnblockUser.run(String(username || '').trim());
}

/** Триггеры синхронизации fts5 (content='books') с таблицей books. */
/*
 * Для fts5 с content='books' токены строятся из значений, переданных в INSERT/'delete'.
 * Вставка без колонок (INSERT INTO books_fts(rowid) VALUES (?)) создаёт строку в docsize,
 * но НЕ индексирует текст — MATCH ничего не находит, поиск молча уходит в LIKE по всей таблице.
 */
const BOOKS_FTS_COLUMNS = 'id, title_search, authors_search, genres_search, series_search, keywords_search';
const BOOKS_FTS_NEW_VALUES = 'new.id, new.title_search, new.authors_search, new.genres_search, new.series_search, new.keywords_search';
const BOOKS_FTS_OLD_VALUES = 'old.id, old.title_search, old.authors_search, old.genres_search, old.series_search, old.keywords_search';

const BOOKS_FTS_TRIGGERS_SQL = `
  CREATE TRIGGER books_ai AFTER INSERT ON books BEGIN
    INSERT INTO books_fts(rowid, ${BOOKS_FTS_COLUMNS}) VALUES (new.rowid, ${BOOKS_FTS_NEW_VALUES});
  END;
  CREATE TRIGGER books_ad AFTER DELETE ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid, ${BOOKS_FTS_COLUMNS}) VALUES('delete', old.rowid, ${BOOKS_FTS_OLD_VALUES});
  END;
  CREATE TRIGGER books_au AFTER UPDATE OF ${BOOKS_FTS_COLUMNS} ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid, ${BOOKS_FTS_COLUMNS}) VALUES('delete', old.rowid, ${BOOKS_FTS_OLD_VALUES});
    INSERT INTO books_fts(rowid, ${BOOKS_FTS_COLUMNS}) VALUES (new.rowid, ${BOOKS_FTS_NEW_VALUES});
  END;
`;

export function ensureBooksFtsTriggers() {
  // Старые БД содержат триггеры без значений колонок — пересоздаём, а не IF NOT EXISTS.
  dropBooksFtsTriggers();
  db.exec(BOOKS_FTS_TRIGGERS_SQL);
}

export function dropBooksFtsTriggers() {
  db.exec('DROP TRIGGER IF EXISTS books_ai');
  db.exec('DROP TRIGGER IF EXISTS books_au');
  db.exec('DROP TRIGGER IF EXISTS books_ad');
}

let fastSqliteImportDepth = 0;
let savedSynchronousLevel = null;
let savedBusyTimeoutMs = null;

/* ── Exclusive operation lock: prevents simultaneous indexing + deletion ── */
let _activeOperation = null; // 'indexing' | 'deleting' | null

export function beginExclusiveOperation(opName) {
  if (_activeOperation && _activeOperation !== opName) {
    throw new Error(`Cannot start ${opName}: ${_activeOperation} is already in progress`);
  }
  _activeOperation = opName;
}

export function endExclusiveOperation(opName) {
  if (_activeOperation === opName) {
    _activeOperation = null;
  }
}

export function getActiveOperation() {
  return _activeOperation;
}

/**
 * На время массового импорта: synchronous=OFF (быстрее, при сбое питания возможна порча БД).
 * wal_autocheckpoint по умолчанию 1000 страниц (SQLITE_WAL_AUTOCHECKPOINT); завышенное значение
 * откладывает checkpoint в «одну огромную» операцию и даёт минутные паузы; 0 — off, тогда WAL
 * сдерживает только периодический checkpoint в worker.
 * busy_timeout увеличиваем: при конкурирующих читателях (HTTP) не ронять писатель коротким 5 с.
 * Вызывать парно с endFastSqliteImport() из finally; допускается вложенность (refcount).
 */
export function beginFastSqliteImport() {
  if (fastSqliteImportDepth === 0) {
    const cur = db.pragma('synchronous', { simple: true });
    savedSynchronousLevel = typeof cur === 'number' ? cur : 1;
    db.pragma('synchronous = NORMAL');

    const bt = db.pragma('busy_timeout', { simple: true });
    savedBusyTimeoutMs = typeof bt === 'number' ? bt : 5000;
    db.pragma('busy_timeout = 120000');
  }
  fastSqliteImportDepth += 1;
}

export function endFastSqliteImport() {
  if (fastSqliteImportDepth <= 0) return;
  fastSqliteImportDepth -= 1;
  if (fastSqliteImportDepth === 0) {
    if (savedSynchronousLevel !== null) {
      db.pragma(`synchronous = ${savedSynchronousLevel}`);
      savedSynchronousLevel = null;
    }
    if (savedBusyTimeoutMs !== null) {
      db.pragma(`busy_timeout = ${savedBusyTimeoutMs}`);
      savedBusyTimeoutMs = null;
    }
  }
}

let _savedBulkImportIndexes = [];

/** Удалить все пользовательские индексы на таблицах массового импорта.
 *  Сохраняет CREATE-выражения для ensureBulkImportIndexes().
 *  Автоматические индексы (sql IS NULL) и внутренние FTS-индексы игнорируются.
 */
export function dropBulkImportIndexes() {
  _savedBulkImportIndexes = db.prepare(`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index'
      AND tbl_name IN ('books', 'book_authors', 'book_genres', 'book_series', 'authors', 'series_catalog', 'genres_catalog')
      AND sql IS NOT NULL
      AND name NOT LIKE 'sqlite_%'
  `).all();
  for (const idx of _savedBulkImportIndexes) {
    db.exec(`DROP INDEX IF EXISTS ${idx.name}`);
  }
}

/** Восстановить индексы, удалённые dropBulkImportIndexes(). */
export function ensureBulkImportIndexes() {
  for (const idx of _savedBulkImportIndexes) {
    if (idx.sql) {
      db.exec(idx.sql);
    }
  }
  _savedBulkImportIndexes = [];
}

/**
 * То же, что ensureBulkImportIndexes, но с уступкой event loop и опциональным прогрессом.
 * После FTS UI иначе «замирает» на минуты, пока синхронно создаются индексы на сотнях тысяч строк.
 */
export async function ensureBulkImportIndexesAsync(options = {}) {
  const { onProgress } = options;
  const pending = _savedBulkImportIndexes.slice();
  _savedBulkImportIndexes = [];
  const total = pending.length;
  if (!total) return;

  console.log(`[index] DB: восстановление ${total} индексов после импорта…`);
  appendIndexDiaryLine(`БД: восстановление ${total} индексов после импорта…`);
  const t0 = Date.now();
  let done = 0;

  for (const idx of pending) {
    if (!idx.sql) {
      done += 1;
      continue;
    }
    if (typeof onProgress === 'function') {
      try {
        onProgress({ done, total, name: idx.name, phase: 'building' });
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
    const tIdx = Date.now();
    db.exec(idx.sql);
    done += 1;
    const idxMs = Date.now() - tIdx;
    if (idxMs > 3000) {
      console.log(`[index] DB: индекс ${idx.name} — ${(idxMs / 1000).toFixed(1)} с (${done}/${total})`);
      appendIndexDiaryLine(`БД: индекс ${idx.name} — ${(idxMs / 1000).toFixed(1)} с (${done}/${total})`);
    }
    if (typeof onProgress === 'function') {
      try {
        onProgress({ done, total, name: idx.name, phase: 'done' });
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[index] DB: индексы восстановлены за ${sec} с`);
  appendIndexDiaryLine(`БД: индексы восстановлены за ${sec} с`);
}

let _savedBooksIndexes = [];

/** Удалить пользовательские индексы только на таблице books.
 *  Оставляет junction-индексы (book_authors и т.д.) — они нужны для FK CASCADE.
 */
export function dropBooksTableIndexes() {
  _savedBooksIndexes = db.prepare(`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'books'
      AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
  `).all();
  for (const idx of _savedBooksIndexes) {
    db.exec(`DROP INDEX IF EXISTS ${idx.name}`);
  }
}

/** Восстановить индексы таблицы books, удалённые dropBooksTableIndexes(). */
export async function ensureBooksTableIndexes() {
  for (const idx of _savedBooksIndexes) {
    if (idx.sql) {
      db.exec(idx.sql);
    }
    await new Promise((r) => setImmediate(r));
  }
  _savedBooksIndexes = [];
  /* DROP INDEX стирает строки sqlite_stat1; без них планировщик берёт индекс deleted=0
     и сортирует весь каталог в TEMP B-TREE (~800 мс на страницу вместо 1–8 мс). */
  await analyzeBooksIndexesYielding();
}

/**
 * ANALYZE по каждому индексу books отдельно (100–300 мс на 600k строк) с уступкой event loop,
 * затем сброс кэшированных prepared statements — иначе они остаются со старыми планами.
 */
export async function analyzeBooksIndexesYielding() {
  const names = db.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'books' ORDER BY name
  `).all().map((r) => r.name);
  const t0 = Date.now();
  for (const name of names) {
    try {
      db.exec(`ANALYZE ${sqliteQuoteIdent(name)}`);
    } catch (err) {
      console.warn(`[analyze] skip ${name}:`, err.message);
    }
    await new Promise((r) => setImmediate(r));
  }
  resetDbPreparedStatements();
  for (const cb of _viewResetCallbacks) cb();
  console.log(`[analyze] books indexes: ${names.length} in ${Date.now() - t0} ms`);
}

/** Статистика индексов books отсутствует/неполная (например, после DROP INDEX без ANALYZE). */
export function booksIndexStatsMissing() {
  const idx = db.prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index' AND tbl_name = 'books'`).get()?.c ?? 0;
  let stats = 0;
  try {
    stats = db.prepare(`SELECT COUNT(*) AS c FROM sqlite_stat1 WHERE tbl = 'books'`).get()?.c ?? 0;
  } catch {
    return true;
  }
  return stats < idx;
}

/**
 * Полная пересборка FTS после массового импорта без триггеров.
 * Одна команда VALUES('rebuild') блокирует event loop на минуты при сотнях тысяч книг;
 * поэтому по умолчанию: delete-all + батчи INSERT с уступкой циклу; при сбое — классический rebuild.
 */
const FTS_REBUILD_PROGRESS_KEY = 'fts_rebuild_last_rowid';

export async function rebuildBooksFtsFromContent(options = {}) {
  const { onProgress } = options;
  try {
    // Check for saved progress from a previous interrupted rebuild
    const savedProgress = db.prepare('SELECT value FROM meta WHERE key = ?').get(FTS_REBUILD_PROGRESS_KEY);
    let lastRowid = savedProgress ? Number(savedProgress.value) : 0;
    const resuming = lastRowid > 0;

    await new Promise((resolve) => setImmediate(resolve));

    if (!resuming) {
      // Fresh rebuild — delete all FTS content first
      appendIndexDiaryLine('FTS: команда delete-all (может занять до нескольких минут на огромной БД)…');
      console.log('[index] FTS: delete-all…');
      const tDel0 = Date.now();
      db.exec(`INSERT INTO books_fts(books_fts) VALUES('delete-all')`);
      console.log(`[index] FTS: delete-all готово за ${((Date.now() - tDel0) / 1000).toFixed(1)} с`);
      appendIndexDiaryLine(`FTS: delete-all завершён за ${Date.now() - tDel0} ms`);
    } else {
      console.log(`[index] FTS: resuming rebuild from rowid ${lastRowid}`);
      appendIndexDiaryLine(`FTS: resuming rebuild from rowid ${lastRowid}`);
    }

    const total = db.prepare('SELECT COUNT(*) AS c FROM books').get()?.c ?? 0;
    // Адаптивный размер батча: меньше для крупных библиотек, чтобы не блокировать HTTP
    // Каждая строка токенизируется (слабый CPU NAS: ~1000 строк = секунды блокировки) — батчи небольшие.
    const BATCH = total > 500_000 ? 300 : 500;
    const sel = db.prepare(`
      SELECT rowid FROM books
      WHERE rowid > ? ORDER BY rowid LIMIT ?
    `);
    const ins = db.prepare(`
      INSERT INTO books_fts(rowid, ${BOOKS_FTS_COLUMNS})
      SELECT rowid, ${BOOKS_FTS_COLUMNS} FROM books WHERE rowid = ?
    `);
    let done = resuming ? db.prepare('SELECT COUNT(*) AS c FROM books WHERE rowid <= ?').get(lastRowid)?.c ?? 0 : 0;
    let batchNum = 0;
    const saveProgress = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    for (;;) {
      const rows = sel.all(lastRowid, BATCH);
      if (!rows.length) break;
      lastRowid = rows[rows.length - 1].rowid;
      db.transaction(() => {
        for (const r of rows) {
          ins.run(r.rowid);
        }
        saveProgress.run(FTS_REBUILD_PROGRESS_KEY, String(lastRowid));
      })();
      done += rows.length;
      batchNum += 1;
      if (typeof onProgress === 'function') {
        try {
          onProgress({ done: Math.min(done, total), total });
        } catch {
          /* ignore */
        }
      }
      if (batchNum === 1 || batchNum % 20 === 0 || done >= total) {
        console.log(`[index] FTS: батч ${batchNum}, в индексе ~${done}/${total} строк`);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Rebuild complete — remove progress marker
    db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY);
    console.log(`[index] FTS: поэтапная сборка завершена (${done} документов)`);
  } catch (err) {
    console.warn('[index] FTS: поэтапная пересборка не удалась, одна команда rebuild:', err?.message || err);
    db.exec(`INSERT INTO books_fts(books_fts) VALUES('rebuild')`);
    // Clean up progress marker after fallback full rebuild
    try { db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY); } catch {}
  }
}

export function runIntegrityCheck() {
  try {
    const result = db.pragma('integrity_check(100)');
    return { ok: result[0]?.integrity_check === 'ok', details: result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Синхронный полный rebuild — только если нужен явный fallback (тесты, скрипты). */
export function rebuildBooksFtsFromContentSync() {
  db.exec(`INSERT INTO books_fts(books_fts) VALUES('rebuild')`);
}

function migrateBookSeriesJunction() {
  const cols = db.prepare(`PRAGMA table_info(book_series)`).all();
  const pkCols = cols.filter((c) => c.pk > 0).map((c) => c.name);
  if (pkCols.length > 1 || !pkCols.includes('book_id') || pkCols.includes('series_id')) {
    return;
  }
  console.log('[db] Миграция book_series: смена PRIMARY KEY на (book_id, series_id)...');
  db.pragma('foreign_keys = OFF');
  try {
    db.exec(`
      CREATE TABLE book_series_new (
        book_id TEXT NOT NULL,
        series_id INTEGER NOT NULL,
        series_no TEXT,
        PRIMARY KEY (book_id, series_id),
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
        FOREIGN KEY (series_id) REFERENCES series_catalog(id) ON DELETE CASCADE
      );
      INSERT OR IGNORE INTO book_series_new SELECT book_id, series_id, series_no FROM book_series;
      DROP TABLE book_series;
      ALTER TABLE book_series_new RENAME TO book_series;
      CREATE INDEX IF NOT EXISTS idx_book_series_series_id ON book_series(series_id);
      CREATE INDEX IF NOT EXISTS idx_book_series_book_id ON book_series(book_id);
    `);
    console.log('[db] Миграция book_series завершена. Для восстановления множественных серий выполните полную переиндексацию.');
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function ensureBookSeriesNoColumn() {
  const cols = db.pragma('table_info(book_series)').map((c) => c.name);
  if (!cols.includes('series_no')) {
    db.exec('ALTER TABLE book_series ADD COLUMN series_no TEXT');
    console.log('[db] Добавлена колонка series_no в book_series');
  }
}

function ensureLibRateColumn() {
  const cols = db.pragma('table_info(books)').map((c) => c.name);
  if (!cols.includes('lib_rate')) {
    db.exec('ALTER TABLE books ADD COLUMN lib_rate INTEGER');
    console.log('[db] Добавлена колонка lib_rate в books');
  }
}

const ACTIVE_BOOKS_PROJECTION_VERSION = 'v1';

function readActiveBooksFilters() {
  const read = db.prepare('SELECT value FROM settings WHERE key = ?');
  const excluded = read.get('excluded_languages')?.value || '';
  const excludedGenres = read.get('excluded_genres')?.value || '';
  const showDeleted = read.get('show_deleted_books')?.value === '1';
  return {
    excluded,
    excludedGenres,
    showDeleted,
    langs: excluded.split(',').map((s) => s.trim()).filter(Boolean),
    genres: excludedGenres.split(',').map((s) => s.trim()).filter(Boolean)
  };
}

export function getActiveBooksProjectionFingerprint() {
  const { excluded, excludedGenres, showDeleted } = readActiveBooksFilters();
  return `${ACTIVE_BOOKS_PROJECTION_VERSION}\n${excluded}\n${excludedGenres}\n${showDeleted ? '1' : '0'}`;
}

export function isActiveBooksProjectionFresh() {
  try {
    const dirty = Number(db.prepare('SELECT dirty FROM active_books_projection_state WHERE id = 1').get()?.dirty ?? 1);
    return dirty === 0
      && getMeta('active_books_projection_fp') === getActiveBooksProjectionFingerprint();
  } catch {
    return false;
  }
}

const ACTIVE_BOOKS_PROJECTION_MAX_PASSES = 3;
const ACTIVE_BOOKS_PROJECTION_WORKER = new URL('./services/active-books-projection-worker.js', import.meta.url);
let _activeBooksProjectionPromise = null;
let _activeBooksProjectionTimer = null;
let _activeBooksProjectionJob = null;

function projectionBackgroundBusy() {
  if (hasActiveRequests()) return true;
  if (getMeta('index_active') !== '1') return false;
  const heartbeat = Date.parse(getMeta('index_heartbeat') || '');
  const pid = Number(getMeta('index_pid'));
  if (!pid || !Number.isFinite(heartbeat) || Date.now() - heartbeat > 10 * 60_000) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** true, пока идёт HTTP-трафик или фоновая перестройка каталога: тяжёлый dbstat сейчас не нужен. */
export function isBackgroundMaintenanceBusy() {
  return Boolean(_activeBooksProjectionJob)
    || projectionBackgroundBusy()
    || db.prepare('SELECT dirty FROM active_books_projection_state WHERE id = 1').get()?.dirty === 2;
}

/**
 * Heavy SQL runs only on the worker's connection. Background jobs wait at chunk
 * boundaries while HTTP requests are active; explicit filter changes may run immediately.
 */
function buildActiveBooksProjectionPass(job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(ACTIVE_BOOKS_PROJECTION_WORKER, {
      workerData: { dbPath: config.dbPath, fingerprint: getActiveBooksProjectionFingerprint(), filters: readActiveBooksFilters() },
      execArgv: []
    });
    let settled = false;
    let idleTimer;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(result);
    };
    const resumeWhenIdle = () => {
      if (settled) return;
      if (job.background && projectionBackgroundBusy()) {
        idleTimer = setTimeout(resumeWhenIdle, 100);
        idleTimer.unref?.();
      } else worker.postMessage({ type: 'continue' });
    };
    const timeout = setTimeout(() => {
      worker.terminate().catch(() => {});
      finish(new Error('active_books projection worker timed out'));
    }, 10 * 60_000);
    timeout.unref?.();
    worker.on('message', (message) => {
      if (message?.type === 'checkpoint') resumeWhenIdle();
      else if (message?.type === 'progress') {
        console.log(`[db] active_books projection start: generation ${message.generation}, dirty ${message.previousDirty} (worker)`);
        try { job.onProgress?.(message); }
        catch (error) { worker.terminate().catch(() => {}); finish(error); }
      }
      else if (message?.type === 'done') {
        console.log(`[db] active_books projection pass: ${message.published ? 'published' : message.superseded ? 'superseded' : 'stale, will retry'} in ${message.elapsedMs} ms (worker, max chunk ${message.maxChunkMs} ms)`);
        finish(null, message);
      } else if (message?.type === 'error') finish(new Error(message.message));
    });
    worker.on('error', (error) => finish(error));
    worker.on('exit', (code) => finish(new Error(`active_books projection worker exited with code ${code}`)));
  });
}

/**
 * Materialize the expensive language/genre visibility predicate for the plain
 * catalog. The global active_books view stays dynamic for write-heavy code and
 * compatibility; catalog browsing uses this projection only while it is fresh.
 * Single-flight, non-blocking: resolves once the projection is fresh (or after a few raced passes).
 */
export function ensureActiveBooksProjection({ background = false, onProgress } = {}) {
  if (_activeBooksProjectionPromise) {
    // A settings request may join a background rebuild. It must not wait for
    // itself to finish before the worker can resume.
    if (!background) _activeBooksProjectionJob.background = false;
    return _activeBooksProjectionPromise;
  }
  if (!_activeBooksProjectionPromise && isActiveBooksProjectionFresh()) return Promise.resolve(true);
  if (!_activeBooksProjectionPromise) {
    _activeBooksProjectionJob = { background, onProgress };
    _activeBooksProjectionPromise = (async () => {
      try {
        let rebuilt = false;
        for (let pass = 0; pass < ACTIVE_BOOKS_PROJECTION_MAX_PASSES && !isActiveBooksProjectionFresh(); pass += 1) {
          const result = await buildActiveBooksProjectionPass(_activeBooksProjectionJob);
          rebuilt = result.published || rebuilt;
          if (result.superseded) break; // another process owns the newer build
        }
        if (rebuilt) for (const cb of _viewResetCallbacks) cb();
        return isActiveBooksProjectionFresh();
      } finally {
        _activeBooksProjectionPromise = null;
        _activeBooksProjectionJob = null;
      }
    })();
  }
  return _activeBooksProjectionPromise;
}

/** Debounced background rebuild (boot, after indexing, single-book edits); does nothing when already fresh. */
export function scheduleActiveBooksProjection(delayMs = 15_000) {
  if (_activeBooksProjectionTimer || isActiveBooksProjectionFresh()) return;
  _activeBooksProjectionTimer = setTimeout(() => {
    _activeBooksProjectionTimer = null;
    if (projectionBackgroundBusy()) { scheduleActiveBooksProjection(1000); return; }
    ensureActiveBooksProjection({ background: true })
      .catch((err) => console.warn('[db] active_books projection rebuild failed:', err.message))
      .finally(() => { if (!isActiveBooksProjectionFresh()) scheduleActiveBooksProjection(); });
  }, delayMs);
  _activeBooksProjectionTimer.unref?.();
}

/** Trigger-only, indexed single-book maintenance. A racing full build is invalidated. */
function updateProjectedBookSql(id, oldId = id) {
  return `
    DELETE FROM active_book_ids WHERE book_id = ${oldId}
      AND (SELECT dirty FROM active_books_projection_state WHERE id = 1) = 0;
    INSERT OR IGNORE INTO active_book_ids(book_id)
      SELECT id FROM active_books WHERE id = ${id}
        AND (SELECT dirty FROM active_books_projection_state WHERE id = 1) = 0;
    UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND dirty = 2;
  `;
}

export function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS books (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      authors TEXT,
      genres TEXT,
      series TEXT,
      series_no TEXT,
      title_sort TEXT,
      author_sort TEXT,
      series_sort TEXT,
      series_index INTEGER DEFAULT 0,
      title_search TEXT,
      authors_search TEXT,
      series_search TEXT,
      genres_search TEXT,
      keywords_search TEXT,
      file_name TEXT,
      archive_name TEXT,
      size INTEGER,
      lib_id TEXT,
      deleted INTEGER DEFAULT 0,
      ext TEXT,
      date TEXT,
      lang TEXT,
      keywords TEXT,
      lib_rate INTEGER,
      imported_at TEXT DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS books_fts USING fts5(
      id UNINDEXED,
      title_search,
      authors_search,
      genres_search,
      series_search,
      keywords_search,
      content='books',
      content_rowid='rowid'
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS search_title_tokens (
      token TEXT PRIMARY KEY,
      freq INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS bookmarks (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS read_books (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

/* Retroactively mark books with 99%+ reading progress as read.
   Keep detached positions for reattachment after reindexing; only mark existing books. */
INSERT OR IGNORE INTO read_books(username, book_id, created_at)
SELECT rp.username, rp.book_id, rp.updated_at
FROM reading_positions rp
WHERE rp.progress >= 99
  AND EXISTS (SELECT 1 FROM books b WHERE b.id = rp.book_id)
  AND NOT EXISTS (SELECT 1 FROM read_books rb WHERE rb.username = rp.username AND rb.book_id = rp.book_id);

    /* «Хочу прочитать»: a book leaves the list once it is opened or marked read. */
    CREATE TABLE IF NOT EXISTS want_to_read (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_want_to_read_username_created ON want_to_read(username, created_at);

    /* Скачанные/отправленные книги пользователя — сигнал для рекомендаций при чтении во внешней читалке. */
    CREATE TABLE IF NOT EXISTS user_downloads (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      downloaded_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_user_downloads_username_date ON user_downloads(username, downloaded_at DESC);

    /* Reading goal per calendar year (Profile → statistics, Android profile). */
    CREATE TABLE IF NOT EXISTS reading_goals (
      username TEXT NOT NULL,
      year INTEGER NOT NULL,
      goal INTEGER NOT NULL CHECK(goal BETWEEN 1 AND 1000),
      PRIMARY KEY (username, year)
    );

    CREATE TABLE IF NOT EXISTS book_ratings (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS users (
      username TEXT PRIMARY KEY,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS book_details_cache (
      book_id TEXT PRIMARY KEY,
      title TEXT,
      annotation TEXT,
      annotation_is_html INTEGER NOT NULL DEFAULT 0,
      annotation_resolved INTEGER NOT NULL DEFAULT 0,
      cover_content_type TEXT,
      cover_data BLOB,
      publish_year INTEGER,
      isbn TEXT,
      meta_version INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS authors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT,
      sort_name TEXT,
      search_name TEXT
    );

    CREATE TABLE IF NOT EXISTS series_catalog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT,
      sort_name TEXT,
      search_name TEXT
    );

    CREATE TABLE IF NOT EXISTS genres_catalog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT,
      sort_name TEXT,
      search_name TEXT
    );

    CREATE TABLE IF NOT EXISTS book_authors (
      book_id TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      PRIMARY KEY (book_id, author_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
      FOREIGN KEY (author_id) REFERENCES authors(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS book_series (
      book_id TEXT NOT NULL,
      series_id INTEGER NOT NULL,
      series_no TEXT,
      PRIMARY KEY (book_id, series_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
      FOREIGN KEY (series_id) REFERENCES series_catalog(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS book_genres (
      book_id TEXT NOT NULL,
      genre_id INTEGER NOT NULL,
      PRIMARY KEY (book_id, genre_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
      FOREIGN KEY (genre_id) REFERENCES genres_catalog(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reading_history (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      last_opened_at TEXT DEFAULT CURRENT_TIMESTAMP,
      open_count INTEGER DEFAULT 1,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS favorite_authors (
      username TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, author_id),
      FOREIGN KEY (author_id) REFERENCES authors(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS favorite_series (
      username TEXT NOT NULL,
      series_id INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, series_id),
      FOREIGN KEY (series_id) REFERENCES series_catalog(id) ON DELETE CASCADE
    );

    /* «Не рекомендовать» автора: by name (authors.name), so it survives a reindex. */
    CREATE TABLE IF NOT EXISTS not_recommended_authors (
      username TEXT NOT NULL,
      author_name TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, author_name)
    );

    CREATE TABLE IF NOT EXISTS system_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS shelves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(username, name)
    );

    CREATE TABLE IF NOT EXISTS shelf_books (
      shelf_id INTEGER NOT NULL,
      book_id TEXT NOT NULL,
      added_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (shelf_id, book_id),
      FOREIGN KEY (shelf_id) REFERENCES shelves(id) ON DELETE CASCADE,
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    /* Снимок последнего ручного поиска дубликатов (ключи title_sort + author_sort). */
    CREATE TABLE IF NOT EXISTS duplicate_scan_keys (
      title_sort TEXT NOT NULL,
      author_sort TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (title_sort, author_sort)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS suppressed_books (
      book_id TEXT PRIMARY KEY,
      title TEXT DEFAULT '',
      authors TEXT DEFAULT '',
      reason TEXT DEFAULT 'user',
      suppressed_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    /* Лог запусков планировщика сканирования. Храним последние ~50 записей,
       обрезаем при вставке. Используется чисто для отображения админу. */
    CREATE TABLE IF NOT EXISTS scan_schedule_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ran_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      mode TEXT NOT NULL DEFAULT '',
      full INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'started',
      message TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_scan_schedule_log_ran ON scan_schedule_log(ran_at DESC);

    CREATE TABLE IF NOT EXISTS excluded_filters (
      type TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (type, value)
    );

    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_indexed_at TEXT,
      book_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS oauth_users (
      provider TEXT NOT NULL,
      provider_user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      email TEXT DEFAULT '',
      display_name TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (provider, provider_user_id),
      FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_users_username ON oauth_users(username);
  `);

  ensureUsersSchema();
  runMigrations(db);
  ensureTelegramLinkSchema();
  ensureTelegramChatsSchema();
  ensurePasswordResetSchema();
  ensureAppPairingSchema();
  ensureBooksSchema();
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_dedup_projection (
      dedup_key TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      title_sort TEXT,
      author_sort TEXT,
      series_sort TEXT,
      series_index REAL,
      sort_date TEXT
    );
  `);
  ensureCatalogSchema('authors');
  ensureCatalogSchema('series_catalog');
  ensureCatalogSchema('genres_catalog');
  /* Legacy/restored author rows may have no search_name: OPDS navigation reads it (NULL-tolerant
     there), this pass makes those authors addressable again. Cheap: the search_name index exists
     on upgraded DBs, and a fresh DB has no rows. */
  backfillCatalogSearchNames();
  ensureFlibustaSidecarSchema();
  migrateBookSeriesJunction();
  ensureBookSeriesNoColumn();
  ensureLibRateColumn();
  ensureShelfHomeColumns();

  // Add book_count column to catalog tables (idempotent, must run before index creation).
  for (const tbl of ['authors', 'series_catalog', 'genres_catalog']) {
    const cols = db.pragma(`table_info(${tbl})`).map(c => c.name);
    if (!cols.includes('book_count')) {
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN book_count INTEGER NOT NULL DEFAULT 0`);
    }
  }

  // Add book_count column to sources table (migration for existing DBs).
  {
    const cols = db.pragma('table_info(sources)').map(c => c.name);
    if (!cols.includes('book_count')) {
      db.exec(`ALTER TABLE sources ADD COLUMN book_count INTEGER NOT NULL DEFAULT 0`);
    }
    if (!cols.includes('fast_scan')) {
      db.exec(`ALTER TABLE sources ADD COLUMN fast_scan INTEGER NOT NULL DEFAULT 0`);
    }
    // Calibre-библиотека: куда идут теги — genres | keywords | ignore.
    if (!cols.includes('calibre_tags')) {
      db.exec(`ALTER TABLE sources ADD COLUMN calibre_tags TEXT NOT NULL DEFAULT 'genres'`);
    }
    // Папка: «серия = папка» (комиксы / манга в раскладке Komga / Kavita).
    if (!cols.includes('folder_series')) {
      db.exec(`ALTER TABLE sources ADD COLUMN folder_series INTEGER NOT NULL DEFAULT 0`);
    }
  }

  // PDF / CBZ папок прежде кэшировались без аннотации и обложки (файл не открывался); теперь их детали
  // читаются из ComicInfo.xml / первой страницы CBZ / PDF / OPF рядом — один раз сбрасываем те строки.
  if (db.prepare(`SELECT value FROM meta WHERE key = 'folder_sidecar_details_v1'`).get()?.value !== '1') {
    db.exec(`
      DELETE FROM book_details_cache WHERE book_id IN (
        SELECT b.id FROM books b JOIN sources s ON s.id = b.source_id
        WHERE s.type = 'folder' AND b.archive_name = '' AND b.ext IN ('cbz', 'pdf')
      )
    `);
    db.prepare(`INSERT INTO meta(key, value) VALUES('folder_sidecar_details_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run();
  }
  // То же для CBR, внутри которых на деле ZIP: теперь у них читаются ComicInfo.xml и первая страница.
  if (db.prepare(`SELECT value FROM meta WHERE key = 'folder_sidecar_details_v2'`).get()?.value !== '1') {
    db.exec(`
      DELETE FROM book_details_cache WHERE book_id IN (
        SELECT b.id FROM books b JOIN sources s ON s.id = b.source_id
        WHERE s.type = 'folder' AND b.archive_name = '' AND b.ext = 'cbr'
      )
    `);
    db.prepare(`INSERT INTO meta(key, value) VALUES('folder_sidecar_details_v2', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run();
  }

  const SCHEMA_BOOT_KEY = 'schema_bootstrap_v6';
  const schemaBootDone = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(SCHEMA_BOOT_KEY)?.value === '1';
  if (!schemaBootDone) {
    db.exec(`DROP VIEW IF EXISTS active_books`);
    db.exec(`CREATE VIEW active_books AS SELECT b.* FROM books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)`);
    db.prepare(`
      INSERT INTO meta(key, value) VALUES(?, '1')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(SCHEMA_BOOT_KEY);
  }
  const hasActiveBooksView = Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'active_books'`).get()
  );
  if (!hasActiveBooksView) {
    db.exec(`CREATE VIEW active_books AS SELECT b.* FROM books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)`);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS active_book_ids (
      book_id TEXT PRIMARY KEY
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS active_books_projection_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      dirty INTEGER NOT NULL DEFAULT 1,
      generation INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO active_books_projection_state(id, dirty) VALUES(1, 1);
    /* Триггеры пересоздаются на каждом старте: в них смысл dirty (0 свежо / 1 устарело / 2 строится). */
    DROP TRIGGER IF EXISTS active_books_projection_books_insert;
    DROP TRIGGER IF EXISTS active_books_projection_books_update;
    DROP TRIGGER IF EXISTS active_books_projection_books_delete;
    DROP TRIGGER IF EXISTS active_books_projection_sources_change;
    DROP TRIGGER IF EXISTS active_books_projection_genres_insert;
    DROP TRIGGER IF EXISTS active_books_projection_genres_delete;
    DROP TRIGGER IF EXISTS active_books_projection_genres_update;
    DROP TRIGGER IF EXISTS active_books_projection_genre_name;
    DROP TRIGGER IF EXISTS active_books_projection_suppressed_insert;
    DROP TRIGGER IF EXISTS active_books_projection_suppressed_delete;
    DROP TRIGGER IF EXISTS active_books_projection_suppressed_update;
    CREATE VIEW IF NOT EXISTS catalog_active_books AS
      SELECT b.* FROM books b JOIN active_book_ids visible ON visible.book_id = b.id;

    CREATE TRIGGER IF NOT EXISTS active_books_projection_books_insert
      AFTER INSERT ON books BEGIN
        ${updateProjectedBookSql('NEW.id')}
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_books_update
      AFTER UPDATE OF id, deleted, lang, source_id, rowid ON books
      WHEN OLD.id IS NOT NEW.id OR OLD.deleted IS NOT NEW.deleted
        OR OLD.lang IS NOT NEW.lang OR OLD.source_id IS NOT NEW.source_id
        OR OLD.rowid IS NOT NEW.rowid BEGIN
        ${updateProjectedBookSql('NEW.id', 'OLD.id')}
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_books_delete
      AFTER DELETE ON books BEGIN
        DELETE FROM active_book_ids WHERE book_id = OLD.id
          AND (SELECT dirty FROM active_books_projection_state WHERE id = 1) = 0;
        UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND dirty = 2;
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_sources_change
      AFTER UPDATE OF enabled ON sources WHEN OLD.enabled IS NOT NEW.enabled BEGIN
        UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND dirty != 1;
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_genres_insert
      AFTER INSERT ON book_genres BEGIN
        ${updateProjectedBookSql('NEW.book_id')}
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_genres_delete
      AFTER DELETE ON book_genres BEGIN
        ${updateProjectedBookSql('OLD.book_id')}
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_genres_update
      AFTER UPDATE OF book_id, genre_id ON book_genres
      WHEN OLD.book_id IS NOT NEW.book_id OR OLD.genre_id IS NOT NEW.genre_id BEGIN
        ${updateProjectedBookSql('OLD.book_id')}
        ${updateProjectedBookSql('NEW.book_id')}
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_genre_name
      AFTER UPDATE OF name ON genres_catalog WHEN OLD.name IS NOT NEW.name BEGIN
        UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND dirty != 1;
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_suppressed_insert
      AFTER INSERT ON suppressed_books BEGIN
        ${updateProjectedBookSql('NEW.book_id')}
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_suppressed_delete
      AFTER DELETE ON suppressed_books BEGIN
        ${updateProjectedBookSql('OLD.book_id')}
      END;
    CREATE TRIGGER IF NOT EXISTS active_books_projection_suppressed_update
      AFTER UPDATE OF book_id ON suppressed_books WHEN OLD.book_id IS NOT NEW.book_id BEGIN
        ${updateProjectedBookSql('OLD.book_id')}
        ${updateProjectedBookSql('NEW.book_id')}
      END;
  `);
  if (!db.pragma('table_info(active_books_projection_state)').some((column) => column.name === 'generation')) {
    db.exec('ALTER TABLE active_books_projection_state ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
  }
  scheduleActiveBooksProjection(2000); // chunked in the background; browse uses the dynamic view until then

  ensureBooksFtsTriggers();
  ensureSearchTitleTokensTable();
  ensureCatalogNameTokens();

  // FTS rebuild after crash can take minutes on large libraries — defer until HTTP is up.
  scheduleBootFtsRecoveryIfNeeded();

  seedDefaultAdmin();
  migrateInpxToSources();
}

export function ensureSearchTitleTokensTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_title_tokens (
      token TEXT PRIMARY KEY,
      freq INTEGER NOT NULL DEFAULT 0
    );
  `);
}

const CATALOG_NAME_TOKENS_META = 'catalog_name_tokens_ready';
const CATALOG_TOKEN_SOURCES = [
  { table: 'authors', nameCol: 'sort_name', tokenTable: 'author_name_tokens', ownerCol: 'author_id' },
  { table: 'series_catalog', nameCol: 'search_name', tokenTable: 'series_name_tokens', ownerCol: 'series_id' }
];
let _catalogNameTokensReady = false;
let _catalogTokenBackfillScheduled = false;

function catalogTokenSplitSql(nameExpr) {
  return `
    WITH RECURSIVE parts(rest, tok, n) AS (
      SELECT TRIM(COALESCE(${nameExpr}, '')) || ' ', '', 0
      UNION ALL
      SELECT substr(rest, instr(rest, ' ') + 1),
             TRIM(substr(rest, 1, instr(rest, ' ') - 1)),
             n + 1
      FROM parts
      WHERE instr(rest, ' ') > 0 AND n < 24
    )
    SELECT tok FROM parts WHERE tok != ''
  `;
}

function installCatalogTokenTriggers(spec) {
  const { table, nameCol, tokenTable, ownerCol } = spec;
  db.exec(`DROP TRIGGER IF EXISTS ${tokenTable}_ai`);
  db.exec(`DROP TRIGGER IF EXISTS ${tokenTable}_au`);
  db.exec(`DROP TRIGGER IF EXISTS ${tokenTable}_ad`);
  db.exec(`
    CREATE TRIGGER ${tokenTable}_ai
    AFTER INSERT ON ${table}
    BEGIN
      INSERT OR IGNORE INTO ${tokenTable}(token, ${ownerCol})
      SELECT tok, NEW.id FROM (${catalogTokenSplitSql(`NEW.${nameCol}`)}) AS split_tok;
    END
  `);
  db.exec(`
    CREATE TRIGGER ${tokenTable}_au
    AFTER UPDATE OF ${nameCol} ON ${table}
    WHEN IFNULL(OLD.${nameCol}, '') != IFNULL(NEW.${nameCol}, '')
    BEGIN
      DELETE FROM ${tokenTable} WHERE ${ownerCol} = OLD.id;
      INSERT OR IGNORE INTO ${tokenTable}(token, ${ownerCol})
      SELECT tok, NEW.id FROM (${catalogTokenSplitSql(`NEW.${nameCol}`)}) AS split_tok;
    END
  `);
  db.exec(`
    CREATE TRIGGER ${tokenTable}_ad
    AFTER DELETE ON ${table}
    BEGIN
      DELETE FROM ${tokenTable} WHERE ${ownerCol} = OLD.id;
    END
  `);
}

/** True once author/series name words are indexed and safe to query. */
export function catalogNameTokensReady() {
  return _catalogNameTokensReady;
}

function scheduleCatalogNameTokenBackfill() {
  if (_catalogTokenBackfillScheduled) return;
  _catalogTokenBackfillScheduled = true;
  console.log('[search] catalog name tokens: backfill started');
  const started = Date.now();
  const cursor = new Map(CATALOG_TOKEN_SOURCES.map((spec) => [spec.tokenTable, 0]));
  const selectStmt = new Map(CATALOG_TOKEN_SOURCES.map((spec) => [
    spec.tokenTable,
    db.prepare(`SELECT id, ${spec.nameCol} AS name FROM ${spec.table} WHERE id > ? ORDER BY id LIMIT 2000`)
  ]));
  const insertStmt = new Map(CATALOG_TOKEN_SOURCES.map((spec) => [
    spec.tokenTable,
    db.prepare(`INSERT OR IGNORE INTO ${spec.tokenTable}(token, ${spec.ownerCol}) VALUES (?, ?)`)
  ]));

  const step = () => {
    let more = false;
    try {
      for (const spec of CATALOG_TOKEN_SOURCES) {
        const rows = selectStmt.get(spec.tokenTable).all(cursor.get(spec.tokenTable));
        if (!rows.length) continue;
        more = true;
        const insert = insertStmt.get(spec.tokenTable);
        db.transaction(() => {
          for (const row of rows) {
            for (const token of String(row.name || '').trim().split(/\s+/)) {
              if (token) insert.run(token, row.id);
            }
          }
        })();
        cursor.set(spec.tokenTable, rows[rows.length - 1].id);
      }
    } catch (err) {
      _catalogTokenBackfillScheduled = false;
      console.warn('[search] catalog name tokens backfill failed:', err.message);
      return;
    }
    if (more) {
      setImmediate(step);
      return;
    }
    setMeta(CATALOG_NAME_TOKENS_META, '1');
    _catalogNameTokensReady = true;
    _catalogTokenBackfillScheduled = false;
    console.log(`[search] catalog name tokens: backfill done in ${Date.now() - started} ms`);
  };
  setImmediate(step);
}

/**
 * Word index for author sort_name and series search_name.
 * Multi-word search reads this instead of LIKE '%token%' over the whole catalog.
 * Existing libraries fill it in the background; until then search keeps the LIKE scan.
 */
function ensureCatalogNameTokens() {
  for (const spec of CATALOG_TOKEN_SOURCES) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${spec.tokenTable} (
        token TEXT NOT NULL,
        ${spec.ownerCol} INTEGER NOT NULL,
        PRIMARY KEY (token, ${spec.ownerCol})
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_${spec.tokenTable}_owner ON ${spec.tokenTable}(${spec.ownerCol});
    `);
    installCatalogTokenTriggers(spec);
  }

  if (getMeta(CATALOG_NAME_TOKENS_META) === '1') {
    _catalogNameTokensReady = true;
    return;
  }
  const pending = CATALOG_TOKEN_SOURCES.some((spec) =>
    Number(db.prepare(`SELECT COUNT(*) AS c FROM ${spec.table}`).get()?.c) > 0
  );
  if (!pending) {
    setMeta(CATALOG_NAME_TOKENS_META, '1');
    _catalogNameTokensReady = true;
    return;
  }
  scheduleCatalogNameTokenBackfill();
}

/** @returns {boolean} */
export function isBootFtsRecoveryPending() {
  return db.prepare(`SELECT value FROM meta WHERE key = 'books_fts_dirty'`).get()?.value === '1';
}

const FTS_HEALTH_TTL_MS = 60_000;
let _ftsHealthCache = { at: 0, status: null };
let _ftsRebuildScheduled = false;

function countBooksFtsDocs() {
  try {
    return Number(db.prepare('SELECT COUNT(*) AS c FROM books_fts_docsize').get()?.c) || 0;
  } catch {
    return 0;
  }
}

/**
 * false — в docsize есть строки, но инвертированный индекс пуст (сборка без значений колонок):
 * MATCH ничего не находит, а счётчик строк выглядит «здоровым».
 */
function booksFtsHasTokens() {
  try {
    return Boolean(db.prepare('SELECT 1 FROM books_fts_idx LIMIT 1').get());
  } catch {
    return true;
  }
}

/** До этого размера восстановление FTS — один синхронный rebuild; больше — поэтапно, без блокировки HTTP. */
const FTS_SYNC_REBUILD_MAX_BOOKS = 50_000;

/**
 * FTS health for admin / search hot path.
 * status: ok | dirty | rebuilding | desynced | empty
 * @param {{ force?: boolean, recover?: boolean }} [opts]
 */
function buildFtsSnapshot(booksCount, ftsDocCount) {
  const dirty = getMeta('books_fts_dirty') === '1';
  const rebuildProgress = getMeta(FTS_REBUILD_PROGRESS_KEY);
  let status = 'ok';
  if (dirty && rebuildProgress) status = 'rebuilding';
  else if (dirty) status = 'dirty';
  else if (booksCount === 0) status = 'empty';
  else if (ftsDocCount === 0 || ftsDocCount < Math.floor(booksCount * 0.5) || !booksFtsHasTokens()) status = 'desynced';
  return {
    status,
    dirty,
    booksCount,
    ftsDocCount,
    rebuilding: status === 'rebuilding' || Boolean(rebuildProgress)
  };
}

/** Above this many book rows the two COUNT(*) of the health check are full scans worth keeping off the event loop. */
const FTS_HEALTH_ASYNC_MIN_ROWID = 100_000;
let _ftsHealthRefreshing = false;
let _ftsHealthAsyncOff = false;

/** Recount on the query worker; an unhealthy result drops the cache so the next caller takes the sync (recovering) path. */
function refreshFtsHealthAsync() {
  if (_ftsHealthRefreshing) return;
  _ftsHealthRefreshing = true;
  Promise.all([
    queryAsync('SELECT COUNT(*) AS c FROM books', [], { mode: 'get' }),
    queryAsync('SELECT COUNT(*) AS c FROM books_fts_docsize', [], { mode: 'get' })
  ]).then(([books, docs]) => {
    const snapshot = buildFtsSnapshot(Number(books?.c) || 0, Number(docs?.c) || 0);
    _ftsHealthCache = snapshot.status === 'ok' || snapshot.status === 'empty'
      ? { at: Date.now(), status: snapshot }
      : { at: 0, status: null };
  }).catch(() => {
    // no worker: back to the exact check on the main connection
    _ftsHealthAsyncOff = true;
    _ftsHealthCache = { at: 0, status: null };
  }).finally(() => {
    _ftsHealthRefreshing = false;
  });
}

export function getBooksFtsStatus({ force = false, recover = false } = {}) {
  const now = Date.now();
  if (!force && _ftsHealthCache.status && now - _ftsHealthCache.at < FTS_HEALTH_TTL_MS) {
    return { ..._ftsHealthCache.status };
  }
  /* A healthy snapshot that expired is served as is while the counts are redone on the query worker: on a large
     catalog they are two full scans (9 s on a cold disk at the first request after boot, ~10 ms warm every minute). */
  if (!force && _ftsHealthCache.status
    && (_ftsHealthCache.status.status === 'ok' || _ftsHealthCache.status.status === 'empty')
    && getMeta('books_fts_dirty') !== '1') {
    refreshFtsHealthAsync();
    return { ..._ftsHealthCache.status };
  }
  /* First call after boot on a large catalog: cheap probes only (both tables have rows, the index has tokens, not
     dirty) → «ok» with the row-id range as a provisional count; the exact counts follow from the worker. */
  if (!force && !_ftsHealthAsyncOff && !_ftsHealthCache.status && getMeta('books_fts_dirty') !== '1') {
    try {
      const maxRowid = Number(db.prepare('SELECT MAX(rowid) AS m FROM books').get()?.m) || 0;
      if (maxRowid >= FTS_HEALTH_ASYNC_MIN_ROWID
        && db.prepare('SELECT 1 FROM books_fts_docsize LIMIT 1').get()
        && booksFtsHasTokens()) {
        const maxDoc = Number(db.prepare('SELECT MAX(id) AS m FROM books_fts_docsize').get()?.m) || 0;
        const provisional = { status: 'ok', dirty: false, booksCount: maxRowid, ftsDocCount: maxDoc, rebuilding: false };
        _ftsHealthCache = { at: 0, status: provisional };
        refreshFtsHealthAsync();
        return { ...provisional };
      }
    } catch { /* fall through to the exact check */ }
  }

  const booksCount = Number(db.prepare('SELECT COUNT(*) AS c FROM books').get()?.c) || 0;
  const ftsDocCount = countBooksFtsDocs();
  const snapshot = buildFtsSnapshot(booksCount, ftsDocCount);
  const { status } = snapshot;
  _ftsHealthCache = { at: now, status: snapshot };

  if (recover && !_ftsRebuildScheduled) {
    if (status === 'desynced') {
      console.warn(
        `[fts] index desynced (books=${booksCount}, fts_docs=${ftsDocCount}) — marking dirty and scheduling rebuild`
      );
      setMeta('books_fts_dirty', '1');
      import('./services/system-events.js').then((m) => {
        m.logSystemEvent('warn', 'database', 'FTS index desynced — recovery scheduled', {
          booksCount,
          ftsDocCount
        });
      }).catch(() => {});
      invalidateBooksFtsHealthCache();
      scheduleBootFtsRecoveryIfNeeded();
      return getBooksFtsStatus({ force: true, recover: false });
    }
    if (status === 'dirty') {
      /* Search hot path: do not wait for next boot — rebuild in background. */
      scheduleBootFtsRecoveryIfNeeded();
    }
  }

  return { ...snapshot };
}

export function invalidateBooksFtsHealthCache() {
  _ftsHealthCache = { at: 0, status: null };
}

/** True when search may use books_fts MATCH (not dirty/desynced/rebuilding). */
export function isBooksFtsUsable() {
  const snap = getBooksFtsStatus({ recover: true });
  return snap.status === 'ok' || snap.status === 'empty';
}

/** Восстановление FTS после сбоя индексации — в фоне, не блокирует открытие порта. */
export function scheduleBootFtsRecoveryIfNeeded() {
  if (!isBootFtsRecoveryPending()) return;
  if (_ftsRebuildScheduled) return;
  _ftsRebuildScheduled = true;
  setImmediate(async () => {
    console.warn('[boot] FTS index marked dirty — rebuilding in background…');
    import('./services/system-events.js').then((m) => {
      m.logSystemEvent('info', 'database', 'FTS boot recovery started');
    }).catch(() => {});
    const t0 = Date.now();
    try {
      const booksCount = Number(db.prepare('SELECT COUNT(*) AS c FROM books').get()?.c) || 0;
      if (booksCount > FTS_SYNC_REBUILD_MAX_BOOKS) await rebuildBooksFtsFromContent();
      else rebuildBooksFtsFromContentSync();
      db.prepare(`INSERT INTO meta(key, value) VALUES('books_fts_dirty', '0') ON CONFLICT(key) DO UPDATE SET value = '0'`).run();
      try { db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY); } catch { /* ignore */ }
      invalidateBooksFtsHealthCache();
      const seconds = Math.round((Date.now() - t0) / 1000);
      console.log(`[boot] FTS index rebuilt in background (${seconds} s)`);
      import('./services/system-events.js').then((m) => {
        m.logSystemEvent('info', 'database', 'FTS boot recovery completed', { seconds });
      }).catch(() => {});
      import('./search-enhance.js').then((m) => {
        try { m.warmupSearchFts(); } catch { /* ignore */ }
      }).catch(() => {});
    } catch (err) {
      console.error('[boot] FTS background rebuild failed:', err.message);
      import('./services/system-events.js').then((m) => {
        m.logSystemEvent('error', 'database', 'FTS boot recovery failed', { error: err.message });
      }).catch(() => {});
    } finally {
      _ftsRebuildScheduled = false;
      invalidateBooksFtsHealthCache();
    }
  });
}

/**
 * Создаёт индексы схемы по одному с уступкой event loop — предотвращает
 * многосекундную блокировку HTTP-сервера при старте на большой БД.
 */
export function ensureSchemaIndexes({ sync = false } = {}) {
  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_book_authors_author_id ON book_authors(author_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_authors_book_id ON book_authors(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_genres_genre_id ON book_genres(genre_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_genres_book_id ON book_genres(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_series_series_id ON book_series(series_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_series_book_id ON book_series(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_books_title_sort ON books(title_sort)',
    'CREATE INDEX IF NOT EXISTS idx_books_title_author_sort ON books(title_sort, author_sort) WHERE deleted = 0',
    'CREATE INDEX IF NOT EXISTS idx_books_author_sort ON books(author_sort)',
    'CREATE INDEX IF NOT EXISTS idx_books_series_sort_series_index ON books(series_sort, series_index)',
    'CREATE INDEX IF NOT EXISTS idx_books_imported_at ON books(imported_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_date_imported_at ON books(date DESC, imported_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_title_search ON books(title_search)',
    'CREATE INDEX IF NOT EXISTS idx_books_authors_search ON books(authors_search)',
    'CREATE INDEX IF NOT EXISTS idx_books_series_search ON books(series_search)',
    'CREATE INDEX IF NOT EXISTS idx_books_genres_search ON books(genres_search)',
    'CREATE INDEX IF NOT EXISTS idx_books_keywords_search ON books(keywords_search)',
    'CREATE INDEX IF NOT EXISTS idx_authors_sort_name ON authors(sort_name)',
    'CREATE INDEX IF NOT EXISTS idx_authors_search_name ON authors(search_name)',
    'CREATE INDEX IF NOT EXISTS idx_series_catalog_sort_name ON series_catalog(sort_name)',
    'CREATE INDEX IF NOT EXISTS idx_series_catalog_search_name ON series_catalog(search_name)',
    'CREATE INDEX IF NOT EXISTS idx_genres_catalog_sort_name ON genres_catalog(sort_name)',
    'CREATE INDEX IF NOT EXISTS idx_genres_catalog_search_name ON genres_catalog(search_name)',
    'CREATE INDEX IF NOT EXISTS idx_reading_history_username_opened ON reading_history(username, last_opened_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_system_events_created_at ON system_events(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_source_id ON books(source_id)',
    'CREATE INDEX IF NOT EXISTS idx_books_lib_id ON books(lib_id) WHERE deleted = 0 AND lib_id IS NOT NULL AND TRIM(lib_id) != \'\'' ,
    'CREATE INDEX IF NOT EXISTS idx_books_deleted ON books(deleted)',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted_source ON books(deleted, source_id)',
    'CREATE INDEX IF NOT EXISTS idx_books_lang ON books(lang)',
    'CREATE INDEX IF NOT EXISTS idx_books_ext ON books(ext)',
    "CREATE INDEX IF NOT EXISTS idx_books_lang_norm ON books(COALESCE(NULLIF(lang, ''), 'unknown'))",
    'CREATE INDEX IF NOT EXISTS idx_books_series_index_title ON books(series_index, title_sort, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_bookmarks_username ON bookmarks(username)',
    'CREATE INDEX IF NOT EXISTS idx_bookmarks_book_id ON bookmarks(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_bookmarks_username_book_id ON bookmarks(username, book_id)',
    'CREATE INDEX IF NOT EXISTS idx_reading_history_book_id ON reading_history(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_reading_history_book_user_open ON reading_history(book_id, username, last_opened_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_reading_history_username_book ON reading_history(username, book_id, last_opened_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_reader_bookmarks_username ON reader_bookmarks(username)',
    'CREATE INDEX IF NOT EXISTS idx_shelf_books_book_id ON shelf_books(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_shelf_books_shelf_id ON shelf_books(shelf_id)',
    'CREATE INDEX IF NOT EXISTS idx_read_books_username ON read_books(username, book_id)',
    'CREATE INDEX IF NOT EXISTS idx_favorite_authors_username ON favorite_authors(username)',
    'CREATE INDEX IF NOT EXISTS idx_favorite_series_username ON favorite_series(username)',
    'CREATE INDEX IF NOT EXISTS idx_shelves_username ON shelves(username)',
    'CREATE INDEX IF NOT EXISTS idx_sources_enabled ON sources(enabled)',
    'CREATE INDEX IF NOT EXISTS idx_dedup_projection_sort_date ON library_dedup_projection(sort_date DESC, book_id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_dedup_projection_title ON library_dedup_projection(title_sort ASC, book_id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_dedup_projection_author_title ON library_dedup_projection(author_sort ASC, title_sort ASC, book_id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_dedup_projection_series ON library_dedup_projection(series_sort ASC, series_index ASC, title_sort ASC, book_id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted_deleted0 ON books(deleted) WHERE deleted = 0',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted_lang ON books(deleted, lang) WHERE deleted = 0',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted_ext ON books(deleted, ext) WHERE deleted = 0',
    'CREATE INDEX IF NOT EXISTS idx_book_details_cache_book_id ON book_details_cache(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_authors_book_count ON authors(book_count DESC)',
    'CREATE INDEX IF NOT EXISTS idx_series_catalog_book_count ON series_catalog(book_count DESC)',
    'CREATE INDEX IF NOT EXISTS idx_genres_catalog_book_count ON genres_catalog(book_count DESC)',
    'CREATE INDEX IF NOT EXISTS idx_book_ratings_book ON book_ratings(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_ratings_user_book ON book_ratings(username, book_id)',
    // Expression indexes для facet-запросов
    "CREATE INDEX IF NOT EXISTS idx_books_recent_sort ON books(COALESCE(NULLIF(date, ''), imported_at) DESC, imported_at DESC, id DESC)",
    // Новинки: MAX/диапазон/сортировка по SUBSTR(date,1,10) — без индекса это три полных скана по ~850 мс
    'CREATE INDEX IF NOT EXISTS idx_books_date10 ON books(SUBSTR(date, 1, 10))',
    // Каталог по названию (сортировка по умолчанию): точное совпадение с ORDER BY resolveSort('title'),
    // иначе каждая страница листания = сортировка всех книг в TEMP B-TREE
    'CREATE INDEX IF NOT EXISTS idx_books_title_nocase_id ON books(title_sort ASC, title COLLATE NOCASE ASC, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_author_title_id ON books(author_sort ASC, title_sort ASC, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_series_full ON books(series_sort ASC, series_index ASC, title_sort ASC, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_rating ON books(lib_rate DESC, title_sort ASC, id DESC)',
    // Критические индексы для facet-запросов
    'CREATE INDEX IF NOT EXISTS idx_authors_name ON authors(name)',
    'CREATE INDEX IF NOT EXISTS idx_series_catalog_name ON series_catalog(name)',
    'CREATE INDEX IF NOT EXISTS idx_genres_catalog_name ON genres_catalog(name)',
    'CREATE INDEX IF NOT EXISTS idx_flibusta_author_shard_key ON flibusta_author_shard(author_key COLLATE NOCASE)',
  ];

  let i = 0;
  let created = 0;
  const indexCountBefore = () =>
    db.prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index'`).get()?.c ?? 0;
  let beforeCount = indexCountBefore();

  const createOne = () => {
    try {
      db.exec(indexes[i]);
      const afterCount = indexCountBefore();
      if (afterCount > beforeCount) {
        created += afterCount - beforeCount;
        beforeCount = afterCount;
      }
    } catch (err) {
      console.warn('[boot] skip index:', err.message);
    }
    i += 1;
  };

  if (sync) {
    while (i < indexes.length) createOne();
    return;
  }

  function step() {
    if (i >= indexes.length) {
      // CREATE INDEX IF NOT EXISTS is cheap when present; ANALYZE on a multi‑GB DB is not.
      // Only ANALYZE when this boot actually added indexes.
      if (created > 0) {
        console.log(`[boot] Создано индексов: ${created} — запускаем ANALYZE в фоне…`);
        analyzeDatabaseYielding()
          .then(() => console.log('[boot] ANALYZE завершён после создания индексов.'))
          .catch((err) => console.warn('[boot] ANALYZE после индексов не удался:', err.message));
      } else if (booksIndexStatsMissing()) {
        console.log('[boot] Нет статистики индексов books — ANALYZE по индексам в фоне…');
        analyzeBooksIndexesYielding()
          .catch((err) => console.warn('[boot] ANALYZE индексов books не удался:', err.message));
      }
      return;
    }
    createOne();
    setImmediate(step);
  }
  step();
}

// --- Sources CRUD ---

let _stmtGetSources = null;
export function getSources() {
  _stmtGetSources ??= db.prepare(`
    SELECT id, name, type, path, enabled, last_indexed_at AS lastIndexedAt,
           book_count AS bookCount, created_at AS createdAt,
           flibusta_sidecar AS flibustaSidecar, fast_scan AS fastScan, calibre_tags AS calibreTags,
           folder_series AS folderSeries
    FROM sources
    ORDER BY created_at ASC
  `);
  return _stmtGetSources.all();
}

let _stmtGetEnabledSources = null;
export function getEnabledSources() {
  _stmtGetEnabledSources ??= db.prepare(`
    SELECT id, name, type, path, enabled, last_indexed_at AS lastIndexedAt,
           book_count AS bookCount, created_at AS createdAt,
           flibusta_sidecar AS flibustaSidecar, fast_scan AS fastScan, calibre_tags AS calibreTags,
           folder_series AS folderSeries
    FROM sources
    WHERE enabled = 1
    ORDER BY created_at ASC
  `);
  return _stmtGetEnabledSources.all();
}

let _stmtGetSourceById = null;
export function getSourceById(id) {
  _stmtGetSourceById ??= db.prepare(`
    SELECT id, name, type, path, enabled, last_indexed_at AS lastIndexedAt,
           book_count AS bookCount, created_at AS createdAt,
           flibusta_sidecar AS flibustaSidecar, fast_scan AS fastScan, calibre_tags AS calibreTags,
           folder_series AS folderSeries
    FROM sources
    WHERE id = ?
  `);
  return _stmtGetSourceById.get(id) || null;
}

let _stmtGetSourceByPath = null;
export function getSourceByPath(sourcePath) {
  _stmtGetSourceByPath ??= db.prepare(`
    SELECT id, name, type, path, enabled, last_indexed_at AS lastIndexedAt,
           book_count AS bookCount, created_at AS createdAt,
           flibusta_sidecar AS flibustaSidecar, fast_scan AS fastScan, calibre_tags AS calibreTags,
           folder_series AS folderSeries
    FROM sources
    WHERE path = ?
  `);
  return _stmtGetSourceByPath.get(sourcePath) || null;
}

let _stmtAddSource = null;
export const SOURCE_TYPES = new Set(['inpx', 'folder', 'calibre']);
export const CALIBRE_TAG_MODES = new Set(['genres', 'keywords', 'ignore']);

export function normalizeCalibreTagsMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return CALIBRE_TAG_MODES.has(mode) ? mode : 'genres';
}

export function addSource({ name, type, path: sourcePath, fastScan = false, calibreTags = 'genres', folderSeries = false }) {
  const trimmedName = String(name || '').trim();
  const trimmedPath = String(sourcePath || '').trim();
  const normalizedType = SOURCE_TYPES.has(type) ? type : 'folder';
  if (!trimmedName) throw new Error('Название источника не указано');
  if (!trimmedPath) throw new Error('Путь к источнику не указан');
  const existing = getSourceByPath(trimmedPath);
  if (existing) throw new Error('Источник с таким путём уже существует');
  _stmtAddSource ??= db.prepare(`
    INSERT INTO sources(name, type, path, fast_scan, calibre_tags, folder_series) VALUES(?, ?, ?, ?, ?, ?)
  `);
  // fast_scan и folder_series имеют смысл только для папок (INPX и Calibre берут серию из своего индекса).
  const fastScanValue = normalizedType === 'folder' && fastScan ? 1 : 0;
  const folderSeriesValue = normalizedType === 'folder' && folderSeries ? 1 : 0;
  const result = _stmtAddSource.run(trimmedName, normalizedType, trimmedPath, fastScanValue, normalizeCalibreTagsMode(calibreTags), folderSeriesValue);
  return getSourceById(result.lastInsertRowid);
}

/**
 * Папочный источник → библиотека Calibre (в папке есть metadata.db). Только меняет тип и ставит метку
 * `calibre_convert_<id>`: следующий проход индексатора Calibre будет полным и перенесёт пользовательские
 * данные со старых id (sha256 пути) на книги Calibre по file_name + ext (см. calibre-indexer.js).
 */
export function convertFolderSourceToCalibre(id) {
  const sid = Number(id);
  const source = getSourceById(sid);
  if (!source) throw new Error('Источник не найден');
  if (source.type !== 'folder') throw new Error('Перевести в Calibre можно только папочный источник');
  db.transaction(() => {
    db.prepare(`UPDATE sources SET type = 'calibre', fast_scan = 0 WHERE id = ?`).run(sid);
    db.prepare('DELETE FROM calibre_book_state WHERE source_id = ?').run(sid);
    db.prepare('DELETE FROM meta WHERE key IN (?, ?)').run(`folder_index_${sid}`, `calibre_db_fp_${sid}`);
    db.prepare(`
      INSERT INTO meta(key, value) VALUES(?, '1')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(`calibre_convert_${sid}`);
  })();
  return getSourceById(sid);
}

export function updateSource(id, { name, enabled, path: sourcePath, calibreTags, folderSeries }) {
  const parts = [];
  const params = [];
  if (folderSeries !== undefined) {
    const value = folderSeries ? 1 : 0;
    const current = getSourceById(id);
    if (current?.type === 'folder' && Number(current.folderSeries || 0) !== value) {
      parts.push('folder_series = ?');
      params.push(value);
      // Серия лежит в строках книг: следующий инкрементальный проход перечитает все файлы источника
      // (id книги = sha256 пути, так что пользовательские данные остаются на месте).
      db.prepare('DELETE FROM meta WHERE key = ?').run(`folder_index_${Number(id)}`);
    }
  }
  if (calibreTags !== undefined) {
    const mode = normalizeCalibreTagsMode(calibreTags);
    const current = getSourceById(id);
    if (current?.type === 'calibre' && current.calibreTags !== mode) {
      parts.push('calibre_tags = ?');
      params.push(mode);
      // Теги лежат в строках книг: следующий инкрементальный проход перечитает все книги
      // (сбрасываем и отпечаток metadata.db — иначе неизменённая библиотека пропускается целиком).
      db.prepare('DELETE FROM calibre_book_state WHERE source_id = ?').run(Number(id));
      db.prepare('DELETE FROM meta WHERE key = ?').run(`calibre_db_fp_${Number(id)}`);
    }
  }
  if (name !== undefined) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('Название источника не указано');
    parts.push('name = ?');
    params.push(trimmed);
  }
  if (enabled !== undefined) {
    parts.push('enabled = ?');
    params.push(enabled ? 1 : 0);
  }
  if (sourcePath !== undefined) {
    const trimmed = String(sourcePath || '').trim();
    if (!trimmed) throw new Error('Путь к источнику не указан');
    const existing = getSourceByPath(trimmed);
    if (existing && existing.id !== id) throw new Error('Источник с таким путём уже существует');
    parts.push('path = ?');
    params.push(trimmed);
  }
  if (!parts.length) return getSourceById(id);
  params.push(id);
  db.prepare(`UPDATE sources SET ${parts.join(', ')} WHERE id = ?`).run(...params);
  return getSourceById(id);
}

/**
 * Удаляет orphan-записи из authors, series_catalog, genres_catalog —
 * записи, на которые больше ни одна книга не ссылается через junction-таблицы.
 */
async function cleanupOrphanedCatalogs() {
  db.transaction(() => {
    db.exec(`DELETE FROM authors WHERE NOT EXISTS (SELECT 1 FROM book_authors WHERE author_id = authors.id)`);
    db.exec(`DELETE FROM series_catalog WHERE NOT EXISTS (SELECT 1 FROM book_series WHERE series_id = series_catalog.id)`);
    db.exec(`DELETE FROM genres_catalog WHERE NOT EXISTS (SELECT 1 FROM book_genres WHERE genre_id = genres_catalog.id)`);
  })();
  await new Promise(r => setImmediate(r));  // Single yield after all cleanup
}

/**
 * Пользовательские данные по книгам (ключ — books.id). При удалении источника они сохраняются
 * как «осиротевшие» строки (UI их не показывает — запросы джойнятся с active_books), а id книг
 * зависят от source.id, поэтому рядом пишем отпечаток книги и перепривязываем после индексации.
 */
const USER_BOOK_TABLES = [
  'bookmarks', 'read_books', 'book_ratings', 'reading_history', 'shelf_books',
  'reading_positions', 'reader_bookmarks', 'reader_book_revisions', 'reader_annotations',
  'want_to_read', 'user_downloads'
];

db.exec(`
  CREATE TABLE IF NOT EXISTS detached_book_refs (
    old_book_id TEXT PRIMARY KEY,
    lib_id TEXT NOT NULL DEFAULT '',
    archive_name TEXT NOT NULL DEFAULT '',
    file_name TEXT NOT NULL DEFAULT '',
    ext TEXT NOT NULL DEFAULT '',
    detached_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_detached_book_refs_match
    ON detached_book_refs(lib_id, archive_name, file_name, ext);
`);
// source_id NULL — ссылка от удаления источника / полной переиндексации (ждёт повторной индексации);
// source_id задан — файл папочного источника пропал при инкрементальной индексации: size + title_key
// переживают переименование/перенос файла (id книги = sha256 пути), см. reattachMovedFolderUserData.
{
  const names = new Set(db.prepare('PRAGMA table_info(detached_book_refs)').all().map((c) => c.name));
  if (!names.has('source_id')) db.exec('ALTER TABLE detached_book_refs ADD COLUMN source_id INTEGER');
  if (!names.has('size')) db.exec('ALTER TABLE detached_book_refs ADD COLUMN size INTEGER NOT NULL DEFAULT 0');
  if (!names.has('title_key')) db.exec("ALTER TABLE detached_book_refs ADD COLUMN title_key TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_detached_book_refs_source ON detached_book_refs(source_id) WHERE source_id IS NOT NULL');
}

// Calibre-источник: отпечаток книги metadata.db на момент индексации (инкрементальный проход сравнивает
// last_modified + список форматов); book_id = sha256(source:calibre:uuid) — книга нашего каталога.
db.exec(`
  CREATE TABLE IF NOT EXISTS calibre_book_state (
    source_id INTEGER NOT NULL,
    calibre_id INTEGER NOT NULL,
    book_id TEXT NOT NULL,
    uuid TEXT NOT NULL,
    last_modified TEXT NOT NULL,
    formats TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (source_id, calibre_id)
  );
  CREATE INDEX IF NOT EXISTS idx_calibre_book_state_book ON calibre_book_state(book_id);
`);
// Дополнительные файлы книги (Calibre: все форматы, кроме основного из books.ext/file_name) — отдаются
// как есть при скачивании / OPDS / отправке на ридер. Чистится вместе с книгой и источником.
db.exec(`
  CREATE TABLE IF NOT EXISTS book_files (
    book_id TEXT NOT NULL,
    ext TEXT NOT NULL,
    file_name TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (book_id, ext)
  ) WITHOUT ROWID;
`);

const isAllSources = (sourceId) => sourceId == null || sourceId === '';

/**
 * Запоминает отпечаток книг источника (null/'' — всех книг), на которые есть пользовательские данные.
 * Вызывать до удаления книг.
 */
export function stashUserDataRefsForSource(sourceId) {
  const all = isAllSources(sourceId);
  const sid = Number(sourceId);
  if (!all && !Number.isFinite(sid)) return 0;
  let added = 0;
  db.transaction(() => {
    for (const table of USER_BOOK_TABLES) {
      const stmt = db.prepare(`
        INSERT OR IGNORE INTO detached_book_refs(old_book_id, lib_id, archive_name, file_name, ext)
        SELECT b.id, COALESCE(b.lib_id, ''), COALESCE(b.archive_name, ''), COALESCE(b.file_name, ''), COALESCE(b.ext, '')
        FROM books b
        WHERE ${all ? '1' : 'b.source_id = ?'} AND b.id IN (SELECT DISTINCT book_id FROM ${table})
      `);
      added += (all ? stmt.run() : stmt.run(sid)).changes;
    }
  })();
  return added;
}

/**
 * Удаляет книги без каскада ON DELETE CASCADE на пользовательские таблицы. PRAGMA foreign_keys
 * не меняется внутри транзакции, поэтому fn (обычно db.transaction(...)()) должна быть синхронной
 * и без yield — FK возвращается в ON сразу после неё.
 */
export function runWithForeignKeysOff(fn) {
  db.pragma('foreign_keys = OFF');
  try {
    return fn();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

/**
 * Переносит пользовательские данные со старых id книг удалённого источника на заново
 * проиндексированные книги источника sourceId (совпадение lib_id + archive + file + ext).
 * Нет совпадений — запись остаётся до следующей индексации.
 */
export function reattachDetachedUserData(sourceId) {
  const all = isAllSources(sourceId);
  const sid = Number(sourceId);
  if (!all && !Number.isFinite(sid)) return 0;
  if (!db.prepare('SELECT 1 FROM detached_book_refs LIMIT 1').get()) return 0;

  const matchStmt = db.prepare(`
    SELECT d.old_book_id AS oldId, MIN(b.id) AS newId
    FROM books b
    CROSS JOIN detached_book_refs d
      ON d.lib_id = COALESCE(b.lib_id, '')
     AND d.archive_name = COALESCE(b.archive_name, '')
     AND d.file_name = COALESCE(b.file_name, '')
     AND d.ext = COALESCE(b.ext, '')
     AND (d.source_id IS NULL OR d.source_id = b.source_id)
    WHERE ${all ? '1' : 'b.source_id = ?'}
    GROUP BY d.old_book_id
  `);
  const found = all ? matchStmt.all() : matchStmt.all(sid);
  // Calibre: путь и формат книги меняются в Calibre (правка названия, новый основной формат), uuid — нет.
  // lib_id = calibre:<uuid> уникален, поэтому совпадения по нему одного достаточно.
  const calibreStmt = db.prepare(`
    SELECT d.old_book_id AS oldId, MIN(b.id) AS newId
    FROM detached_book_refs d
    JOIN books b ON b.lib_id = d.lib_id AND b.deleted = 0
     AND (d.source_id IS NULL OR d.source_id = b.source_id)
    WHERE d.lib_id LIKE 'calibre:%' AND ${all ? '1' : 'b.source_id = ?'}
    GROUP BY d.old_book_id
  `);
  const seen = new Set(found.map((m) => m.oldId));
  const matches = [...found, ...(all ? calibreStmt.all() : calibreStmt.all(sid)).filter((m) => !seen.has(m.oldId))];
  if (!matches.length) return 0;

  const dropRef = db.prepare('DELETE FROM detached_book_refs WHERE old_book_id = ?');
  db.transaction(() => {
    for (const { oldId, newId } of matches) {
      if (oldId !== newId) moveUserBookRows(oldId, newId);
      dropRef.run(oldId);
    }
  })();
  console.log(`[db] reattached user data for ${matches.length} book(s) of source ${all ? 'ALL' : sid}`);
  return matches.length;
}

/**
 * Переносит пользовательские данные по явным парам [oldId, newId] и снимает их отпечатки
 * (перевод папочного источника в Calibre: старый id = sha256 пути, новый — из uuid Calibre).
 * Пары с одним newId обрабатываются по порядку: при конфликте (одна позиция на книгу) остаётся первая.
 */
export function moveUserDataToBooks(pairs) {
  if (!pairs?.length) return 0;
  const dropRef = db.prepare('DELETE FROM detached_book_refs WHERE old_book_id = ?');
  db.transaction(() => {
    for (const [oldId, newId] of pairs) {
      if (oldId !== newId) moveUserBookRows(oldId, newId);
      dropRef.run(oldId);
    }
  })();
  return pairs.length;
}

function moveUserBookRows(oldId, newId) {
  for (const table of USER_BOOK_TABLES) {
    // OR IGNORE: у пользователя уже может быть запись по новой книге — она приоритетнее.
    db.prepare(`UPDATE OR IGNORE ${table} SET book_id = ? WHERE book_id = ?`).run(newId, oldId);
    db.prepare(`DELETE FROM ${table} WHERE book_id = ?`).run(oldId);
  }
}

/** Сколько ждёт «переезда» книга, пропавшая при инкрементальной индексации папки; потом её данные удаляются. */
const MOVED_BOOK_REF_TTL_DAYS = 30;
const TITLE_KEY_SQL = "lower(trim(COALESCE(b.title, ''))) || char(31) || lower(trim(COALESCE(b.authors, '')))";
const EMPTY_TITLE_KEY = String.fromCharCode(31);
let stashMovedRefStmt = null;

/**
 * Инкрементальная индексация папки: файл пропал (удалён, переименован или перенесён). Если по книге есть
 * пользовательские данные — запоминает отпечаток, переживающий перенос (size + ext + title/authors + имя файла),
 * и возвращает true. Вызывать до удаления книги; удалять — без FK-каскада (runWithForeignKeysOff).
 */
export function stashMovedFolderBookRef(bookId, sourceId) {
  // Лениво: books и reader_* создаются позже загрузки модуля.
  stashMovedRefStmt ||= db.prepare(`
    INSERT OR IGNORE INTO detached_book_refs(old_book_id, lib_id, archive_name, file_name, ext, source_id, size, title_key)
    SELECT b.id, COALESCE(b.lib_id, ''), COALESCE(b.archive_name, ''), COALESCE(b.file_name, ''), COALESCE(b.ext, ''),
           b.source_id, COALESCE(b.size, 0), ${TITLE_KEY_SQL}
    FROM books b
    WHERE b.id = ? AND b.source_id = ?
      AND (${USER_BOOK_TABLES.map((t) => `EXISTS (SELECT 1 FROM ${t} WHERE book_id = b.id)`).join(' OR ')})
  `);
  return stashMovedRefStmt.run(bookId, Number(sourceId)).changes > 0;
}

export function hasMovedFolderBookRefs(sourceId) {
  return !!db.prepare('SELECT 1 FROM detached_book_refs WHERE source_id = ? LIMIT 1').get(Number(sourceId));
}

const fileBaseName = (fileName) => String(fileName || '').split('/').pop().toLowerCase();

/**
 * Переносит пользовательские данные пропавших файлов источника на книги, появившиеся в этом проходе
 * (newBookIds). Ступени от точной к грубой: size+ext+title/authors → size+ext+имя файла → size+ext.
 * Пара принимается, только если отпечаток однозначен с обеих сторон (одна старая книга и одна новая) —
 * не угадываем, ссылка ждёт следующего прохода. Для файла в zip/7z size — размер контейнера (общий
 * у всех его книг), поэтому ступень «только size+ext» — лишь для отдельных файлов.
 * Ссылки старше MOVED_BOOK_REF_TTL_DAYS — файл удалён насовсем: данные удаляются (отложенный каскад).
 */
export function reattachMovedFolderUserData(sourceId, newBookIds = []) {
  const sid = Number(sourceId);
  if (!Number.isFinite(sid)) return 0;
  const refs = db.prepare(`
    SELECT old_book_id AS id, archive_name AS archiveName, file_name AS fileName, ext, size, title_key AS titleKey
    FROM detached_book_refs WHERE source_id = ?
  `).all(sid);
  let moved = 0;
  if (refs.length && newBookIds.length) {
    const refIds = new Set(refs.map((r) => r.id));
    let restCands = [];
    const CHUNK = 500;
    for (let i = 0; i < newBookIds.length; i += CHUNK) {
      const slice = newBookIds.slice(i, i + CHUNK);
      const rows = db.prepare(`
        SELECT b.id, COALESCE(b.archive_name, '') AS archiveName, COALESCE(b.file_name, '') AS fileName,
               COALESCE(b.ext, '') AS ext, COALESCE(b.size, 0) AS size, ${TITLE_KEY_SQL} AS titleKey
        FROM books b WHERE b.source_id = ? AND b.id IN (${slice.map(() => '?').join(',')})
      `).all(sid, ...slice);
      for (const row of rows) if (!refIds.has(row.id)) restCands.push(row);
    }
    const tiers = [
      (r) => (r.size > 0 && r.titleKey !== EMPTY_TITLE_KEY ? `${r.size}|${r.ext}|t|${r.titleKey}` : null),
      (r) => (r.size > 0 && fileBaseName(r.fileName) ? `${r.size}|${r.ext}|n|${fileBaseName(r.fileName)}` : null),
      (r) => (r.size > 0 && !r.archiveName ? `${r.size}|${r.ext}` : null)
    ];
    const groupBy = (items, keyOf) => {
      const map = new Map();
      for (const item of items) {
        const key = keyOf(item);
        if (key == null) continue;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(item);
      }
      return map;
    };
    let restRefs = refs;
    const pairs = [];
    for (const keyOf of tiers) {
      if (!restRefs.length || !restCands.length) break;
      const candsByKey = groupBy(restCands, keyOf);
      const used = new Set();
      for (const [key, rs] of groupBy(restRefs, keyOf)) {
        const cs = candsByKey.get(key);
        if (rs.length !== 1 || cs?.length !== 1) continue;
        pairs.push([rs[0].id, cs[0].id]);
        used.add(rs[0].id).add(cs[0].id);
      }
      restRefs = restRefs.filter((r) => !used.has(r.id));
      restCands = restCands.filter((c) => !used.has(c.id));
    }
    if (pairs.length) {
      const dropRef = db.prepare('DELETE FROM detached_book_refs WHERE old_book_id = ?');
      db.transaction(() => {
        for (const [oldId, newId] of pairs) {
          moveUserBookRows(oldId, newId);
          dropRef.run(oldId);
        }
      })();
      moved = pairs.length;
      console.log(`[db] moved/renamed files: reattached user data for ${moved} book(s) of source ${sid}`);
    }
  }

  const expired = db.prepare(`
    SELECT old_book_id AS id FROM detached_book_refs
    WHERE source_id = ? AND detached_at < datetime('now', ?)
  `).all(sid, `-${MOVED_BOOK_REF_TTL_DAYS} days`);
  if (expired.length) {
    const bookExists = db.prepare('SELECT 1 FROM books WHERE id = ?');
    const dropRef = db.prepare('DELETE FROM detached_book_refs WHERE old_book_id = ?');
    db.transaction(() => {
      for (const { id } of expired) {
        if (!bookExists.get(id)) {
          for (const table of USER_BOOK_TABLES) db.prepare(`DELETE FROM ${table} WHERE book_id = ?`).run(id);
        }
        dropRef.run(id);
      }
    })();
  }
  return moved;
}

export async function deleteSourceProgressive(
  id,
  {
    onProgress = null,
    deleteSourceRow = true
  } = {}
) {
  // Wait for post-index maintenance (ANALYZE) to finish before modifying the DB
  try {
    const { waitForPostIndexMaintenance } = await import('./server.js');
    await waitForPostIndexMaintenance(60_000);
  } catch { /* server.js not available in worker context */ }

  const sid = Number(id);
  if (!Number.isFinite(sid)) {
    throw new Error('Некорректный id источника');
  }

  beginExclusiveOperation('deleting');
  let fastSqliteEntered = false;
  try {
    beginFastSqliteImport();
    fastSqliteEntered = true;
    onProgress?.({ deleted: 0, total: 0, stage: 'prepare' });

    const total = db.prepare('SELECT COUNT(*) AS c FROM books WHERE source_id = ?').get(sid)?.c ?? 0;

    // Cleanup tables without FK CASCADE before deleting books.
    onProgress?.({ deleted: 0, total, stage: 'cleanup' });
    db.prepare('DELETE FROM flibusta_author_shard WHERE source_id = ?').run(sid);
    db.prepare('DELETE FROM book_reviews WHERE source_id = ?').run(sid);
    db.prepare('DELETE FROM calibre_book_state WHERE source_id = ?').run(sid);
    db.prepare('DELETE FROM book_files WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    db.prepare('DELETE FROM book_details_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    // Пользовательские данные (позиции, закладки, «прочитано» и т.д.) не удаляем:
    // запоминаем отпечаток книг и перепривязываем после повторной индексации.
    stashUserDataRefsForSource(sid);
    await new Promise(r => setImmediate(r));

    // Bulk-путь (сброс 46 индексов + полная пересборка FTS по всей БД) окупается только когда удаляется заметная
    // доля библиотеки. Для 100 книг из 700 тысяч это минуты ради секунд: там обычный DELETE, триггер books_ad
    // чистит FTS построчно.
    const libraryRows = db.prepare('SELECT MAX(rowid) AS n FROM books').get()?.n ?? 0;
    const bulkDelete = resolveIndexImportMode({ incremental: true, toProcess: total, total: libraryRows }).incrementalBulk;
    console.log(`[db] delete source ${sid}: ${total}/${libraryRows} books, bulk=${bulkDelete}`);

    // Drop books indexes and FTS triggers for fast bulk DELETE.
    if (bulkDelete) {
      setMeta('books_fts_dirty', '1');
      invalidateBooksFtsHealthCache();
      dropBooksFtsTriggers();
      dropBooksTableIndexes();
    }
    let deleted = 0;
    try {
      // FK OFF только на время синхронной транзакции (без yield): иначе ON DELETE CASCADE
      // по books сотрёт закладки/«прочитано»/оценки/полки пользователей.
      db.pragma('foreign_keys = OFF');
      try {
        db.transaction(() => {
          db.prepare('DELETE FROM book_authors WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
          db.prepare('DELETE FROM book_series  WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
          db.prepare('DELETE FROM book_genres  WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
          // A cover may finish processing during the yield above. Delete its derived row with the book.
          if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cover_tones'`).get()) {
            db.prepare('DELETE FROM cover_tones WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
          }
          deleted = db.prepare('DELETE FROM books WHERE source_id = ?').run(sid).changes;
        })();
      } finally {
        db.pragma('foreign_keys = ON');
      }
      onProgress?.({ deleted, total, stage: 'books' });
    } finally {
      if (bulkDelete) {
        await ensureBooksTableIndexes();
      }
    }

    // Rebuild FTS once instead of per-row deletes.
    if (bulkDelete) try {
      await rebuildBooksFtsFromContent({
        onProgress: (p) => onProgress?.({
          deleted,
          total,
          stage: 'fts',
          ftsDone: p.done,
          ftsTotal: p.total
        })
      });
      ensureBooksFtsTriggers();
      setMeta('books_fts_dirty', '0');
      invalidateBooksFtsHealthCache();
    } catch (err) {
      console.warn('[db] FTS rebuild after source delete failed:', err.message);
      setMeta('books_fts_dirty', '1');
      invalidateBooksFtsHealthCache();
    }

    const sourceDeleted = deleteSourceRow
      ? db.prepare('DELETE FROM sources WHERE id = ?').run(sid).changes
      : 0;

    onProgress?.({ deleted, total, stage: 'catalogs' });
    try { await cleanupOrphanedCatalogs(); } catch {}
    await new Promise(r => setImmediate(r));
    /* book_count авторов/серий/жанров иначе остаётся с учётом удалённых книг (после удаления
       дублирующего источника счётчики были ровно вдвое больше реальных). */
    try {
      await refreshCatalogBookCounts();
    } catch (err) {
      console.warn('[db] catalog recount after source delete failed:', err.message);
    }

    // Reclaim disk space after mass deletion.
    onProgress?.({ deleted, total, stage: 'vacuum' });
    try {
      db.pragma('mmap_size = 0');
      const freed = db.pragma('freelist_count', { simple: true });
      if (freed > 0) {
        const CHUNK = 4000;
        let left = Number(freed) || 0;
        while (left > 0) {
          const n = Math.min(CHUNK, left);
          db.pragma(`incremental_vacuum(${n})`);
          left -= n;
          await new Promise((r) => setImmediate(r));
        }
        console.log(`[db] incremental_vacuum released ${freed} pages after source delete`);
      } else {
        console.log('[db] no free pages to reclaim after source delete');
      }
      /* TRUNCATE/RESTART ждут читателей HTTP и на минуты блокируют все страницы.
         Здесь только PASSIVE; усечение WAL — в idle-планировщике. */
      try {
        db.pragma('wal_checkpoint(PASSIVE)');
        console.log('[db] WAL checkpoint PASSIVE after source delete');
      } catch (err) {
        console.warn(`[db] WAL checkpoint PASSIVE failed: ${err.message}`);
      }
      const lastCkpt = db.pragma('wal_checkpoint(PASSIVE)')[0] || {};
      if (lastCkpt.busy === 0) {
        db.pragma(`mmap_size = ${_mmapSize}`);
      } else {
        console.warn(`[db] skipping mmap re-enable: ${lastCkpt.busy} busy pages remain after checkpoint`);
      }
      tryIdleWalTruncate();
    } catch (vacErr) {
      console.warn('[db] incremental_vacuum after source delete failed:', vacErr.message);
      try {
        const recoverCkpt = db.pragma('wal_checkpoint(PASSIVE)')[0] || {};
        if (recoverCkpt.busy === 0) {
          db.pragma(`mmap_size = ${_mmapSize}`);
        } else {
          console.warn(`[db] skipping mmap re-enable in recovery: ${recoverCkpt.busy} busy pages remain`);
        }
      } catch {}
    }

    onProgress?.({ deleted, total, stage: 'done' });
    return { sourceDeleted, deletedBooks: deleted, totalBooks: total };
  } catch (err) {
    const m = String(err?.message || err);
    if (/database disk image is malformed|SQLITE_CORRUPT|malformed/i.test(m)) {
      const hint =
        ' Остановите сервер, сохраните копию data/library.db, проверьте: sqlite3 library.db "PRAGMA integrity_check;"';
      throw new Error(`database disk image is malformed${hint}`);
    }
    throw err;
  } finally {
    if (fastSqliteEntered) endFastSqliteImport();
    endExclusiveOperation('deleting');
  }
}

export function detachSource(id) {
  const sid = Number(id);
  if (!Number.isFinite(sid)) {
    throw new Error('Некорректный id источника');
  }
  return db.prepare('DELETE FROM sources WHERE id = ?').run(sid).changes;
}

/**
 * Аварийное удаление: сначала пытаемся удалить книги-сироты, затем удаляем строку источника.
 * Если удаление книг не удаётся (повреждённый FTS/индексы) — удаляем только строку источника.
 * Книги-сироты скрыты через active_books (view проверяет существование источника).
 */
export function forceDetachSourceRowUnsafe(id) {
  const sid = Number(id);
  if (!Number.isFinite(sid)) {
    throw new Error('Некорректный id источника');
  }

  try {
    try { stashUserDataRefsForSource(sid); } catch { /* best-effort */ }
    try { db.prepare('DELETE FROM calibre_book_state WHERE source_id = ?').run(sid); } catch { /* best-effort */ }
    try { db.prepare('DELETE FROM book_files WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid); } catch { /* best-effort */ }

    dropBooksFtsTriggers();
    try {
      db.pragma('foreign_keys = OFF'); // не каскадить удаление пользовательских данных
      db.prepare('DELETE FROM books WHERE source_id = ?').run(sid);
    } catch {
      // книги останутся сиротами, но будут скрыты через active_books
    } finally {
      db.pragma('foreign_keys = ON');
      ensureBooksFtsTriggers();
    }

    try { cleanupOrphanedCatalogs().catch(() => {}); } catch {}
  } catch {
    // при любой ошибке всё равно удаляем строку источника
  }

  const fkPrev = db.pragma('foreign_keys', { simple: true });
  try {
    db.pragma('foreign_keys = OFF');
    const result = db.prepare('DELETE FROM sources WHERE id = ?').run(sid).changes;
    try { rebuildBooksFtsFromContentSync(); } catch {}
    return result;
  } finally {
    db.pragma(`foreign_keys = ${Number(fkPrev) ? 'ON' : 'OFF'}`);
  }
}

export function updateSourceBookCount(id) {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM books WHERE source_id = ?').get(id)?.cnt || 0;
  db.prepare('UPDATE sources SET book_count = ? WHERE id = ?').run(count, id);
  return count;
}

export function updateSourceIndexedAt(id) {
  db.prepare('UPDATE sources SET last_indexed_at = ? WHERE id = ?').run(new Date().toISOString(), id);
}

export function updateSourceFlibustaSidecar(id, enabled) {
  db.prepare('UPDATE sources SET flibusta_sidecar = ? WHERE id = ?').run(enabled ? 1 : 0, id);
}

/** Запись отзыва: legacy body и/или указатель на 7z (как в FLibrary). */
export function getBookReviewRecord(bookId) {
  return db.prepare(`
    SELECT body, review_shard, entry_key FROM book_reviews WHERE book_id = ?
  `).get(bookId);
}

/** Указатель на etc/reviews (заполняется при индексации sidecar). Legacy body не затираем. */
export function upsertBookReviewPointer(bookId, sourceId, reviewShard, entryKey) {
  db.prepare(`
    INSERT INTO book_reviews (book_id, source_id, body, review_shard, entry_key, updated_at)
    VALUES (?, ?, NULL, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(book_id) DO UPDATE SET
      source_id = excluded.source_id,
      review_shard = excluded.review_shard,
      entry_key = excluded.entry_key,
      body = COALESCE(book_reviews.body, excluded.body),
      updated_at = CURRENT_TIMESTAMP
  `).run(bookId, sourceId, reviewShard, entryKey);
}

/** Батчи, иначе одна транзакция на сотни тысяч строк блокирует БД и «подвешивает» HTTP на минуты. */
const SIDEcar_INDEX_DB_BATCH = 4000;

/** Книги источника для построения указателей на отзывы (листинг архивов, без тел JSON). */
export function getBookRowsForReviewPointerBuild(sourceId) {
  return db
    .prepare(
      `
    SELECT id, archive_name AS archiveName, file_name AS fileName
    FROM books
    WHERE source_id = ? AND deleted = 0
      AND archive_name IS NOT NULL AND TRIM(archive_name) != ''
      AND file_name IS NOT NULL AND TRIM(file_name) != ''
  `
    )
    .all(sourceId);
}

/**
 * @param {number} sourceId
 * @param {{ bookId: string, reviewShard: string, entryKey: string }[]} rows
 */
export async function replaceBookReviewPointersForSource(sourceId, rows) {
  const delPointersOnly = db.prepare(`
    DELETE FROM book_reviews
    WHERE source_id = ?
      AND (body IS NULL OR TRIM(COALESCE(body, '')) = '')
  `);
  const upsert = db.prepare(`
    INSERT INTO book_reviews (book_id, source_id, body, review_shard, entry_key, updated_at)
    VALUES (?, ?, NULL, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(book_id) DO UPDATE SET
      source_id = excluded.source_id,
      review_shard = excluded.review_shard,
      entry_key = excluded.entry_key,
      body = COALESCE(book_reviews.body, excluded.body),
      updated_at = CURRENT_TIMESTAMP
  `);
  delPointersOnly.run(sourceId);
  const list = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < list.length; i += SIDEcar_INDEX_DB_BATCH) {
    const part = list.slice(i, i + SIDEcar_INDEX_DB_BATCH);
    db.transaction(() => {
      for (const r of part) {
        upsert.run(r.bookId, sourceId, r.reviewShard, r.entryKey);
      }
    })();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * @param {number} sourceId
 * @param {{ authorKey: string, shardName: string, entryPath: string }[]} rows
 */
export async function replaceFlibustaAuthorShardsForSource(sourceId, rows) {
  const del = db.prepare('DELETE FROM flibusta_author_shard WHERE source_id = ?');
  const ins = db.prepare(`
    INSERT INTO flibusta_author_shard (author_key, source_id, shard_name, entry_path, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
  `);
  del.run(sourceId);
  const list = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < list.length; i += SIDEcar_INDEX_DB_BATCH) {
    const part = list.slice(i, i + SIDEcar_INDEX_DB_BATCH);
    db.transaction(() => {
      for (const r of part) {
        ins.run(r.authorKey, sourceId, r.shardName, r.entryPath);
      }
    })();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function getFlibustaAuthorShardRow(authorKey, sourceId) {
  return db.prepare(`
    SELECT shard_name, entry_path FROM flibusta_author_shard
    WHERE LOWER(author_key) = LOWER(?) AND source_id = ?
  `).get(authorKey, sourceId);
}

export function upsertFlibustaAuthorPortrait(key, zipName, entryPath) {
  db.prepare(`
    INSERT INTO flibusta_author_portrait (author_key, zip_name, entry_path, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(author_key) DO UPDATE SET
      zip_name = excluded.zip_name,
      entry_path = excluded.entry_path,
      updated_at = CURRENT_TIMESTAMP
  `).run(key, zipName, entryPath);
}

export function getFlibustaAuthorPortrait(key) {
  return db.prepare('SELECT zip_name, entry_path FROM flibusta_author_portrait WHERE author_key = ?').get(key) || null;
}

export function migrateInpxToSources() {
  const sourcesCount = db.prepare('SELECT COUNT(*) AS cnt FROM sources').get().cnt;
  if (sourcesCount > 0) return;

  const inpxPath = db.prepare("SELECT value FROM meta WHERE key = 'inpx_file'").get()?.value;
  if (!inpxPath) return;

  const trimmed = String(inpxPath).trim();
  if (!trimmed) return;

  const result = db.prepare(`
    INSERT INTO sources(name, type, path) VALUES(?, 'inpx', ?)
  `).run('INPX Library', trimmed);
  const sourceId = result.lastInsertRowid;
  db.prepare('UPDATE books SET source_id = ? WHERE source_id IS NULL').run(sourceId);
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM books WHERE source_id = ?').get(sourceId)?.cnt || 0;
  db.prepare('UPDATE sources SET book_count = ? WHERE id = ?').run(count, sourceId);
}

let _stmtGetMeta = null;
export function getMeta(key) {
  _stmtGetMeta ??= db.prepare('SELECT value FROM meta WHERE key = ?');
  const row = _stmtGetMeta.get(key);
  return row?.value ?? null;
}

let _stmtSetMeta = null;
export function setMeta(key, value) {
  _stmtSetMeta ??= db.prepare(`
    INSERT INTO meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  _stmtSetMeta.run(key, value);
}

let _stmtDeleteMeta = null;
/** Hard-remove a meta row (unlike setMeta(key, '') it leaves no tombstone). */
export function deleteMeta(key) {
  _stmtDeleteMeta ??= db.prepare('DELETE FROM meta WHERE key = ?');
  return _stmtDeleteMeta.run(key).changes;
}

let _stmtCountMetaByPrefix = null;
/** Count non-empty meta rows whose key starts with `prefix` (device tokens per user). */
export function countMetaByPrefix(prefix) {
  const p = String(prefix || '');
  if (!p) return 0;
  // substr, not LIKE: a username may contain `%` / `_` and must not turn into a pattern.
  _stmtCountMetaByPrefix ??= db.prepare(`SELECT COUNT(*) AS n FROM meta WHERE value != '' AND substr(key, 1, ?) = ?`);
  return Number(_stmtCountMetaByPrefix.get(p.length, p)?.n) || 0;
}

let _stmtListMetaByPrefix = null;
/** Non-empty meta rows whose key starts with `prefix`, for small per-user lists (device tokens). */
export function listMetaByPrefix(prefix) {
  const p = String(prefix || '');
  if (!p) return [];
  _stmtListMetaByPrefix ??= db.prepare(
    `SELECT key, value FROM meta WHERE value != '' AND substr(key, 1, ?) = ? ORDER BY key`
  );
  return _stmtListMetaByPrefix.all(p.length, p);
}

const LIBRARY_STATS_META_KEY = 'library_stats_snapshot';
let _stmtLibraryStats = null;

/** Дешёвые счётчики дашборда: без COUNT(DISTINCT) по VIEW на миллионах строк.
 *  Тот же SQL пишет поток обслуживания (db-maintenance-worker.js) — не дублировать врозь. */
export function writeLibraryStatsSnapshot() {
  _stmtLibraryStats ??= db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM books b
        LEFT JOIN sources s ON s.id = b.source_id
        WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)
      ) AS totalBooks,
      (SELECT COUNT(*) FROM authors) AS totalAuthors,
      (SELECT COUNT(*) FROM series_catalog) AS totalSeries,
      (SELECT COUNT(*) FROM genres_catalog) AS totalGenres,
      (SELECT COUNT(*) FROM (
        SELECT 1 FROM books WHERE deleted = 0 GROUP BY COALESCE(NULLIF(lang, ''), 'unknown')
      )) AS totalLanguages
  `);
  const row = _stmtLibraryStats.get();
  const snapshot = {
    totalBooks: Number(row?.totalBooks) || 0,
    totalAuthors: Number(row?.totalAuthors) || 0,
    totalSeries: Number(row?.totalSeries) || 0,
    totalGenres: Number(row?.totalGenres) || 0,
    totalLanguages: Number(row?.totalLanguages) || 0
  };
  setMeta(LIBRARY_STATS_META_KEY, JSON.stringify(snapshot));
  setMeta('catalog_distinct_langs', JSON.stringify(
    db.prepare(`SELECT DISTINCT lang FROM books WHERE lang != '' ORDER BY lang`).all().map((row) => row.lang)
  ));
  setMeta('catalog_distinct_exts', JSON.stringify(
    db.prepare(`SELECT DISTINCT ext FROM books WHERE ext != '' ORDER BY ext`).all().map((row) => row.ext)
  ));
  return snapshot;
}

/**
 * Точечная правка book_count для одной книги (delta = ±1) вместо полного пересчёта
 * (три GROUP BY по всей библиотеке). Вызывать только если книга видна в active_books
 * до скрытия / после восстановления — иначе счётчики разойдутся.
 */
export function adjustCatalogCountsForBook(bookId, delta) {
  const id = String(bookId);
  db.transaction(() => {
    db.prepare(`UPDATE authors SET book_count = MAX(0, COALESCE(book_count, 0) + ?)
      WHERE id IN (SELECT author_id FROM book_authors WHERE book_id = ?)`).run(delta, id);
    db.prepare(`UPDATE series_catalog SET book_count = MAX(0, COALESCE(book_count, 0) + ?)
      WHERE id IN (SELECT series_id FROM book_series WHERE book_id = ?)`).run(delta, id);
    db.prepare(`UPDATE genres_catalog SET book_count = MAX(0, COALESCE(book_count, 0) + ?)
      WHERE id IN (SELECT genre_id FROM book_genres WHERE book_id = ?)`).run(delta, id);
    const lang = db.prepare("SELECT COALESCE(lang, '') AS lang FROM books WHERE id = ?").get(id)?.lang ?? '';
    for (const [kind, link, key] of [[CATALOG_LANG_KIND.authors, 'book_authors', 'author_id'], [CATALOG_LANG_KIND.series, 'book_series', 'series_id'], [CATALOG_LANG_KIND.genres, 'book_genres', 'genre_id']]) {
      db.prepare(`INSERT OR IGNORE INTO catalog_lang_counts (kind, id, lang, book_count)
        SELECT ?, ${key}, ?, 0 FROM ${link} WHERE book_id = ?`).run(kind, lang, id);
      db.prepare(`UPDATE catalog_lang_counts SET book_count = MAX(0, book_count + ?)
        WHERE kind = ? AND lang = ? AND id IN (SELECT ${key} FROM ${link} WHERE book_id = ?)`).run(delta, kind, lang, id);
    }
  })();
  const snapshot = getLibraryStatsSnapshot();
  if (snapshot) {
    snapshot.totalBooks = Math.max(0, snapshot.totalBooks + delta);
    setMeta(LIBRARY_STATS_META_KEY, JSON.stringify(snapshot));
  }
}

export function isBookInActiveView(bookId) {
  return Boolean(db.prepare('SELECT 1 FROM active_books WHERE id = ? LIMIT 1').get(String(bookId)));
}

export function getLibraryStatsSnapshot() {
  try {
    const raw = getMeta(LIBRARY_STATS_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Number.isFinite(Number(parsed.totalBooks))) return null;
    return {
      totalBooks: Number(parsed.totalBooks) || 0,
      totalAuthors: Number(parsed.totalAuthors) || 0,
      totalSeries: Number(parsed.totalSeries) || 0,
      totalGenres: Number(parsed.totalGenres) || 0,
      totalLanguages: Number(parsed.totalLanguages) || 0
    };
  } catch {
    return null;
  }
}

let _stmtGetUserShelves = null;
export function getUserShelves(username) {
  _stmtGetUserShelves ??= db.prepare(`
    SELECT s.id, s.name, s.description, s.created_at AS createdAt, s.on_home AS onHome,
           (SELECT COUNT(*) FROM shelf_books sb WHERE sb.shelf_id = s.id AND EXISTS (SELECT 1 FROM active_books bb WHERE bb.id = sb.book_id)) AS bookCount,
           (SELECT GROUP_CONCAT(sb2.book_id, '|') FROM (
              SELECT sb2.book_id FROM shelf_books sb2
              JOIN active_books b ON b.id = sb2.book_id
              WHERE sb2.shelf_id = s.id
              ORDER BY sb2.added_at DESC LIMIT 20
           ) sb2) AS previewBookIds
    FROM shelves s
    WHERE s.username = ?
    ORDER BY s.name COLLATE NOCASE
  `);
  const rows = _stmtGetUserShelves.all(username);
  for (const row of rows) {
    row.previewBookIds = row.previewBookIds ? row.previewBookIds.split('|') : [];
  }
  return rows;
}

let _stmtGetShelfById = null;
export function getShelfById(shelfId, username) {
  _stmtGetShelfById ??= db.prepare(`
    SELECT id, username, name, description, created_at AS createdAt
    FROM shelves WHERE id = ? AND username = ?
  `);
  return _stmtGetShelfById.get(shelfId, username);
}

let _stmtCreateShelfDup = null;
let _stmtCreateShelfInsert = null;
/* API/web guard rails: a 100 KB JSON body could otherwise store a 5 000-char name or "[object Object]". */
export const SHELF_NAME_MAX_LENGTH = 200;
export const SHELF_DESCRIPTION_MAX_LENGTH = 2000;

function normalizeShelfName(name) {
  if (name !== null && typeof name === 'object') throw new Error('Название полки должно быть строкой');
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw new Error('Название полки не указано');
  if (trimmed.length > SHELF_NAME_MAX_LENGTH) throw new Error('Слишком длинное название полки');
  return trimmed;
}

function normalizeShelfDescription(description) {
  if (description !== null && typeof description === 'object') throw new Error('Описание полки должно быть строкой');
  const text = String(description ?? '').trim();
  if (text.length > SHELF_DESCRIPTION_MAX_LENGTH) throw new Error('Слишком длинное описание полки');
  return text;
}

export function createShelf(username, name, description = '') {
  const trimmed = normalizeShelfName(name);
  const normalizedDescription = normalizeShelfDescription(description);
  _stmtCreateShelfDup ??= db.prepare('SELECT id FROM shelves WHERE username = ? AND name = ?');
  const existing = _stmtCreateShelfDup.get(username, trimmed);
  if (existing) throw new Error('Полка с таким названием уже существует');
  _stmtCreateShelfInsert ??= db.prepare('INSERT INTO shelves(username, name, description) VALUES(?, ?, ?)');
  const result = _stmtCreateShelfInsert.run(username, trimmed, normalizedDescription);
  return result.lastInsertRowid;
}

let _stmtUpdateShelfDup = null;
let _stmtUpdateShelf = null;
export function updateShelf(shelfId, username, name, description) {
  const trimmed = normalizeShelfName(name);
  const normalizedDescription = normalizeShelfDescription(description);
  _stmtUpdateShelfDup ??= db.prepare('SELECT id FROM shelves WHERE username = ? AND name = ? AND id != ?');
  const dup = _stmtUpdateShelfDup.get(username, trimmed, shelfId);
  if (dup) throw new Error('Полка с таким названием уже существует');
  _stmtUpdateShelf ??= db.prepare('UPDATE shelves SET name = ?, description = ? WHERE id = ? AND username = ?');
  return _stmtUpdateShelf.run(trimmed, normalizedDescription, shelfId, username).changes;
}

export function setShelfOnHome(shelfId, username, onHome) {
  return db.prepare('UPDATE shelves SET on_home = ? WHERE id = ? AND username = ?').run(onHome ? 1 : 0, shelfId, username).changes;
}

let _stmtDeleteShelf = null;
export function deleteShelf(shelfId, username) {
  _stmtDeleteShelf ??= db.prepare('DELETE FROM shelves WHERE id = ? AND username = ?');
  return _stmtDeleteShelf.run(shelfId, username).changes;
}

let _stmtAddBookToShelf = null;
export function addBookToShelf(shelfId, bookId) {
  _stmtAddBookToShelf ??= db.prepare('INSERT OR IGNORE INTO shelf_books(shelf_id, book_id) VALUES(?, ?)');
  return _stmtAddBookToShelf.run(shelfId, bookId).changes;
}

let _stmtRemoveBookFromShelf = null;
export function removeBookFromShelf(shelfId, bookId) {
  _stmtRemoveBookFromShelf ??= db.prepare('DELETE FROM shelf_books WHERE shelf_id = ? AND book_id = ?');
  return _stmtRemoveBookFromShelf.run(shelfId, bookId).changes;
}

let _stmtGetShelfBooks = null;
export function getShelfBooks(shelfId, username) {
  _stmtGetShelfBooks ??= db.prepare(`
    SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
           b.archive_name AS archiveName, sb.added_at AS addedAt
    FROM shelf_books sb
    JOIN active_books b ON b.id = sb.book_id
    JOIN shelves s ON s.id = sb.shelf_id AND s.username = ?
    WHERE sb.shelf_id = ?
    ORDER BY sb.added_at DESC
  `);
  return _stmtGetShelfBooks.all(username, shelfId);
}

db.exec(`CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
)`);

const _settingCache = new Map();

export function invalidateSettingsCache() {
  _settingCache.clear();
}

let _stmtGetSetting = null;
export function getSetting(key) {
  const cached = _settingCache.get(key);
  if (cached !== undefined) return cached;
  _stmtGetSetting ??= db.prepare('SELECT value FROM settings WHERE key = ?');
  const row = _stmtGetSetting.get(key);
  const value = row?.value || '';
  _settingCache.set(key, value);
  return value;
}

/**
 * Runs `fn` against the settings as if its writes happened, then rolls every write back (one
 * transaction, never committed — other cluster workers see nothing). Returns what `fn` returned.
 * Used to turn an unsaved form (e.g. the appearance live preview) into normalized setting values
 * through the very same save code. The settings cache is dropped afterwards (it saw the rolled-back
 * values).
 */
export function dryRunSettings(fn) {
  const ROLLBACK = Symbol('rollback');
  let out;
  try {
    db.transaction(() => {
      out = fn();
      throw ROLLBACK;
    })();
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  } finally {
    invalidateSettingsCache();
  }
  return out;
}

let _stmtSetSetting = null;
export function setSetting(key, value) {
  _stmtSetSetting ??= db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  _stmtSetSetting.run(key, String(value ?? ''));
  _settingCache.delete(key);
}

/* ── SQLite memory (page cache + mmap), editable in Admin → Dashboard ── */
export const DB_MEMORY_LIMITS = { cacheMinMb: 8, cacheMaxMb: 2048, mmapMinMb: 0, mmapMaxMb: 2048 };

function clampInt(value, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

/**
 * Recommended sizes: mmap covers the whole DB file when RAM allows (cold pages are then
 * read straight from the OS file cache), but cache + mmap stay within ~25% of RAM.
 * Low-memory boxes (≤ 2 GB, Raspberry Pi / NAS) keep the small embedded profile.
 */
export function recommendDbMemory({ totalMemMb, dbSizeMb }) {
  const ram = Math.max(0, Number(totalMemMb) || 0);
  const dbMb = Math.max(0, Number(dbSizeMb) || 0);
  if (ram <= 2048) return { cacheMb: 64, mmapMb: 0 };
  const cacheMb = ram >= 8192 ? 512 : ram >= 4096 ? 256 : 128;
  const budget = Math.floor(ram * 0.25) - cacheMb;
  const wanted = Math.ceil((dbMb * 1.1) / 64) * 64;
  const mmapMb = Math.max(0, Math.min(DB_MEMORY_LIMITS.mmapMaxMb, wanted, Math.floor(budget / 64) * 64));
  return { cacheMb, mmapMb };
}

/** Read admin overrides (empty = env / auto profile) and apply them to this process's connection. */
export function applyDbMemorySettings() {
  const L = DB_MEMORY_LIMITS;
  const cacheMb = clampInt(getSetting('db_cache_mb') || NaN, L.cacheMinMb, L.cacheMaxMb) ?? config.sqliteCacheSizeMb;
  const mmapMb = clampInt(getSetting('db_mmap_mb') || NaN, L.mmapMinMb, L.mmapMaxMb) ?? config.sqliteMmapSizeMb;
  _cacheSizeKb = cacheMb * 1024;
  _mmapSize = mmapMb * 1024 * 1024;
  db.pragma(`cache_size = -${_cacheSizeKb}`);
  db.pragma(`mmap_size = ${_mmapSize}`);
  return { cacheMb, mmapMb };
}

/** Save admin values ('' / null = back to env / auto) and apply them right away. */
export function saveDbMemorySettings({ cacheMb, mmapMb }) {
  const L = DB_MEMORY_LIMITS;
  const c = cacheMb === '' || cacheMb == null ? null : clampInt(cacheMb, L.cacheMinMb, L.cacheMaxMb);
  const m = mmapMb === '' || mmapMb == null ? null : clampInt(mmapMb, L.mmapMinMb, L.mmapMaxMb);
  setSetting('db_cache_mb', c == null ? '' : String(c));
  setSetting('db_mmap_mb', m == null ? '' : String(m));
  return applyDbMemorySettings();
}

/** Current values, where they come from, and the recommendation for the admin card. */
export function getDbMemoryInfo() {
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  let dbSizeMb = 0;
  try { dbSizeMb = Math.round(fs.statSync(config.dbPath).size / (1024 * 1024)); } catch { /* ignore */ }
  const custom = getSetting('db_cache_mb') !== '' || getSetting('db_mmap_mb') !== '';
  return {
    totalMemMb,
    dbSizeMb,
    cacheMb: Math.round(_cacheSizeKb / 1024),
    mmapMb: Math.round(_mmapSize / (1024 * 1024)),
    defaultCacheMb: config.sqliteCacheSizeMb,
    defaultMmapMb: config.sqliteMmapSizeMb,
    custom,
    recommended: recommendDbMemory({ totalMemMb, dbSizeMb }),
    limits: DB_MEMORY_LIMITS
  };
}

/**
 * Список всех уникальных языков из таблицы books (включая удалённые/отключённые),
 * чтобы админ видел полную картину.
 */
let _stmtDistinctLanguagesDb = null;
export function getDistinctLanguages() {
  _stmtDistinctLanguagesDb ??= db.prepare(`
    SELECT COALESCE(NULLIF(lang, ''), 'unknown') AS code, COUNT(*) AS bookCount
    FROM books WHERE deleted = 0
    GROUP BY COALESCE(NULLIF(lang, ''), 'unknown')
    ORDER BY bookCount DESC
  `);
  return _stmtDistinctLanguagesDb.all();
}

/**
 * Все жанры с количеством книг (из raw books, не active_books),
 * чтобы админ видел полную картину.
 */
let _stmtDistinctGenresDb = null;
export function getDistinctGenres() {
  _stmtDistinctGenresDb ??= db.prepare(`
    SELECT g.name AS code, COALESCE(g.display_name, g.name) AS displayName,
           COUNT(bg.book_id) AS bookCount
    FROM genres_catalog g
    JOIN book_genres bg ON bg.genre_id = g.id
    JOIN books b ON b.id = bg.book_id AND b.deleted = 0
    GROUP BY g.id
    ORDER BY bookCount DESC
  `);
  return _stmtDistinctGenresDb.all();
}

/* ── Prepared statement reset (called after active_books VIEW rebuild) ── */
const _viewResetCallbacks = [];

/**
 * Register a callback to be called when the active_books VIEW is rebuilt.
 * Used by other modules (e.g. inpx.js) to reset their cached prepared statements.
 */
export function onViewRebuild(cb) { _viewResetCallbacks.push(cb); }

/**
 * Reset all cached prepared statements in db.js.
 * Must be called after DROP/CREATE VIEW active_books to avoid stale statement handles.
 */
export function resetDbPreparedStatements() {
  _stmtGetSetting = null;
  _stmtSetSetting = null;
  _stmtGetUser = null;
  _stmtCountAdmins = null;
  _stmtGetReadPos = null;
  _stmtSetReadPosCas = null;
  _stmtSetReadPosIdleSteal = null;
  _stmtMigrateReadPos = null;
  _stmtResetAndMigrateReadPos = null;
  _stmtDeleteReadPos = null;
  _stmtDeleteReadHistory = null;
  _stmtUpsertReadHistory = null;
  _stmtGetReaderBookmarks = null;
  _stmtAllReaderBm = null;
  _stmtAllReaderBmPage = null;
  _stmtAllReaderBmCount = null;
  _stmtAllReaderAnnotations = null;
  _stmtAllReaderAnnPage = null;
  _stmtAllReaderAnnCount = null;
  _stmtAddReaderBm = null;
  _stmtDelReaderBm = null;
  _stmtGetEreaderEmail = null;
  _stmtSetEreaderEmail = null;
  _stmtReadBooksCount = null;
  _stmtReadIds = null;
  _stmtReadSeries = null;
  _stmtUserStats = null;
  _stmtGetUserShelves = null;
  _stmtGetShelfBooks = null;
  _stmtCountSuppressed = null;
  _stmtCountIndexedDeleted = null;
}

/**
 * Пересоздание VIEW active_books с учётом исключённых языков/жанров и
 * настройки show_deleted_books (INPX DEL=1). Вызывается при изменении фильтров.
 */
export async function rebuildActiveBooksView() {
  db.prepare('UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1').run();
  const excluded = getSetting('excluded_languages');
  const langs = excluded
    ? excluded.split(',').map(s => s.trim()).filter(Boolean)
    : [];

  const excludedGenres = getSetting('excluded_genres');
  const genres = excludedGenres
    ? excludedGenres.split(',').map(s => s.trim()).filter(Boolean)
    : [];

  const showDeleted = getSetting('show_deleted_books') === '1';

  // Populate excluded_filters table with current settings (safe parameterized inserts)
  db.exec('DELETE FROM excluded_filters');
  const insertFilter = db.prepare('INSERT OR IGNORE INTO excluded_filters (type, value) VALUES (?, ?)');
  const populateFilters = db.transaction(() => {
    for (const lang of langs) insertFilter.run('lang', lang);
    for (const genre of genres) insertFilter.run('genre', genre);
  });
  populateFilters();

  // Build VIEW referencing the config table — no string interpolation in DDL
  /* Пустой язык не прячем: скан по файлам часто не заполняет lang, и «только RU»
     иначе выкидывает всю выдачу (автор/серии пропадают при живых счётчиках). */
  const langFilter = langs.length > 0
    ? ` AND (b.lang IS NULL OR TRIM(b.lang) = '' OR b.lang NOT IN (SELECT value FROM excluded_filters WHERE type = 'lang'))`
    : '';
  const genreFilter = genres.length > 0
    ? ` AND (NOT EXISTS (SELECT 1 FROM book_genres bg WHERE bg.book_id = b.id) OR EXISTS (SELECT 1 FROM book_genres bg JOIN genres_catalog gc ON gc.id = bg.genre_id WHERE bg.book_id = b.id AND gc.name NOT IN (SELECT value FROM excluded_filters WHERE type = 'genre')))`
    : '';
  /* По умолчанию скрываем deleted=1. При show_deleted_books=1 показываем INPX-удалённые,
     но не soft-delete дубликатов (они в suppressed_books). */
  const deletedFilter = showDeleted
    ? ` AND (b.deleted = 0 OR NOT EXISTS (SELECT 1 FROM suppressed_books sp WHERE sp.book_id = b.id))`
    : ` AND b.deleted = 0`;

  db.exec('DROP VIEW IF EXISTS active_books');
  db.exec(`CREATE VIEW active_books AS SELECT b.* FROM books b LEFT JOIN sources s ON s.id = b.source_id WHERE (b.source_id IS NULL OR s.enabled = 1)${deletedFilter}${langFilter}${genreFilter}`);
  resetDbPreparedStatements();
  for (const cb of _viewResetCallbacks) cb();
  await ensureActiveBooksProjection();
  await refreshCatalogBookCounts();
  setMeta('active_books_filter_fp', `v2\n${excluded || ''}\n${excludedGenres || ''}\n${showDeleted ? '1' : '0'}`);
}

/**
 * Пересчёт book_count в таблицах authors, series_catalog, genres_catalog
 * на основе active_books VIEW. Вызывается после индексации и при изменении
 * excluded_languages.
 */
const CATALOG_COUNTS_WORKER_URL = new URL('./services/catalog-counts-worker.js', import.meta.url);
const CATALOG_COUNTS_STAGE_PERCENT = { catalog_authors: 75, catalog_series: 85, catalog_genres: 95 };
let _catalogCountsInflight = null;

function runCatalogCountsWorkerOnce(onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(CATALOG_COUNTS_WORKER_URL, {
      workerData: { dbPath: config.dbPath },
      execArgv: []
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    worker.on('message', (msg) => {
      if (msg?.type === 'progress') {
        onProgress?.({ stage: msg.stage, percent: CATALOG_COUNTS_STAGE_PERCENT[msg.stage] || 75 });
      } else if (msg?.type === 'done') {
        finish(resolve, msg.timings || {});
        worker.terminate().catch(() => {});
      } else if (msg?.type === 'error') {
        finish(reject, new Error(msg.message || 'catalog counts worker failed'));
        worker.terminate().catch(() => {});
      }
    });
    worker.on('error', (err) => finish(reject, err));
    worker.on('exit', (code) => finish(reject, new Error(`catalog counts worker exited with code ${code}`)));
  });
}

/* Один пересчёт за раз: повторные вызовы (например, view rebuild во время auto-clean) ждут и запускаются следом. */
async function runCatalogCountsWorker(onProgress) {
  while (_catalogCountsInflight) {
    await _catalogCountsInflight.catch(() => {});
  }
  _catalogCountsInflight = runCatalogCountsWorkerOnce(onProgress).finally(() => {
    _catalogCountsInflight = null;
  });
  return _catalogCountsInflight;
}

async function writeLibraryStatsSnapshotOffThread() {
  try {
    const { runDbMaintenance } = await import('./services/db-maintenance.js');
    await runDbMaintenance('stats');
  } catch (err) {
    console.warn('[index] catalog: stats worker failed:', err.message);
    try {
      writeLibraryStatsSnapshot();
    } catch (fallbackErr) {
      console.warn('[index] catalog: stats snapshot failed:', fallbackErr.message);
    }
  }
}

export async function refreshCatalogBookCounts({ onProgress } = {}) {
  scheduleActiveBooksProjection();
  console.log('[index] catalog: пересчёт book_count (authors, series, genres)…');
  const t0 = Date.now();

  /* Основной путь — worker_threads: event loop свободен, HTTP отвечает во время пересчёта.
     Inline-вариант ниже остаётся как fallback (например, если worker не смог открыть БД). */
  if (process.env.CATALOG_COUNTS_INLINE !== '1') {
    try {
      const timings = await runCatalogCountsWorker(onProgress);
      console.log(`[index] catalog: worker done in ${((Date.now() - t0) / 1000).toFixed(1)} s ${JSON.stringify(timings)}`);
      await writeLibraryStatsSnapshotOffThread();
      return;
    } catch (err) {
      console.warn('[index] catalog: worker failed, inline fallback:', err.message);
    }
  }

  /* Inline-путь не пишет catalog_lang_counts — списки с языками вернутся к подсчёту по книгам. */
  setMeta('catalog_lang_counts_ready', '0');
  onProgress?.({ stage: 'catalog_authors', percent: 75 });
  db.transaction(() => {
    db.exec(`
      UPDATE authors SET book_count = COALESCE((
        SELECT t.cnt FROM (
          SELECT ba.author_id AS id, COUNT(*) AS cnt
          FROM book_authors ba
          JOIN active_books b ON b.id = ba.book_id
          GROUP BY ba.author_id
        ) t WHERE t.id = authors.id
      ), 0)
    `);
  })();
  await new Promise(r => setImmediate(r));
  console.log(`[index] catalog: authors done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const t1 = Date.now();
  onProgress?.({ stage: 'catalog_series', percent: 85 });
  db.transaction(() => {
    db.exec(`
      UPDATE series_catalog SET book_count = COALESCE((
        SELECT t.cnt FROM (
          SELECT bs.series_id AS id, COUNT(*) AS cnt
          FROM book_series bs
          JOIN active_books b ON b.id = bs.book_id
          GROUP BY bs.series_id
        ) t WHERE t.id = series_catalog.id
      ), 0)
    `);
  })();
  await new Promise(r => setImmediate(r));
  console.log(`[index] catalog: series done in ${((Date.now() - t1) / 1000).toFixed(1)} s`);

  const t2 = Date.now();
  onProgress?.({ stage: 'catalog_genres', percent: 95 });
  db.transaction(() => {
    db.exec(`
      UPDATE genres_catalog SET book_count = COALESCE((
        SELECT t.cnt FROM (
          SELECT bg.genre_id AS id, COUNT(*) AS cnt
          FROM book_genres bg
          JOIN active_books b ON b.id = bg.book_id
          GROUP BY bg.genre_id
        ) t WHERE t.id = genres_catalog.id
      ), 0)
    `);
  })();
  await new Promise(r => setImmediate(r));
  console.log(`[index] catalog: genres done in ${((Date.now() - t2) / 1000).toFixed(1)} s, total ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await writeLibraryStatsSnapshotOffThread();
}

export function getSmtpSettings() {
  return {
    host: getSetting('smtp_host'),
    port: Number(getSetting('smtp_port')) || 587,
    secure: getSetting('smtp_secure') === '1',
    user: getSetting('smtp_user'),
    pass: decryptValue(getSetting('smtp_pass')),
    from: getSetting('smtp_from')
  };
}

export function setSmtpSettings({ host, port, secure, user, pass, from }) {
  setSetting('smtp_host', host || '');
  setSetting('smtp_port', String(port || 587));
  setSetting('smtp_secure', secure ? '1' : '0');
  setSetting('smtp_user', user || '');
  setSetting('smtp_pass', pass ? encryptValue(pass) : '');
  setSetting('smtp_from', from || '');
}

let _stmtTelegramSettingExists = null;

function telegramSettingExists(key) {
  _stmtTelegramSettingExists ??= db.prepare('SELECT 1 AS ok FROM settings WHERE key = ? LIMIT 1');
  return Boolean(_stmtTelegramSettingExists.get(key));
}

/** true — настройки заданы в админке; env используется только до первого сохранения. */
function isTelegramAdminConfigured() {
  if (getSetting('telegram_configured') === '1') return true;
  return ['telegram_bot_token', 'telegram_allowed_users', 'telegram_enabled']
    .some((key) => telegramSettingExists(key));
}

const TELEGRAM_ACCESS_MODES = new Set(['open', 'linked_only', 'whitelist_or_linked']);

export function registerTelegramChat({ chatId, chatType = 'private', title = '' }) {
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

export function removeTelegramChat(chatId) {
  const id = String(chatId ?? '').trim();
  if (!id) return;
  db.prepare('DELETE FROM telegram_chats WHERE chat_id = ?').run(id);
}

export function listTelegramAnnounceChats() {
  return db.prepare(`
    SELECT chat_id AS chatId, chat_type AS chatType, title, announce_enabled AS announceEnabled
    FROM telegram_chats
    WHERE announce_enabled = 1
    ORDER BY last_seen_at DESC
  `).all();
}

export function countTelegramAnnounceChats() {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM telegram_chats WHERE announce_enabled = 1').get()?.n || 0);
}

/** Регистрирует личные чаты пользователей, уже привязавших Telegram (до появления анонсов). */
export function syncTelegramChatsFromLinkedUsers() {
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

export function getTelegramSettings() {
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
    /** Admin override of the Bot API base URL ('' = use TELEGRAM_API_URL / default) */
    apiUrl: getSetting('telegram_api_url') || '',
    /** '0' = явно отключён; иначе считается включённым */
    enabled: getSetting('telegram_enabled') !== '0',
  };
}

export function setTelegramSettings({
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

/** Telegram Bot API base URL: admin setting > TELEGRAM_API_URL > https://api.telegram.org */
export function resolveTelegramApiBase() {
  return parseTelegramApiBase(getSetting('telegram_api_url')) || config.telegramApiBase;
}

/** Эффективная конфигурация бота: после сохранения в админке env не подменяет пустые поля. */
export function resolveTelegramRuntimeConfig() {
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

/** Токен для проверки в админке: поле пароля может быть пустым, если токен уже сохранён. */
export function resolveTelegramTokenForAdmin(rawToken = '') {
  const trimmed = String(rawToken || '').trim();
  if (trimmed) return trimmed;
  const tg = getTelegramSettings();
  if (tg.token) return tg.token;
  if (!tg.adminConfigured) return String(config.telegramBotToken || '').trim();
  return '';
}

db.exec(`CREATE TABLE IF NOT EXISTS reading_positions (
  username TEXT NOT NULL,
  book_id TEXT NOT NULL,
  position TEXT NOT NULL DEFAULT '',
  progress REAL NOT NULL DEFAULT 0,
  text_offset INTEGER,
  text_quote TEXT,
  text_section_length INTEGER,
  position_version INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (username, book_id)
)`);

/* KOReader sync (src/kosync.js): прогресс по хешу документа, ключ пользователя и кэш «хеш → книга».
   Прогресс не привязан к book_id (как на оригинальном kosync-сервере) и переживает переиндексацию. */
db.exec(`
  CREATE TABLE IF NOT EXISTS kosync_keys (
    username TEXT PRIMARY KEY,
    key_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS kosync_progress (
    username TEXT NOT NULL,
    document TEXT NOT NULL,
    progress TEXT NOT NULL DEFAULT '',
    percentage REAL NOT NULL DEFAULT 0,
    device TEXT NOT NULL DEFAULT '',
    device_id TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (username, document)
  );
  CREATE TABLE IF NOT EXISTS kosync_documents (
    document TEXT PRIMARY KEY,
    book_id TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_kosync_documents_book ON kosync_documents(book_id);
`);
/* Delivered format of the downloaded file ('fb2', 'fb2zip', 'epub', …; '' = remembered before this
   column existed): KOReader xpointers are mapped to reader anchors only for FB2 (src/kosync-position.js). */
if (!db.prepare('PRAGMA table_info(kosync_documents)').all().some((c) => c.name === 'format')) {
  db.exec(`ALTER TABLE kosync_documents ADD COLUMN format TEXT NOT NULL DEFAULT ''`);
}

/* Умные полки (src/smart-shelves.js): сохранённый фильтр каталога, книги подбираются при открытии.
   Не хранит book_id, поэтому переживает переиндексацию и удаление источников. */
db.exec(`
  CREATE TABLE IF NOT EXISTS smart_shelves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    name TEXT NOT NULL,
    query TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(username, name)
  );
`);

/* Книги по языку для каждого автора / серии / жанра (kind: CATALOG_LANG_KIND). Пишет worker
   пересчёта book_count; списки с языками профиля читают её вместо GROUP BY по всему каталогу
   (авторы на 700k книг: ~50 с → миллисекунды). lang — как в books (сырой код, '' = без языка). */
db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_lang_counts (
    kind INTEGER NOT NULL,
    id INTEGER NOT NULL,
    lang TEXT NOT NULL,
    book_count INTEGER NOT NULL,
    PRIMARY KEY (kind, id, lang)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_catalog_lang_counts_lang ON catalog_lang_counts(kind, lang, id, book_count);
`);

export const CATALOG_LANG_KIND = { authors: 1, series: 2, genres: 3 };

/** Таблица заполнена полным пересчётом; до этого списки с языками считают по книгам. */
export function catalogLangCountsReady() {
  return getMeta('catalog_lang_counts_ready') === '1';
}

function ensureReadingPositionsSchema() {
  const columns = db.prepare(`PRAGMA table_info(reading_positions)`).all();
  const names = new Set(columns.map((column) => column.name));
  if (!names.has('fraction')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN fraction REAL`);
  }
  if (!names.has('fb2_href')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN fb2_href TEXT`);
  }
  if (!names.has('section_index')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN section_index INTEGER`);
  }
  if (!names.has('section_page_fraction')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN section_page_fraction REAL`);
  }
  if (!names.has('paginator_page')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN paginator_page INTEGER`);
  }
  if (!names.has('paginator_pages')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN paginator_pages INTEGER`);
  }
  if (!names.has('layout_mode')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN layout_mode TEXT`);
  }
  if (!names.has('text_offset')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN text_offset INTEGER`);
  }
  if (!names.has('text_quote')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN text_quote TEXT`);
  }
  if (!names.has('text_section_length')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN text_section_length INTEGER`);
  }
  if (!names.has('position_version')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN position_version INTEGER NOT NULL DEFAULT 1`);
  }
  if (!names.has('revision')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`);
  }
  if (!names.has('holder_session_id')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN holder_session_id TEXT`);
  }
  if (!names.has('last_user_activity_at')) {
    db.exec(`ALTER TABLE reading_positions ADD COLUMN last_user_activity_at TEXT`);
  }
}
ensureReadingPositionsSchema();

db.exec(`CREATE TABLE IF NOT EXISTS reader_bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  book_id TEXT NOT NULL,
  position TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_reader_bookmarks_user_book ON reader_bookmarks(username, book_id)`);

db.exec(`CREATE TABLE IF NOT EXISTS reader_book_revisions (
  username TEXT NOT NULL,
  book_id TEXT NOT NULL,
  bookmarks_rev TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
  annotations_rev TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
  PRIMARY KEY (username, book_id)
)`);

db.exec(`CREATE TABLE IF NOT EXISTS user_reader_revisions (
  username TEXT PRIMARY KEY,
  read_books_rev TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
  reading_history_rev TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'
)`);

const READER_SYNC_EPOCH = '1970-01-01T00:00:00.000Z';

function touchReaderBookRevision(username, bookId, field) {
  const u = String(username || '').trim();
  const id = String(bookId ?? '');
  if (!u || !id) return;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO reader_book_revisions (username, book_id, ${field}) VALUES (?, ?, ?)
    ON CONFLICT(username, book_id) DO UPDATE SET ${field} = excluded.${field}`).run(u, id, now);
}

export function touchUserReaderRevision(username, field) {
  const u = String(username || '').trim();
  if (!u) return;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user_reader_revisions (username, ${field}) VALUES (?, ?)
    ON CONFLICT(username) DO UPDATE SET ${field} = excluded.${field}`).run(u, now);
}

export function getReaderBookSyncMeta(username, bookId) {
  const u = String(username || '').trim();
  const id = String(bookId ?? '');
  const row = db.prepare('SELECT bookmarks_rev AS bookmarksRev, annotations_rev AS annotationsRev FROM reader_book_revisions WHERE username = ? AND book_id = ?').get(u, id);
  const pos = db.prepare('SELECT updated_at AS updatedAt, progress, revision FROM reading_positions WHERE username = ? AND book_id = ?').get(u, id);
  const bmCount = db.prepare('SELECT COUNT(*) AS cnt FROM reader_bookmarks WHERE username = ? AND book_id = ?').get(u, id)?.cnt || 0;
  const annCount = db.prepare('SELECT COUNT(*) AS cnt FROM reader_annotations WHERE username = ? AND book_id = ?').get(u, id)?.cnt || 0;
  const revision = pos?.revision != null ? Math.max(0, Number(pos.revision) || 0) : 0;
  return {
    bookmarksRev: row?.bookmarksRev || READER_SYNC_EPOCH,
    annotationsRev: row?.annotationsRev || READER_SYNC_EPOCH,
    positionUpdatedAt: pos?.updatedAt || null,
    positionProgress: Number(pos?.progress) || 0,
    positionRevision: revision,
    bookmarkCount: bmCount,
    annotationCount: annCount,
  };
}

const READER_SYNC_INDEX_MAX_IDS = 200;

/**
 * Bulk dirty-check for silent background sync.
 * @param {string} username
 * @param {string[]} bookIds
 */
export function getReaderSyncIndex(username, bookIds) {
  const u = String(username || '').trim();
  const ids = [...new Set(
    (Array.isArray(bookIds) ? bookIds : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean),
  )].slice(0, READER_SYNC_INDEX_MAX_IDS);

  const activity = getUserReaderActivitySyncMeta(u);
  if (ids.length === 0) {
    return { activity, books: [], unknownIds: [] };
  }

  const placeholders = ids.map(() => '?').join(',');
  const revRows = db.prepare(
    `SELECT book_id AS bookId, bookmarks_rev AS bookmarksRev, annotations_rev AS annotationsRev
     FROM reader_book_revisions WHERE username = ? AND book_id IN (${placeholders})`,
  ).all(u, ...ids);
  const posRows = db.prepare(
    `SELECT book_id AS bookId, updated_at AS updatedAt, progress, revision
     FROM reading_positions WHERE username = ? AND book_id IN (${placeholders})`,
  ).all(u, ...ids);
  const bmRows = db.prepare(
    `SELECT book_id AS bookId, COUNT(*) AS cnt FROM reader_bookmarks
     WHERE username = ? AND book_id IN (${placeholders}) GROUP BY book_id`,
  ).all(u, ...ids);
  const annRows = db.prepare(
    `SELECT book_id AS bookId, COUNT(*) AS cnt FROM reader_annotations
     WHERE username = ? AND book_id IN (${placeholders}) GROUP BY book_id`,
  ).all(u, ...ids);

  const revById = new Map(revRows.map((r) => [String(r.bookId), r]));
  const posById = new Map(posRows.map((r) => [String(r.bookId), r]));
  const bmById = new Map(bmRows.map((r) => [String(r.bookId), Number(r.cnt) || 0]));
  const annById = new Map(annRows.map((r) => [String(r.bookId), Number(r.cnt) || 0]));

  const books = ids.map((bookId) => {
    const rev = revById.get(bookId);
    const pos = posById.get(bookId);
    const revision = pos?.revision != null ? Math.max(0, Number(pos.revision) || 0) : 0;
    return {
      bookId,
      bookmarksRev: rev?.bookmarksRev || READER_SYNC_EPOCH,
      annotationsRev: rev?.annotationsRev || READER_SYNC_EPOCH,
      positionUpdatedAt: pos?.updatedAt || null,
      positionProgress: Number(pos?.progress) || 0,
      positionRevision: revision,
      bookmarkCount: bmById.get(bookId) || 0,
      annotationCount: annById.get(bookId) || 0,
    };
  });

  // Ids this catalog does not have (book downloaded from another server, or a source added
  // again under a new id). The client maps them with POST /api/books/resolve.
  const knownIds = new Set(
    db.prepare(`SELECT id FROM active_books WHERE id IN (${placeholders})`).all(...ids).map((r) => String(r.id)),
  );
  const unknownIds = ids.filter((id) => !knownIds.has(id) && !/^local:[a-f0-9]{64}$/.test(id));

  return { activity, books, unknownIds };
}

export function getUserReaderActivitySyncMeta(username) {
  const u = String(username || '').trim();
  const row = db.prepare('SELECT read_books_rev AS readBooksRev, reading_history_rev AS readingHistoryRev FROM user_reader_revisions WHERE username = ?').get(u);
  const readCount = db.prepare(`
    SELECT COUNT(*) AS cnt FROM read_books rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ?
  `).get(u)?.cnt || 0;
  const histCount = db.prepare(`
    SELECT COUNT(*) AS cnt FROM reading_history rh
    JOIN active_books b ON b.id = rh.book_id
    WHERE rh.username = ?
  `).get(u)?.cnt || 0;
  return {
    readBooksRev: row?.readBooksRev || READER_SYNC_EPOCH,
    readingHistoryRev: row?.readingHistoryRev || READER_SYNC_EPOCH,
    readBookCount: readCount,
    readingHistoryCount: histCount,
  };
}

let _stmtGetReadPos = null;
function nullableFiniteNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeHolderSessionId(value) {
  const id = String(value ?? '').trim();
  if (!id || id.length > 128) return null;
  return id;
}

export function getReadingPosition(username, bookId) {
  _stmtGetReadPos ??= db.prepare(
    `SELECT position, progress, fraction, fb2_href AS fb2Href, updated_at AS updatedAt,
            section_index AS sectionIndex, section_page_fraction AS sectionPageFraction,
            paginator_page AS paginatorPage, paginator_pages AS paginatorPages,
            layout_mode AS layoutMode, text_offset AS textOffset, text_quote AS textQuote,
            text_section_length AS textSectionLength,
            position_version AS positionVersion, revision,
            holder_session_id AS sessionId, last_user_activity_at AS lastUserActivityAt
     FROM reading_positions WHERE username = ? AND book_id = ?`,
  );
  const row = _stmtGetReadPos.get(username, bookId);
  if (!row) return null;
  const sessionId = row.sessionId ? String(row.sessionId) : null;
  const lastUserActivityAt = row.lastUserActivityAt || null;
  return {
    position: row.position || '',
    progress: Number(row.progress) || 0,
    fraction: row.fraction != null && Number.isFinite(Number(row.fraction)) ? Number(row.fraction) : null,
    fb2Href: row.fb2Href || null,
    sectionIndex: nullableFiniteNumber(row.sectionIndex),
    sectionPageFraction: nullableFiniteNumber(row.sectionPageFraction),
    paginatorPage: nullableFiniteNumber(row.paginatorPage),
    paginatorPages: nullableFiniteNumber(row.paginatorPages),
    layoutMode: typeof row.layoutMode === 'string' ? row.layoutMode : null,
    textOffset: nullableFiniteNumber(row.textOffset),
    textQuote: typeof row.textQuote === 'string' ? row.textQuote : null,
    textSectionLength: nullableFiniteNumber(row.textSectionLength),
    updatedAt: row.updatedAt || null,
    positionVersion: Number(row.positionVersion) || 1,
    revision: Math.max(1, Number(row.revision) || 1),
    sessionId,
    lastUserActivityAt,
    sessionStatus: sessionStatusFromActivityAt(lastUserActivityAt),
  };
}

let _stmtMigrateReadPos = null;
let _stmtResetAndMigrateReadPos = null;
export function migrateReadingPositionToV4(username, bookId, { reset = false } = {}) {
  const sql = reset
    ? `UPDATE reading_positions SET
         position = '',
         progress = 0,
         fraction = NULL,
         fb2_href = NULL,
         section_index = NULL,
         section_page_fraction = NULL,
         paginator_page = NULL,
         paginator_pages = NULL,
         layout_mode = NULL,
         text_offset = NULL,
         text_quote = NULL,
         text_section_length = NULL,
         position_version = 4,
         revision = revision + 1,
         updated_at = datetime('now')
       WHERE username = ? AND book_id = ? AND position_version < 4`
    : `UPDATE reading_positions SET
         progress = 0,
         fraction = NULL,
         fb2_href = NULL,
         section_index = NULL,
         section_page_fraction = NULL,
         paginator_page = NULL,
         paginator_pages = NULL,
         layout_mode = NULL,
         text_offset = NULL,
         text_quote = NULL,
         text_section_length = NULL,
         position_version = 4,
         revision = revision + 1,
         updated_at = datetime('now')
       WHERE username = ? AND book_id = ? AND position_version < 4`;
  if (reset) {
    _stmtResetAndMigrateReadPos ??= db.prepare(sql);
    _stmtResetAndMigrateReadPos.run(username, bookId);
  } else {
    _stmtMigrateReadPos ??= db.prepare(sql);
    _stmtMigrateReadPos.run(username, bookId);
  }
  return getReadingPosition(username, bookId);
}

let _stmtSetReadPosCas = null;
let _stmtSetReadPosIdleSteal = null;
const IDLE_SQL_MODIFIER = `-${Math.round(IDLE_MS / 1000)} seconds`;

function readingPositionWriteFields(position, progress, fraction, fb2Href, anchors = {}) {
  const fractionVal = Number.isFinite(Number(fraction)) ? Math.max(0, Math.min(1, Number(fraction))) : null;
  const fb2HrefVal = fb2Href != null && String(fb2Href).trim() ? String(fb2Href).trim() : null;
  const layoutMode =
    anchors?.layoutMode != null && String(anchors.layoutMode).trim()
      ? String(anchors.layoutMode).trim()
      : null;
  return {
    position: String(position),
    progress: Number(progress) || 0,
    fractionVal,
    fb2HrefVal,
    sectionIndex: nullableFiniteNumber(anchors?.sectionIndex),
    sectionPageFraction: nullableFiniteNumber(anchors?.sectionPageFraction),
    paginatorPage: nullableFiniteNumber(anchors?.paginatorPage),
    paginatorPages: nullableFiniteNumber(anchors?.paginatorPages),
    layoutMode,
    textOffset: nullableFiniteNumber(anchors?.textOffset),
    textQuote: anchors?.textQuote != null ? String(anchors.textQuote) : null,
    textSectionLength: nullableFiniteNumber(anchors?.textSectionLength),
    sessionId: normalizeHolderSessionId(anchors?.sessionId),
  };
}

export function setReadingPositionCas(
  username,
  bookId,
  baseRevision,
  position,
  progress,
  fraction = null,
  fb2Href = null,
  anchors = {},
) {
  _stmtSetReadPosCas ??= db.prepare(`INSERT INTO reading_positions (
      username, book_id, position, progress, fraction, fb2_href,
      section_index, section_page_fraction, paginator_page, paginator_pages, layout_mode,
      text_offset, text_quote, text_section_length,
      holder_session_id, last_user_activity_at,
      position_version, revision, updated_at
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 4, 1, datetime('now')
    WHERE ? = 0 OR EXISTS (
      SELECT 1 FROM reading_positions
      WHERE username = ? AND book_id = ? AND revision = ?
    )
    ON CONFLICT(username, book_id) DO UPDATE SET
      position = excluded.position,
      progress = excluded.progress,
      fraction = excluded.fraction,
      fb2_href = excluded.fb2_href,
      section_index = excluded.section_index,
      section_page_fraction = excluded.section_page_fraction,
      paginator_page = excluded.paginator_page,
      paginator_pages = excluded.paginator_pages,
      layout_mode = excluded.layout_mode,
      text_offset = excluded.text_offset,
      text_quote = excluded.text_quote,
      text_section_length = excluded.text_section_length,
      holder_session_id = excluded.holder_session_id,
      last_user_activity_at = excluded.last_user_activity_at,
      position_version = 4,
      revision = reading_positions.revision + 1,
      updated_at = excluded.updated_at
    WHERE reading_positions.revision = ?
      AND (
        ? IS NULL
        OR reading_positions.holder_session_id IS NULL
        OR reading_positions.holder_session_id = ?
        OR reading_positions.last_user_activity_at IS NULL
        OR datetime(reading_positions.last_user_activity_at) <= datetime('now', ?)
      )
    RETURNING revision`);
  const fields = readingPositionWriteFields(position, progress, fraction, fb2Href, anchors);
  const normalizedBaseRevision = Number(baseRevision);
  const saved = _stmtSetReadPosCas.get(
    username,
    bookId,
    fields.position,
    fields.progress,
    fields.fractionVal,
    fields.fb2HrefVal,
    fields.sectionIndex,
    fields.sectionPageFraction,
    fields.paginatorPage,
    fields.paginatorPages,
    fields.layoutMode,
    fields.textOffset,
    fields.textQuote,
    fields.textSectionLength,
    fields.sessionId,
    normalizedBaseRevision,
    username,
    bookId,
    normalizedBaseRevision,
    normalizedBaseRevision,
    fields.sessionId,
    fields.sessionId,
    IDLE_SQL_MODIFIER,
  );
  return saved ? getReadingPosition(username, bookId) : null;
}

/**
 * A reader that closes gives up its hold: the next open (a new sessionId, on this or another
 * device) may write at once instead of getting 409 until the closed session turns idle (4 min).
 * Only the holder's own session can release; coordinates and revision are untouched.
 */
export function releaseReadingPositionSession(username, bookId, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return false;
  const info = db.prepare(`
    UPDATE reading_positions SET last_user_activity_at = NULL
    WHERE username = ? AND book_id = ? AND holder_session_id = ? AND last_user_activity_at IS NOT NULL
  `).run(username, bookId, id);
  return info.changes > 0;
}

export function setReadingPositionIdleSteal(
  username,
  bookId,
  expectedHolderSessionId,
  position,
  progress,
  fraction = null,
  fb2Href = null,
  anchors = {},
) {
  const holder = normalizeHolderSessionId(expectedHolderSessionId);
  const incoming = normalizeHolderSessionId(anchors?.sessionId);
  if (!holder || !incoming || holder === incoming) return null;
  _stmtSetReadPosIdleSteal ??= db.prepare(`UPDATE reading_positions SET
      position = ?,
      progress = ?,
      fraction = ?,
      fb2_href = ?,
      section_index = ?,
      section_page_fraction = ?,
      paginator_page = ?,
      paginator_pages = ?,
      layout_mode = ?,
      text_offset = ?,
      text_quote = ?,
      text_section_length = ?,
      holder_session_id = ?,
      last_user_activity_at = datetime('now'),
      position_version = 4,
      revision = revision + 1,
      updated_at = datetime('now')
    WHERE username = ?
      AND book_id = ?
      AND holder_session_id = ?
      AND (
        last_user_activity_at IS NULL
        OR datetime(last_user_activity_at) <= datetime('now', ?)
      )
    RETURNING revision`);
  const fields = readingPositionWriteFields(position, progress, fraction, fb2Href, anchors);
  const saved = _stmtSetReadPosIdleSteal.get(
    fields.position,
    fields.progress,
    fields.fractionVal,
    fields.fb2HrefVal,
    fields.sectionIndex,
    fields.sectionPageFraction,
    fields.paginatorPage,
    fields.paginatorPages,
    fields.layoutMode,
    fields.textOffset,
    fields.textQuote,
    fields.textSectionLength,
    incoming,
    username,
    bookId,
    holder,
    IDLE_SQL_MODIFIER,
  );
  return saved ? getReadingPosition(username, bookId) : null;
}

let _stmtDeleteReadHistory = null;
let _stmtDeleteReadPos = null;
export function deleteReadingHistoryEntry(username, bookId) {
  const u = String(username || '').trim();
  const id = String(bookId ?? '');
  _stmtDeleteReadHistory ??= db.prepare('DELETE FROM reading_history WHERE username = ? AND book_id = ?');
  const result = _stmtDeleteReadHistory.run(u, id);
  if (result.changes > 0) {
    _stmtDeleteReadPos ??= db.prepare('DELETE FROM reading_positions WHERE username = ? AND book_id = ?');
    _stmtDeleteReadPos.run(u, id);
    touchUserReaderRevision(u, 'reading_history_rev');
  }
  return result.changes > 0;
}

/** Восстановление строки истории (для отмены удаления в профиле). */
let _stmtUpsertReadHistory = null;

/**
 * The history index sorts timestamp text. Store UTC with a space, as SQLite's CURRENT_TIMESTAMP does,
 * so a restored morning entry cannot sort ahead of a normal evening entry on the same day.
 */
export function normalizeReadingHistoryTimestamp(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const sqliteUtc = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(trimmed);
  const iso = sqliteUtc ? `${sqliteUtc[1]}T${sqliteUtc[2]}Z` : trimmed;
  const parsed = /^\d{4}-\d{2}-\d{2}T/.test(iso) ? Date.parse(iso) : NaN;
  return new Date(Number.isFinite(parsed) ? parsed : Date.now())
    .toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, '');
}

export function upsertReadingHistoryEntry(username, bookId, lastOpenedAt, openCount) {
  const opened = normalizeReadingHistoryTimestamp(lastOpenedAt);
  const count = Math.max(1, Number(openCount) || 1);
  _stmtUpsertReadHistory ??= db.prepare(`
    INSERT INTO reading_history(username, book_id, last_opened_at, open_count)
    VALUES(?, ?, ?, ?)
    ON CONFLICT(username, book_id) DO UPDATE SET
      last_opened_at = excluded.last_opened_at,
      open_count = excluded.open_count
  `);
  _stmtUpsertReadHistory.run(username, bookId, opened, count);
  // An opened book leaves «Хочу прочитать» (Android reports opens through this path).
  db.prepare('DELETE FROM want_to_read WHERE username = ? AND book_id = ?').run(username, bookId);
  touchUserReaderRevision(username, 'reading_history_rev');
}

let _stmtGetReaderBookmarks = null;
export function getReaderBookmarks(username, bookId) {
  _stmtGetReaderBookmarks ??= db.prepare('SELECT id, position, title, created_at AS createdAt FROM reader_bookmarks WHERE username = ? AND book_id = ? ORDER BY created_at');
  return _stmtGetReaderBookmarks.all(username, bookId);
}

let _stmtAllReaderBm = null;
export function getAllReaderBookmarks(username, limit = 10) {
  _stmtAllReaderBm ??= db.prepare(`
    SELECT rb.id, rb.book_id AS bookId, rb.position, rb.title AS label, rb.created_at AS createdAt,
           b.title AS bookTitle, b.authors
    FROM reader_bookmarks rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ?
    ORDER BY rb.created_at DESC
    LIMIT ?
  `);
  return _stmtAllReaderBm.all(username, limit);
}

let _stmtAllReaderBmPage = null;
let _stmtAllReaderBmCount = null;
export function getAllReaderBookmarksPage(username, { page = 1, pageSize = 100 } = {}) {
  const safePageNum = Math.max(1, Math.floor(Number(page) || 1));
  const size = Math.min(500, Math.max(1, Math.floor(Number(pageSize) || 100)));
  const offset = (safePageNum - 1) * size;
  _stmtAllReaderBmPage ??= db.prepare(`
    SELECT rb.id, rb.book_id AS bookId, rb.position, rb.title AS label, rb.created_at AS createdAt,
           b.title AS bookTitle, b.authors, b.ext
    FROM reader_bookmarks rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ?
    ORDER BY rb.created_at DESC
    LIMIT ? OFFSET ?
  `);
  _stmtAllReaderBmCount ??= db.prepare(`
    SELECT COUNT(*) AS n
    FROM reader_bookmarks rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ?
  `);
  const items = _stmtAllReaderBmPage.all(username, size, offset);
  const total = _stmtAllReaderBmCount.get(username)?.n || 0;
  return { items, total, page: safePageNum, pageSize: size };
}

let _stmtAddReaderBm = null;
let _stmtFindReaderBmByPosition = null;
/** A double tap / retried POST with the same position is idempotent: one row, the same id back. */
export function addReaderBookmark(username, bookId, position, title) {
  const anchor = String(position);
  _stmtAddReaderBm ??= db.prepare(`
    INSERT INTO reader_bookmarks (username, book_id, position, title)
    SELECT ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM reader_bookmarks WHERE username = ? AND book_id = ? AND position = ?)
  `);
  const info = _stmtAddReaderBm.run(username, bookId, anchor, String(title || ''), username, bookId, anchor);
  if (info.changes > 0) {
    touchReaderBookRevision(username, bookId, 'bookmarks_rev');
    return info.lastInsertRowid;
  }
  _stmtFindReaderBmByPosition ??= db.prepare(
    'SELECT id FROM reader_bookmarks WHERE username = ? AND book_id = ? AND position = ? ORDER BY id LIMIT 1'
  );
  return _stmtFindReaderBmByPosition.get(username, bookId, anchor)?.id ?? null;
}

let _stmtDelReaderBm = null;
/** @returns {boolean} true when a row was actually deleted (routes answer 404 otherwise). */
export function deleteReaderBookmark(id, username, bookId = null) {
  _stmtDelReaderBm ??= db.prepare(`
    DELETE FROM reader_bookmarks
    WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)
    RETURNING book_id
  `);
  const row = _stmtDelReaderBm.get(id, username, bookId, bookId);
  if (!row) return false;
  if (row.book_id) touchReaderBookRevision(username, row.book_id, 'bookmarks_rev');
  return true;
}

export function updateReaderBookmarkTitle(id, username, title, bookId = null) {
  const row = db.prepare(`
    UPDATE reader_bookmarks SET title = ?
    WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)
    RETURNING book_id
  `).get(String(title || ''), id, username, bookId, bookId);
  if (!row) return false;
  touchReaderBookRevision(username, row.book_id, 'bookmarks_rev');
  return true;
}

/* ── Аннотации читалки (выделения и заметки) ──────────────────────── */
db.exec(`CREATE TABLE IF NOT EXISTS reader_annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  book_id TEXT NOT NULL,
  cfi TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'yellow',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_reader_annotations_user_book ON reader_annotations(username, book_id)`);

let _stmtGetReaderAnnotations = null;
export function getReaderAnnotations(username, bookId) {
  _stmtGetReaderAnnotations ??= db.prepare('SELECT id, cfi, text, note, color, created_at AS createdAt FROM reader_annotations WHERE username = ? AND book_id = ? ORDER BY created_at');
  return _stmtGetReaderAnnotations.all(username, bookId);
}

/** Последние аннотации пользователя по всем книгам (для страницы профиля). */
let _stmtAllReaderAnnotations = null;
export function getAllReaderAnnotations(username, limit = 10) {
  _stmtAllReaderAnnotations ??= db.prepare(`
    SELECT ra.id, ra.book_id AS bookId, ra.cfi, ra.text, ra.note, ra.color, ra.created_at AS createdAt,
           b.title AS bookTitle, b.authors
    FROM reader_annotations ra
    JOIN active_books b ON b.id = ra.book_id
    WHERE ra.username = ?
    ORDER BY ra.created_at DESC
    LIMIT ?
  `);
  return _stmtAllReaderAnnotations.all(username, limit);
}

let _stmtAllReaderAnnPage = null;
let _stmtAllReaderAnnCount = null;
export function getAllReaderAnnotationsPage(username, { page = 1, pageSize = 100 } = {}) {
  const safePageNum = Math.max(1, Math.floor(Number(page) || 1));
  const size = Math.min(500, Math.max(1, Math.floor(Number(pageSize) || 100)));
  const offset = (safePageNum - 1) * size;
  _stmtAllReaderAnnPage ??= db.prepare(`
    SELECT ra.id, ra.book_id AS bookId, ra.cfi, ra.text, ra.note, ra.color, ra.created_at AS createdAt,
           b.title AS bookTitle, b.authors, b.ext
    FROM reader_annotations ra
    JOIN active_books b ON b.id = ra.book_id
    WHERE ra.username = ?
    ORDER BY ra.created_at DESC
    LIMIT ? OFFSET ?
  `);
  _stmtAllReaderAnnCount ??= db.prepare(`
    SELECT COUNT(*) AS n
    FROM reader_annotations ra
    JOIN active_books b ON b.id = ra.book_id
    WHERE ra.username = ?
  `);
  const items = _stmtAllReaderAnnPage.all(username, size, offset);
  const total = _stmtAllReaderAnnCount.get(username)?.n || 0;
  return { items, total, page: safePageNum, pageSize: size };
}

export const READER_ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'underline'];
const ANNOTATION_COLOR_RANK_SQL = `CASE ra.color WHEN 'yellow' THEN 0 WHEN 'green' THEN 1 WHEN 'blue' THEN 2 WHEN 'pink' THEN 3 WHEN 'underline' THEN 4 ELSE 5 END`;
const ANNOTATION_QUERY_MAX_IDS = 5000;

function normalizeAnnotationIds(ids) {
  if (!Array.isArray(ids)) return null;
  const out = [];
  for (const raw of ids) {
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0) out.push(id);
    if (out.length >= ANNOTATION_QUERY_MAX_IDS) break;
  }
  return out;
}

function annotationFilterSql(username, { color = '', bookId = '', q = '', ids = null } = {}, { skipColor = false } = {}) {
  const where = ['ra.username = ?'];
  const params = [username];
  if (!skipColor && READER_ANNOTATION_COLORS.includes(color)) {
    where.push('ra.color = ?');
    params.push(color);
  }
  if (bookId) {
    where.push('ra.book_id = ?');
    params.push(String(bookId));
  }
  const needle = String(q || '').trim().toLowerCase().slice(0, 200);
  if (needle) {
    const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(`(lower_unicode(ra.text) LIKE ? ESCAPE '\\' OR lower_unicode(ra.note) LIKE ? ESCAPE '\\' OR lower_unicode(b.title) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like);
  }
  const idList = normalizeAnnotationIds(ids);
  if (idList) {
    if (idList.length) {
      where.push(`ra.id IN (${idList.map(() => '?').join(',')})`);
      params.push(...idList);
    } else {
      where.push('0');
    }
  }
  return { where: where.join(' AND '), params };
}

/**
 * Заметки пользователя с фильтрами (цвет, книга, текст, id) и сортировкой; книги/цвета идут подряд для группировки.
 * `limit` > 0 — без пагинации (экспорт).
 */
export function queryReaderAnnotations(username, {
  color = '', bookId = '', q = '', ids = null, sort = 'new', group = 'book', page = 1, pageSize = 50, limit = 0
} = {}) {
  const { where, params } = annotationFilterSql(username, { color, bookId, q, ids });
  const bookEdge = (fn) => `(SELECT ${fn}(x.created_at) FROM reader_annotations x WHERE x.username = ra.username AND x.book_id = ra.book_id)`;
  const oldestFirst = sort === 'old';
  const inBook = oldestFirst || sort === 'title' ? 'ra.created_at ASC, ra.id ASC' : 'ra.created_at DESC, ra.id DESC';
  let orderBy;
  if (group === 'color') {
    orderBy = `${ANNOTATION_COLOR_RANK_SQL}, ${sort === 'title' ? 'b.title COLLATE NOCASE, ra.created_at ASC, ra.id ASC' : inBook}`;
  } else if (sort === 'title') {
    orderBy = `b.title COLLATE NOCASE, ra.book_id, ${inBook}`;
  } else {
    orderBy = `${bookEdge(oldestFirst ? 'MIN' : 'MAX')} ${oldestFirst ? 'ASC' : 'DESC'}, ra.book_id, ${inBook}`;
  }
  const safePageNum = Math.max(1, Math.floor(Number(page) || 1));
  const size = limit > 0
    ? Math.min(ANNOTATION_QUERY_MAX_IDS, Math.floor(limit))
    : Math.min(200, Math.max(1, Math.floor(Number(pageSize) || 50)));
  const offset = limit > 0 ? 0 : (safePageNum - 1) * size;
  const from = `FROM reader_annotations ra JOIN active_books b ON b.id = ra.book_id WHERE ${where}`;
  const items = db.prepare(`
    SELECT ra.id, ra.book_id AS bookId, ra.cfi, ra.text, ra.note, ra.color, ra.created_at AS createdAt,
           b.title AS bookTitle, b.authors, b.ext
    ${from}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `).all(...params, size, offset);
  const total = db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...params)?.n || 0;
  return { items, total, page: safePageNum, pageSize: size };
}

/** Счётчики по цветам (с учётом книги и поиска, без фильтра цвета) и список книг с заметками — для панели фильтров. */
export function getReaderAnnotationFacets(username, { bookId = '', q = '' } = {}) {
  const { where, params } = annotationFilterSql(username, { bookId, q }, { skipColor: true });
  const rows = db.prepare(`
    SELECT ra.color AS color, COUNT(*) AS n
    FROM reader_annotations ra JOIN active_books b ON b.id = ra.book_id
    WHERE ${where}
    GROUP BY ra.color
  `).all(...params);
  const colorCounts = { all: 0 };
  for (const color of READER_ANNOTATION_COLORS) colorCounts[color] = 0;
  for (const row of rows) {
    colorCounts.all += row.n;
    if (row.color in colorCounts) colorCounts[row.color] = row.n;
  }
  const books = db.prepare(`
    SELECT ra.book_id AS bookId, b.title AS title, COUNT(*) AS n
    FROM reader_annotations ra JOIN active_books b ON b.id = ra.book_id
    WHERE ra.username = ?
    GROUP BY ra.book_id
    ORDER BY b.title COLLATE NOCASE
    LIMIT 300
  `).all(username);
  return { colorCounts, books };
}

function touchAnnotationBooks(username, bookIds) {
  for (const bookId of new Set(bookIds)) touchReaderBookRevision(username, bookId, 'annotations_rev');
}

/** Удаляет заметки пользователя по id (чужие id игнорируются); возвращает число удалённых. */
export const deleteReaderAnnotationsBulk = db.transaction((username, ids) => {
  const list = normalizeAnnotationIds(ids) || [];
  if (!list.length) return 0;
  const marks = list.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, book_id FROM reader_annotations WHERE username = ? AND id IN (${marks})`).all(username, ...list);
  if (!rows.length) return 0;
  db.prepare(`DELETE FROM reader_annotations WHERE username = ? AND id IN (${marks})`).run(username, ...list);
  touchAnnotationBooks(username, rows.map((r) => r.book_id));
  return rows.length;
});

/** Меняет цвет заметок пользователя по id; возвращает число изменённых. */
export const setReaderAnnotationsColorBulk = db.transaction((username, ids, color) => {
  if (!READER_ANNOTATION_COLORS.includes(color)) return 0;
  const list = normalizeAnnotationIds(ids) || [];
  if (!list.length) return 0;
  const marks = list.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, book_id FROM reader_annotations WHERE username = ? AND id IN (${marks})`).all(username, ...list);
  if (!rows.length) return 0;
  db.prepare(`UPDATE reader_annotations SET color = ? WHERE username = ? AND id IN (${marks})`).run(color, username, ...list);
  touchAnnotationBooks(username, rows.map((r) => r.book_id));
  return rows.length;
});

let _stmtAddReaderAnnotation = null;
let _stmtFindReaderAnnotationByCfi = null;
/** A retried POST with the same (book, cfi) is idempotent: one row, the same id back. */
export function addReaderAnnotation(username, bookId, cfi, text, note, color) {
  const anchor = String(cfi);
  _stmtAddReaderAnnotation ??= db.prepare(`
    INSERT INTO reader_annotations (username, book_id, cfi, text, note, color)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM reader_annotations WHERE username = ? AND book_id = ? AND cfi = ?)
  `);
  const info = _stmtAddReaderAnnotation.run(
    username, bookId, anchor, String(text || ''), String(note || ''), String(color || 'yellow'),
    username, bookId, anchor
  );
  if (info.changes > 0) {
    touchReaderBookRevision(username, bookId, 'annotations_rev');
    return info.lastInsertRowid;
  }
  _stmtFindReaderAnnotationByCfi ??= db.prepare(
    'SELECT id FROM reader_annotations WHERE username = ? AND book_id = ? AND cfi = ? ORDER BY id LIMIT 1'
  );
  return _stmtFindReaderAnnotationByCfi.get(username, bookId, anchor)?.id ?? null;
}

let _stmtUpdateReaderAnnotation = null;
/** @returns {boolean} false when the annotation does not exist for this user (routes answer 404). */
export function updateReaderAnnotation(id, username, { note, color } = {}, bookId = null) {
  if (note === undefined && color === undefined) {
    return Boolean(db.prepare('SELECT 1 FROM reader_annotations WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)')
      .get(id, username, bookId, bookId));
  }
  _stmtUpdateReaderAnnotation ??= db.prepare(`
    UPDATE reader_annotations SET note = COALESCE(?, note), color = COALESCE(?, color)
    WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)
    RETURNING book_id
  `);
  const row = _stmtUpdateReaderAnnotation.get(
    note === undefined ? null : String(note), color === undefined ? null : String(color),
    id, username, bookId, bookId
  );
  if (!row) return false;
  if (row.book_id) touchReaderBookRevision(username, row.book_id, 'annotations_rev');
  return true;
}

let _stmtDelReaderAnnotation = null;
/** @returns {boolean} true when a row was actually deleted (routes answer 404 otherwise). */
export function deleteReaderAnnotation(id, username, bookId = null) {
  _stmtDelReaderAnnotation ??= db.prepare(`
    DELETE FROM reader_annotations
    WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)
    RETURNING book_id
  `);
  const row = _stmtDelReaderAnnotation.get(id, username, bookId, bookId);
  if (!row) return false;
  if (row.book_id) touchReaderBookRevision(username, row.book_id, 'annotations_rev');
  return true;
}

function normalizeUiBrowseView(value) {
  return String(value || '').toLowerCase() === 'list' ? 'list' : 'grid';
}

let _stmtGetBrowseViewPrefs = null;
export function getUserBrowseViewPrefs(username) {
  _stmtGetBrowseViewPrefs ??= db.prepare(`
    SELECT COALESCE(ui_home_view, 'grid') AS homeView,
           COALESCE(ui_catalog_view, 'grid') AS catalogView
    FROM users WHERE username = ?
  `);
  const row = _stmtGetBrowseViewPrefs.get(username);
  return {
    homeView: normalizeUiBrowseView(row?.homeView),
    catalogView: normalizeUiBrowseView(row?.catalogView)
  };
}

let _stmtGetContentLangs = null;
export function getUserContentLangsRaw(username) {
  const name = String(username || '').trim();
  if (!name) return '';
  _stmtGetContentLangs ??= db.prepare(`SELECT COALESCE(content_langs, '') AS contentLangs FROM users WHERE username = ?`);
  return _stmtGetContentLangs.get(name)?.contentLangs || '';
}

let _stmtSetContentLangs = null;
export function setUserContentLangsRaw(username, value) {
  const user = getUserByUsername(username);
  if (!user) throw new Error('User not found');
  _stmtSetContentLangs ??= db.prepare('UPDATE users SET content_langs = ? WHERE username = ?');
  _stmtSetContentLangs.run(String(value || ''), username);
}

/* «Скрыть прочитанное» in catalog lists: one per-account switch, shared by the web and the Android app. */
let _stmtGetHideRead = null;
export function getUserHideRead(username) {
  const name = String(username || '').trim();
  if (!name) return false;
  try {
    _stmtGetHideRead ??= db.prepare('SELECT hide_read AS hideRead FROM users WHERE username = ?');
    return Number(_stmtGetHideRead.get(name)?.hideRead) === 1;
  } catch {
    return false; // schema not migrated yet (initDb not run)
  }
}

let _stmtSetHideRead = null;
export function setUserHideRead(username, hide) {
  _stmtSetHideRead ??= db.prepare('UPDATE users SET hide_read = ? WHERE username = ?');
  _stmtSetHideRead.run(hide ? 1 : 0, String(username || ''));
}

/** Preferred download format (fb2, fb2zip, epub, …); '' = ask every time. */
let _stmtGetDownloadFormat = null;
export function getUserDownloadFormat(username) {
  const name = String(username || '').trim();
  if (!name) return '';
  try {
    _stmtGetDownloadFormat ??= db.prepare('SELECT download_format AS f FROM users WHERE username = ?');
    return String(_stmtGetDownloadFormat.get(name)?.f || '');
  } catch {
    return '';
  }
}

let _stmtSetDownloadFormat = null;
export function setUserDownloadFormat(username, format) {
  _stmtSetDownloadFormat ??= db.prepare('UPDATE users SET download_format = ? WHERE username = ?');
  _stmtSetDownloadFormat.run(String(format || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12), String(username || ''));
}

/** Home page layout JSON (`src/home-layout.js`); '' = default order, nothing hidden. */
let _stmtGetHomeLayout = null;
export function getUserHomeLayoutRaw(username) {
  const name = String(username || '').trim();
  if (!name) return '';
  try {
    _stmtGetHomeLayout ??= db.prepare('SELECT home_layout AS l FROM users WHERE username = ?');
    return String(_stmtGetHomeLayout.get(name)?.l || '');
  } catch {
    return '';
  }
}

let _stmtSetHomeLayout = null;
export function setUserHomeLayoutRaw(username, json) {
  _stmtSetHomeLayout ??= db.prepare('UPDATE users SET home_layout = ? WHERE username = ?');
  _stmtSetHomeLayout.run(String(json || '').slice(0, 2000), String(username || ''));
}

/** Weekly Telegram digest of «Новое у любимых». */
let _stmtGetTelegramDigest = null;
export function getUserTelegramDigest(username) {
  _stmtGetTelegramDigest ??= db.prepare('SELECT telegram_digest AS d FROM users WHERE username = ?');
  return Number(_stmtGetTelegramDigest.get(String(username || ''))?.d) === 1;
}

let _stmtSetTelegramDigest = null;
export function setUserTelegramDigest(username, on) {
  _stmtSetTelegramDigest ??= db.prepare('UPDATE users SET telegram_digest = ? WHERE username = ?');
  _stmtSetTelegramDigest.run(on ? 1 : 0, String(username || ''));
}

let _stmtSetBrowseViewPrefs = null;
export function setUserBrowseViewPrefs(username, { homeView, catalogView } = {}) {
  const user = getUserByUsername(username);
  if (!user) throw new Error('User not found');
  _stmtSetBrowseViewPrefs ??= db.prepare(
    'UPDATE users SET ui_home_view = ?, ui_catalog_view = ? WHERE username = ?'
  );
  _stmtSetBrowseViewPrefs.run(
    normalizeUiBrowseView(homeView),
    normalizeUiBrowseView(catalogView),
    username
  );
}

let _stmtGetEreaderEmail = null;
export function getEreaderEmail(username) {
  _stmtGetEreaderEmail ??= db.prepare('SELECT ereader_email FROM users WHERE username = ?');
  const row = _stmtGetEreaderEmail.get(username);
  return row?.ereader_email || '';
}

let _stmtSetEreaderEmail = null;
export function setUserEreaderEmail(username, email) {
  const user = getUserByUsername(username);
  if (!user) throw new Error('User not found');
  _stmtSetEreaderEmail ??= db.prepare('UPDATE users SET ereader_email = ? WHERE username = ?');
  _stmtSetEreaderEmail.run(String(email || '').trim(), username);
}

/** Валидирует адрес аккаунта (`users.email`): '' = очистить; возвращает нормализованный адрес. */
export function assertAccountEmailAvailable(username, email) {
  const raw = String(email || '').trim();
  if (!raw) return '';
  const normalized = normalizeLookupEmail(raw);
  if (!normalized) throw new Error('Invalid email');
  const owner = getUserByEmail(normalized);
  if (owner && owner.username !== username) throw new Error('Email already in use');
  return normalized;
}

let _stmtSetAccountEmail = null;
export function setUserAccountEmail(username, email) {
  if (!getUserByUsername(username)) throw new Error('User not found');
  const normalized = assertAccountEmailAvailable(username, email);
  _stmtSetAccountEmail ??= db.prepare('UPDATE users SET email = ? WHERE username = ?');
  _stmtSetAccountEmail.run(normalized, username);
  return normalized;
}

export function setEreaderEmail(username, email) {
  const user = getUserByUsername(username);
  if (!user) throw new Error('User not found');
  if (!isEreaderEmailAllowedForUser(user)) throw new Error('E-reader email access denied');
  setUserEreaderEmail(username, email);
}

let _stmtRecordUserDownload = null;
let _stmtGetUserDownloadedBooks = null;

/** Фиксирует скачивание или отправку книги пользователем для учёта в рекомендациях. */
export function recordUserDownload(username, bookId) {
  const user = String(username || '').trim();
  const id = String(bookId || '').trim();
  if (!user || !id) return false;
  _stmtRecordUserDownload ??= db.prepare(`
    INSERT INTO user_downloads (username, book_id, downloaded_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(username, book_id) DO UPDATE SET downloaded_at = CURRENT_TIMESTAMP
  `);
  return _stmtRecordUserDownload.run(user, id).changes > 0;
}

/** Последние скачанные пользователем книги (для рекомендаций). */
export function getUserDownloadedBooks(username, limit = 50) {
  const user = String(username || '').trim();
  if (!user) return [];
  const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
  _stmtGetUserDownloadedBooks ??= db.prepare(`
    SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
           b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName
    FROM user_downloads ud
    JOIN active_books b ON b.id = ud.book_id
    WHERE ud.username = ?
    ORDER BY ud.downloaded_at DESC
    LIMIT ?
  `);
  return _stmtGetUserDownloadedBooks.all(user, lim);
}

export function getReadBooks(username, sort = 'title', order = '') {
  const orderMap = {
    title: 'b.title COLLATE NOCASE ASC',
    author: `COALESCE(b.authors, '') COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC`,
    date: 'rb.created_at DESC',
    rating: 'b.lib_rate DESC, b.title_sort ASC'
  };
  let orderBy = orderMap[sort] || orderMap.title;
  if (order === 'asc' || order === 'desc') {
    const firstMatch = orderBy.match(/\b(ASC|DESC)\b/);
    const natural = firstMatch ? firstMatch[1] : 'ASC';
    if (natural !== order.toUpperCase()) {
      orderBy = orderBy.replace(/\bASC\b/, '#ASC#').replace(/\bDESC\b/, '#DESC#')
        .replace('#ASC#', 'DESC').replace('#DESC#', 'ASC');
    }
  }
  return db.prepare(`
    SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
           b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName
    FROM read_books rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ?
    ORDER BY ${orderBy}
  `).all(username);
}

let _stmtReadBooksCount = null;
export function getReadBooksCount(username) {
  _stmtReadBooksCount ??= db.prepare('SELECT COUNT(*) AS cnt FROM read_books rb JOIN active_books b ON b.id = rb.book_id WHERE rb.username = ?');
  const row = _stmtReadBooksCount.get(username);
  return row?.cnt || 0;
}

/* ── Per-user read status cache (short TTL, invalidated on toggle) ── */
const _readCache = new Map();  // username → { ids: Set, series: Set|null (lazy), expiresAt }
const READ_CACHE_TTL_MS = 30 * 60_000; // 30 мин (инвалидируется invalidateReadCache при действиях юзера)
let _stmtReadIds = null;
let _stmtReadSeries = null;

function _ensureReadStmts() {
  if (!_stmtReadIds) {
    _stmtReadIds = db.prepare('SELECT rb.book_id FROM read_books rb JOIN active_books b ON b.id = rb.book_id WHERE rb.username = ?');
  }
  if (!_stmtReadSeries) {
    _stmtReadSeries = db.prepare(`
      WITH candidate_series AS (
        SELECT DISTINCT sc.id AS series_id, sc.name AS series_name
        FROM read_books rb
        JOIN book_series bs ON bs.book_id = rb.book_id
        JOIN series_catalog sc ON sc.id = bs.series_id
        WHERE rb.username = ?
      )
      SELECT cs.series_name
      FROM candidate_series cs
      WHERE NOT EXISTS (
        SELECT 1 FROM book_series bs2
        JOIN active_books ab2 ON ab2.id = bs2.book_id
        WHERE bs2.series_id = cs.series_id
          AND NOT EXISTS (
            SELECT 1 FROM read_books rb2 WHERE rb2.username = ? AND rb2.book_id = bs2.book_id
          )
      )
    `);
  }
}

function _getCachedRead(username) {
  const c = _readCache.get(username);
  if (c && Date.now() < c.expiresAt) return c;
  _readCache.delete(username);
  return null;
}

/* The fully-read series set is the expensive half (every book of every series the user touched is checked).
   Only the series view needs it, so it is built lazily and the cheap id set is cached on its own. */
function _buildReadCache(username) {
  _ensureReadStmts();
  const rows = _stmtReadIds.all(username);
  const ids = new Set(rows.map((r) => r.book_id));
  const entry = { ids, series: null, expiresAt: Date.now() + READ_CACHE_TTL_MS };
  _readCache.set(username, entry);
  // Evict oldest if too many users cached
  if (_readCache.size > 200) {
    const oldest = _readCache.keys().next().value;
    if (oldest !== undefined) _readCache.delete(oldest);
  }
  return entry;
}

function _readSeriesOf(entry, username) {
  if (!entry.series) {
    _ensureReadStmts();
    const sRows = _stmtReadSeries.all(username, username);
    entry.series = new Set(sRows.map((r) => String(r.series_name || '')).filter(Boolean));
  }
  return entry.series;
}

export function invalidateReadCache(username) {
  if (username) _readCache.delete(username);
}

export function getReadBookIdSet(username) {
  if (!username) return new Set();
  const c = _getCachedRead(username);
  return c ? c.ids : _buildReadCache(username).ids;
}

export function getFullyReadSeriesNames(username) {
  if (!username) return new Set();
  const c = _getCachedRead(username);
  return _readSeriesOf(c || _buildReadCache(username), username);
}

let _stmtUserStats = null;

function _ensureUserStatsStmt() {
  if (!_stmtUserStats) {
    _stmtUserStats = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM reading_history rh
          JOIN active_books b ON b.id = rh.book_id
          WHERE rh.username = ?
            AND NOT EXISTS (
              SELECT 1 FROM read_books rb
              WHERE rb.username = rh.username AND rb.book_id = rh.book_id
            )
        ) AS readingCount,
        (SELECT COUNT(*) FROM bookmarks bk WHERE bk.username = ? AND EXISTS (SELECT 1 FROM books bb WHERE bb.id = bk.book_id)) AS bookmarkCount,
        (SELECT COUNT(*) FROM read_books rb2 JOIN active_books ab2 ON ab2.id = rb2.book_id WHERE rb2.username = ?) AS readBooksCount,
        (SELECT COUNT(*) FROM favorite_authors WHERE username = ?) AS favoriteAuthorsCount,
        (SELECT COUNT(*) FROM favorite_series WHERE username = ?) AS favoriteSeriesCount,
        (SELECT COUNT(*) FROM shelves WHERE username = ?) AS shelvesCount,
        (SELECT COUNT(*) FROM smart_shelves WHERE username = ?) AS smartShelvesCount,
        (SELECT COUNT(*) FROM reader_bookmarks rbm JOIN active_books ab3 ON ab3.id = rbm.book_id WHERE rbm.username = ?) AS readerBookmarksCount,
        (SELECT COUNT(*) FROM reader_annotations ra JOIN active_books ab4 ON ab4.id = ra.book_id WHERE ra.username = ?) AS readerAnnotationsCount,
        (SELECT created_at FROM users WHERE username = ?) AS createdAt,
        (SELECT COUNT(*) FROM want_to_read w JOIN active_books ab5 ON ab5.id = w.book_id
          WHERE w.username = ?
            AND NOT EXISTS (SELECT 1 FROM read_books rb5 WHERE rb5.username = w.username AND rb5.book_id = w.book_id)
            AND NOT EXISTS (SELECT 1 FROM reading_history rh5 WHERE rh5.username = w.username AND rh5.book_id = w.book_id)
        ) AS wantCount,
        (SELECT COUNT(*) FROM book_ratings br6 JOIN active_books ab6 ON ab6.id = br6.book_id WHERE br6.username = ?) AS ratedCount
    `);
  }
  return _stmtUserStats;
}

export function getUserStats(username) {
  const row = _ensureUserStatsStmt().get(username, username, username, username, username, username, username, username, username, username, username, username);
  return {
    readingCount: row?.readingCount || 0,
    bookmarkCount: row?.bookmarkCount || 0,
    readBooksCount: row?.readBooksCount || 0,
    favoriteAuthorsCount: row?.favoriteAuthorsCount || 0,
    favoriteSeriesCount: row?.favoriteSeriesCount || 0,
    shelvesCount: row?.shelvesCount || 0,
    smartShelvesCount: row?.smartShelvesCount || 0,
    readerBookmarksCount: row?.readerBookmarksCount || 0,
    readerAnnotationsCount: row?.readerAnnotationsCount || 0,
    wantCount: row?.wantCount || 0,
    ratedCount: row?.ratedCount || 0,
    createdAt: row?.createdAt || null
  };
}

let _stmtReadByYear = null;
let _stmtReadTopAuthors = null;
let _stmtReadTopGenres = null;
/** Статистика профиля по «Прочитанному»: по годам, топ авторов и жанров (read_books одного пользователя — небольшая выборка). */
export function getUserReadingStats(username) {
  _stmtReadByYear ??= db.prepare(`
    SELECT substr(rb.created_at, 1, 4) AS year, COUNT(*) AS count
    FROM read_books rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ? AND substr(rb.created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    GROUP BY year
    ORDER BY year DESC
    LIMIT 8
  `);
  _stmtReadTopAuthors ??= db.prepare(`
    SELECT a.name AS name, a.display_name AS displayName, COUNT(*) AS count
    FROM read_books rb
    JOIN active_books b ON b.id = rb.book_id
    JOIN book_authors ba ON ba.book_id = rb.book_id
    JOIN authors a ON a.id = ba.author_id
    WHERE rb.username = ?
    GROUP BY a.id
    ORDER BY count DESC, a.name
    LIMIT 5
  `);
  _stmtReadTopGenres ??= db.prepare(`
    SELECT g.name AS name, COUNT(*) AS count
    FROM read_books rb
    JOIN active_books b ON b.id = rb.book_id
    JOIN book_genres bg ON bg.book_id = rb.book_id
    JOIN genres_catalog g ON g.id = bg.genre_id
    WHERE rb.username = ?
    GROUP BY g.id
    ORDER BY count DESC, g.name
    LIMIT 5
  `);
  const year = new Date().getFullYear();
  _stmtReadByMonth ??= db.prepare(`
    SELECT CAST(substr(rb.created_at, 6, 2) AS INTEGER) AS month, COUNT(*) AS count
    FROM read_books rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ? AND substr(rb.created_at, 1, 4) = ?
    GROUP BY month
  `);
  const byMonth = Array.from({ length: 12 }, () => 0);
  for (const row of _stmtReadByMonth.all(username, String(year))) {
    if (row.month >= 1 && row.month <= 12) byMonth[row.month - 1] = Number(row.count) || 0;
  }
  return {
    year,
    goal: getReadingGoal(username, year),
    readThisYear: byMonth.reduce((sum, n) => sum + n, 0),
    byMonth,
    readByYear: _stmtReadByYear.all(username),
    topAuthors: _stmtReadTopAuthors.all(username),
    topGenres: withGenreNameEn(_stmtReadTopGenres.all(username).map((g) => ({ ...g, displayName: formatGenreLabel(g.name) })))
  };
}

let _yearReviewStmts = null;
const YEAR_REVIEW_COVERS = 60;

/**
 * «Итоги года» (web /library/year, Android profile): what one user read in `year` — read_books of one
 * user, a small set, every query starts from `rb.username`. Books are plain `{ id, title, authors }`;
 * the caller adds cover tones.
 */
export function getUserYearReview(username, year = new Date().getFullYear()) {
  /* 'all' = every year: the same picture with a bar per year instead of a bar per month */
  const allTime = year === 'all';
  const y = allTime ? '' : String(Math.trunc(Number(year)) || new Date().getFullYear());
  _yearReviewStmts ??= {
    books: db.prepare(`
      SELECT b.id AS id, b.title AS title, b.authors AS authors, rb.created_at AS readAt
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
      ORDER BY rb.created_at DESC, b.id
    `),
    authors: db.prepare(`
      SELECT a.name AS name, COALESCE(a.display_name, a.name) AS displayName, COUNT(*) AS count
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      JOIN book_authors ba ON ba.book_id = rb.book_id
      JOIN authors a ON a.id = ba.author_id
      WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
      GROUP BY a.id ORDER BY count DESC, a.name LIMIT 5
    `),
    genres: db.prepare(`
      SELECT g.name AS name, COUNT(*) AS count
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      JOIN book_genres bg ON bg.book_id = rb.book_id
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
      GROUP BY g.id ORDER BY count DESC, g.name LIMIT 5
    `),
    series: db.prepare(`
      SELECT sc.name AS name, COALESCE(sc.display_name, sc.name) AS displayName, COUNT(*) AS count
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      JOIN book_series bs ON bs.book_id = rb.book_id
      JOIN series_catalog sc ON sc.id = bs.series_id
      WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
      GROUP BY sc.id HAVING count > 1 ORDER BY count DESC, sc.name LIMIT 3
    `),
    ratings: db.prepare(`
      SELECT br.book_id AS id, br.rating AS rating
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      JOIN book_ratings br ON br.username = rb.username AND br.book_id = rb.book_id
      WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
      ORDER BY br.rating DESC, rb.created_at DESC
    `),
    years: db.prepare(`
      SELECT DISTINCT substr(rb.created_at, 1, 4) AS year
      FROM read_books rb
      WHERE rb.username = ? AND substr(rb.created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
      ORDER BY year DESC
      LIMIT 20
    `),
  };
  const books = _yearReviewStmts.books.all(username, y, y);
  const byMonth = Array.from({ length: 12 }, () => 0);
  for (const book of books) {
    const month = Number(String(book.readAt || '').slice(5, 7));
    if (month >= 1 && month <= 12) byMonth[month - 1] += 1;
  }
  const busiest = byMonth.reduce((best, n, i) => (n > byMonth[best] ? i : best), 0);
  /* all-time: books per year, oldest first (≤ 12 latest years) */
  const perYear = new Map();
  for (const book of books) {
    const by = Number(String(book.readAt || '').slice(0, 4));
    if (by >= 1900) perYear.set(by, (perYear.get(by) || 0) + 1);
  }
  const byYear = [...perYear.entries()].sort((a, b) => a[0] - b[0]).slice(-12).map(([yr, count]) => ({ year: yr, count }));
  const ratings = _yearReviewStmts.ratings.all(username, y, y);
  const brief = (b) => (b ? { id: b.id, title: b.title, authors: b.authors || '' } : null);
  const byId = new Map(books.map((b) => [b.id, b]));
  return {
    year: allTime ? 'all' : Number(y),
    allTime,
    total: books.length,
    goal: allTime ? 0 : getReadingGoal(username, Number(y)),
    byMonth: allTime ? null : byMonth,
    busiestMonth: !allTime && books.length ? busiest + 1 : null,
    byYear: allTime ? byYear : null,
    busiestYear: allTime && byYear.length ? byYear.reduce((best, r) => (r.count > best.count ? r : best)).year : null,
    first: brief(books[books.length - 1]),
    last: brief(books[0]),
    covers: books.slice(0, YEAR_REVIEW_COVERS).map(brief),
    topAuthors: _yearReviewStmts.authors.all(username, y, y),
    topGenres: withGenreNameEn(_yearReviewStmts.genres.all(username, y, y).map((g) => ({ ...g, displayName: formatGenreLabel(g.name) }))),
    topSeries: _yearReviewStmts.series.all(username, y, y),
    ratedCount: ratings.length,
    averageRating: ratings.length ? Math.round((ratings.reduce((sum, r) => sum + r.rating, 0) / ratings.length) * 10) / 10 : null,
    favorite: ratings.length && ratings[0].rating >= 4 ? brief(byId.get(ratings[0].id)) : null,
    years: _yearReviewStmts.years.all(username).map((r) => Number(r.year)),
  };
}

let _stmtReadByMonth = null;
let _stmtGetReadingGoal = null;
let _stmtSetReadingGoal = null;
let _stmtDeleteReadingGoal = null;

/** Books-per-year goal; 0 = none. */
export function getReadingGoal(username, year = new Date().getFullYear()) {
  _stmtGetReadingGoal ??= db.prepare('SELECT goal FROM reading_goals WHERE username = ? AND year = ?');
  return Number(_stmtGetReadingGoal.get(String(username || ''), Number(year))?.goal) || 0;
}

/** goal ≤ 0 removes it; clamps to 1–1000. */
export function setReadingGoal(username, year, goal) {
  const y = Math.floor(Number(year));
  const g = Math.floor(Number(goal) || 0);
  if (!Number.isFinite(y) || y < 1900 || y > 3000) throw new Error('Invalid year');
  if (g <= 0) {
    _stmtDeleteReadingGoal ??= db.prepare('DELETE FROM reading_goals WHERE username = ? AND year = ?');
    _stmtDeleteReadingGoal.run(String(username || ''), y);
    return 0;
  }
  const value = Math.min(1000, g);
  _stmtSetReadingGoal ??= db.prepare(`
    INSERT INTO reading_goals (username, year, goal) VALUES (?, ?, ?)
    ON CONFLICT(username, year) DO UPDATE SET goal = excluded.goal
  `);
  _stmtSetReadingGoal.run(String(username || ''), y, value);
  return value;
}

export function createUser({ username, password }) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) throw new Error('Логин обязателен');
  if (normalizedUsername.length < 5) throw new Error('Логин должен быть не менее 5 символов');
  if (normalizedUsername.length > 50) throw new Error('Логин не должен быть длиннее 50 символов');
  if (!/^[a-zA-Z0-9_.-]+$/.test(normalizedUsername)) throw new Error('Логин может содержать только латинские буквы, цифры, точку, дефис и подчёркивание');
  const normalizedPassword = String(password || '');
  validatePassword(normalizedPassword);
  const existing = getUserByUsername(normalizedUsername);
  if (existing) throw new Error('Пользователь с таким логином уже существует');
  const passwordHash = hashPassword(normalizedPassword);
  db.prepare('INSERT INTO users(username, password_hash, role) VALUES(?, ?, ?)').run(normalizedUsername, passwordHash, 'user');
  return getUserByUsername(normalizedUsername);
}

function validatePassword(password) {
  if (password.length > 1024) throw new Error('Пароль слишком длинный (макс. 1024 символа)');
  if (password.length < 8) throw new Error('Пароль должен быть не менее 8 символов');
  if (!/^[a-zA-Z0-9!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]+$/.test(password)) throw new Error('Пароль может содержать только латинские буквы, цифры и спецсимволы');
  if (!/[a-z]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну строчную букву');
  if (!/[A-Z]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну заглавную букву');
  if (!/[0-9]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну цифру');
}

export function changePassword(username, newPassword) {
  const normalizedPassword = String(newPassword || '');
  validatePassword(normalizedPassword);
  const passwordHash = hashPassword(normalizedPassword);
  const result = db.prepare(
    'UPDATE users SET password_hash = ?, has_local_password = 1, session_gen = COALESCE(session_gen, 0) + 1 WHERE username = ?'
  ).run(passwordHash, username);
  if (result.changes === 0) throw new Error('Пользователь не найден');
}

/* ── OIDC / OAuth helpers ───────────────────────────────────────── */

export const OIDC_PROVIDER = 'oidc';

export function getOidcSettings() {
  return {
    enabled: getSetting('oidc_enabled') === '1',
    issuer: String(getSetting('oidc_issuer') || '').trim(),
    clientId: String(getSetting('oidc_client_id') || '').trim(),
    clientSecret: decryptValue(getSetting('oidc_client_secret')) || '',
    redirectUri: String(getSetting('oidc_redirect_uri') || '').trim(),
    scopes: String(getSetting('oidc_scopes') || 'openid profile email').trim() || 'openid profile email',
    adminClaim: String(getSetting('oidc_admin_claim') || '').trim(),
    adminValue: String(getSetting('oidc_admin_value') || '').trim(),
    usernameClaim: String(getSetting('oidc_username_claim') || '').trim(),
    blockLocalRegister: getSetting('oidc_block_local_register') === '1',
    requireEmailVerified: getSetting('oidc_require_email_verified') !== '0'
  };
}

export function setOidcSettings({
  enabled,
  issuer,
  clientId,
  clientSecret,
  redirectUri,
  scopes,
  adminClaim,
  adminValue,
  usernameClaim,
  blockLocalRegister,
  requireEmailVerified
} = {}) {
  if (enabled !== undefined) setSetting('oidc_enabled', enabled ? '1' : '0');
  if (issuer !== undefined) setSetting('oidc_issuer', String(issuer || '').trim().replace(/\/+$/, ''));
  if (clientId !== undefined) setSetting('oidc_client_id', String(clientId || '').trim());
  if (clientSecret !== undefined) {
    const secret = String(clientSecret || '');
    if (secret) setSetting('oidc_client_secret', encryptValue(secret));
  }
  if (redirectUri !== undefined) setSetting('oidc_redirect_uri', String(redirectUri || '').trim());
  if (scopes !== undefined) {
    setSetting('oidc_scopes', String(scopes || 'openid profile email').trim() || 'openid profile email');
  }
  if (adminClaim !== undefined) setSetting('oidc_admin_claim', String(adminClaim || '').trim());
  if (adminValue !== undefined) setSetting('oidc_admin_value', String(adminValue || '').trim());
  if (usernameClaim !== undefined) setSetting('oidc_username_claim', String(usernameClaim || '').trim());
  if (blockLocalRegister !== undefined) {
    setSetting('oidc_block_local_register', blockLocalRegister ? '1' : '0');
  }
  if (requireEmailVerified !== undefined) {
    setSetting('oidc_require_email_verified', requireEmailVerified ? '1' : '0');
  }
}

export function isOidcRegistrationBlocked() {
  return getSetting('oidc_block_local_register') === '1';
}

let _stmtGetUserByEmail = null;
export function getUserByEmail(email) {
  const normalized = normalizeLookupEmail(email);
  if (!normalized) return null;
  _stmtGetUserByEmail ??= db.prepare(`
    SELECT username, password_hash AS passwordHash, role, created_at AS createdAt,
           COALESCE(session_gen, 0) AS sessionGen, COALESCE(blocked, 0) AS blocked,
           telegram_id AS telegramId, telegram_linked_at AS telegramLinkedAt,
           COALESCE(telegram_bot_allowed, 1) AS telegramBotAllowed,
           COALESCE(ereader_email_allowed, 1) AS ereaderEmailAllowed,
           COALESCE(email, '') AS email,
           COALESCE(has_local_password, 1) AS hasLocalPassword
    FROM users
    WHERE lower(email) = ?
    LIMIT 1
  `);
  return _stmtGetUserByEmail.get(normalized);
}

let _stmtGetOauthUser = null;
export function getOauthUser(provider, providerUserId) {
  const p = String(provider || '').trim();
  const id = String(providerUserId || '').trim();
  if (!p || !id) return null;
  _stmtGetOauthUser ??= db.prepare(`
    SELECT provider, provider_user_id AS providerUserId, username, email, display_name AS displayName
    FROM oauth_users
    WHERE provider = ? AND provider_user_id = ?
  `);
  return _stmtGetOauthUser.get(p, id);
}

export function linkOauthUser({ provider, providerUserId, username, email = '', displayName = '' }) {
  db.prepare(`
    INSERT INTO oauth_users(provider, provider_user_id, username, email, display_name)
    VALUES(?, ?, ?, ?, ?)
    ON CONFLICT(provider, provider_user_id) DO UPDATE SET
      username = excluded.username,
      email = excluded.email,
      display_name = excluded.display_name
  `).run(
    String(provider),
    String(providerUserId),
    String(username),
    String(email || ''),
    String(displayName || '')
  );
}

/** Sanitize preferred_username / email local-part into a valid local username. */
export function sanitizeOidcUsername(raw, fallback = 'user') {
  let base = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 40);
  if (base.length < 5) {
    base = `${String(fallback || 'user').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8) || 'user'}_${crypto.randomBytes(3).toString('hex')}`;
  }
  if (base.length < 5) base = `user_${crypto.randomBytes(4).toString('hex')}`;
  return base.slice(0, 50);
}

export function allocateUniqueUsername(preferred) {
  let candidate = sanitizeOidcUsername(preferred);
  if (!getUserByUsername(candidate)) return candidate;
  for (let i = 0; i < 20; i += 1) {
    const suffix = crypto.randomBytes(2).toString('hex');
    const next = sanitizeOidcUsername(`${candidate.slice(0, 40)}_${suffix}`);
    if (!getUserByUsername(next)) return next;
  }
  return `user_${crypto.randomBytes(8).toString('hex')}`;
}

/**
 * Create a local user for OIDC JIT with an unusable random password and has_local_password=0.
 */
export function createOidcUser({
  preferredUsername = '',
  email = '',
  displayName = '',
  providerUserId,
  role = 'user'
} = {}) {
  const sub = String(providerUserId || '').trim();
  if (!sub) throw new Error('OIDC subject is required');
  const normalizedEmail = normalizeLookupEmail(email);
  if (normalizedEmail && getUserByEmail(normalizedEmail)) {
    throw new Error('EMAIL_EXISTS');
  }
  const username = allocateUniqueUsername(preferredUsername || normalizedEmail || `u${sub.slice(0, 8)}`);
  const randomSecret = `${crypto.randomBytes(32).toString('base64url')}Aa1!`;
  const passwordHash = hashPassword(randomSecret);
  const normalizedRole = role === 'admin' ? 'admin' : 'user';
  db.prepare(`
    INSERT INTO users(username, password_hash, role, email, has_local_password)
    VALUES(?, ?, ?, ?, 0)
  `).run(username, passwordHash, normalizedRole, normalizedEmail || '');
  linkOauthUser({
    provider: OIDC_PROVIDER,
    providerUserId: sub,
    username,
    email: normalizedEmail || '',
    displayName: String(displayName || '')
  });
  return getUserByUsername(username);
}

export function promoteUserToAdmin(username) {
  const user = getUserByUsername(username);
  if (!user) return null;
  if (user.role === 'admin') return user;
  db.prepare(`UPDATE users SET role = 'admin' WHERE username = ?`).run(username);
  _stmtGetUser = null;
  return getUserByUsername(username);
}

export function oidcAdminClaimMatches(claims, claimName, claimValue) {
  const name = String(claimName || '').trim();
  const want = String(claimValue || '').trim();
  if (!name || !want || !claims || typeof claims !== 'object') return false;
  const raw = claims[name];
  if (raw == null) return false;
  if (Array.isArray(raw)) return raw.map((v) => String(v)).includes(want);
  const asString = String(raw);
  if (asString === want) return true;
  if (asString.includes(' ') || asString.includes(',')) {
    return asString.split(/[\s,]+/).filter(Boolean).includes(want);
  }
  return false;
}

/** Resolve local user from OIDC claims. Throws Error with code in message for known cases. */
export function resolveOrProvisionOidcUser(claims, { adminClaim = '', adminValue = '', usernameClaim = '', requireEmailVerified = true } = {}) {
  const sub = String(claims?.sub || '').trim();
  if (!sub) throw new Error('OIDC_MISSING_SUB');

  const emailRaw = String(claims.email || '').trim();
  const email = normalizeLookupEmail(emailRaw);
  const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
  if (requireEmailVerified && email && !emailVerified) {
    throw new Error('OIDC_EMAIL_UNVERIFIED');
  }

  const existingLink = getOauthUser(OIDC_PROVIDER, sub);
  if (existingLink?.username) {
    const user = getUserByUsername(existingLink.username);
    if (!user) throw new Error('OIDC_LINK_ORPHAN');
    if (user.blocked) throw new Error('OIDC_USER_BLOCKED');
    if (oidcAdminClaimMatches(claims, adminClaim, adminValue)) {
      return promoteUserToAdmin(user.username) || user;
    }
    return user;
  }

  if (email) {
    const byEmail = getUserByEmail(email);
    if (byEmail) {
      throw new Error('OIDC_EMAIL_EXISTS');
    }
  }

  // Configured claim first; then preferred_username (Authentik), username (Synology SSO), nickname.
  const customClaim = String(usernameClaim || '').trim();
  const claimText = (key) => {
    const v = claims[key];
    return typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  };
  const claimUsername =
    (customClaim && claimText(customClaim))
    || claimText('preferred_username')
    || claimText('username')
    || claimText('nickname');
  const preferred = claimUsername || email || `user_${sub.slice(0, 8)}`;
  const displayName = String(claims.name || claimUsername).trim();
  const wantAdmin = oidcAdminClaimMatches(claims, adminClaim, adminValue);
  const user = createOidcUser({
    preferredUsername: preferred,
    email,
    displayName,
    providerUserId: sub,
    role: wantAdmin ? 'admin' : 'user'
  });
  return user;
}

export function getBookShelves(username, bookId) {
  return db.prepare(`
    SELECT s.id, s.name,
           EXISTS(SELECT 1 FROM shelf_books sb WHERE sb.shelf_id = s.id AND sb.book_id = ?) AS hasBook
    FROM shelves s
    WHERE s.username = ?
    ORDER BY s.name COLLATE NOCASE
  `).all(bookId, username);
}

function sqliteQuoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * ANALYZE по каждой таблице с уступкой event loop между таблицами — меньше «замираний» HTTP на огромной БД,
 * чем один монолитный `ANALYZE` без аргументов.
 */
export function analyzeDatabaseYielding() {
  const rows = db
    .prepare(
      `
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'sqlite_stat%'
    ORDER BY name
  `
    )
    .all();

  return new Promise((resolve) => {
    let i = 0;
    function step() {
      if (i >= rows.length) {
        resolve();
        return;
      }
      const name = rows[i++].name;
      try {
        db.exec(`ANALYZE ${sqliteQuoteIdent(name)}`);
      } catch (err) {
        console.warn(`[analyze] skip ${name}:`, err.message);
      }
      setImmediate(step);
    }
    setImmediate(step);
  });
}

/* ── Suppressed books ────────────────────────────────────────────── */

export function suppressBook(bookId, title = '', authors = '', reason = 'user') {
  db.prepare(`INSERT INTO suppressed_books(book_id, title, authors, reason) VALUES(?, ?, ?, ?)
    ON CONFLICT(book_id) DO UPDATE SET reason = excluded.reason, suppressed_at = CURRENT_TIMESTAMP`
  ).run(String(bookId), title, authors, reason);
}

export function unsuppressBook(bookId) {
  const id = String(bookId);
  const removed = db.prepare('DELETE FROM suppressed_books WHERE book_id = ?').run(id).changes;
  if (removed) db.prepare('UPDATE books SET deleted = 0 WHERE id = ?').run(id);
  return removed;
}

export async function unsuppressAll({ onProgress } = {}) {
  const report = (stage, extra = {}) => {
    onProgress?.({ stage, mode: 'restore', ...extra });
  };
  const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

  report('prepare', { percent: 2, restored: 0, total: 0, deleted: 0 });
  await yieldLoop();

  const total = Number(db.prepare('SELECT COUNT(*) AS c FROM suppressed_books').get()?.c) || 0;
  report('restore', { percent: 12, restored: 0, total, deleted: 0 });
  await yieldLoop();

  /* Один UPDATE по подзапросу — без массива из 400k id в RAM и без цикла по строкам. */
  const restored = db.prepare(`
    UPDATE books SET deleted = 0
    WHERE id IN (SELECT book_id FROM suppressed_books)
  `).run().changes;
  report('restore', { percent: 55, restored, total, deleted: restored });
  await yieldLoop();

  report('clear', { percent: 65, restored, total, deleted: restored });
  db.prepare('DELETE FROM suppressed_books').run();
  await yieldLoop();

  if (total > 0) {
    await refreshCatalogBookCounts({
      onProgress: (p) => report(p.stage, { ...p, restored, total, deleted: restored })
    });
  }

  report('done', { percent: 100, restored, total, deleted: restored, groups: restored });
  return restored;
}

export function isBookSuppressed(bookId) {
  return Boolean(db.prepare('SELECT 1 FROM suppressed_books WHERE book_id = ?').get(String(bookId)));
}

export function getSuppressedBooks({ page = 1, pageSize = 50, filter = '' } = {}) {
  const offset = (page - 1) * pageSize;
  const normalizedFilter = String(filter || '').trim().toLowerCase();
  const tokens = normalizedFilter.split(/\s+/).filter(Boolean);
  const hasTokens = tokens.length > 0;

  let filterWhere, filterParams;
  if (tokens.length === 1) {
    const word = tokens[0];
    filterWhere = `WHERE (lower_unicode(title) LIKE ? OR lower_unicode(authors) LIKE ?)`;
    filterParams = [`%${word}%`, `%${word}%`];
  } else if (tokens.length > 1) {
    const titleClauses = tokens.map(() => `(' ' || lower_unicode(title) || ' ') LIKE ?`).join(' AND ');
    const authorsClauses = tokens.map(() => `(' ' || COALESCE(lower_unicode(authors), '') || ' ') LIKE ?`).join(' AND ');
    filterWhere = `WHERE (${titleClauses} OR ${authorsClauses})`;
    filterParams = [...tokens.map(t => `% ${t}%`), ...tokens.map(t => `% ${t}%`)];
  } else {
    filterWhere = '';
    filterParams = [];
  }

  const totalBooksSql = `SELECT COUNT(*) AS count FROM suppressed_books ${filterWhere}`;
  const totalBooks = db.prepare(totalBooksSql).get(...filterParams)?.count || 0;
  if (!totalBooks) {
    return { total: 0, totalBooks: 0, rows: [] };
  }

  // Пагинация по авторам среди совпадений
  const authorsSql = `
    SELECT DISTINCT COALESCE(authors, '') AS authors
    FROM suppressed_books
    ${filterWhere}
    ORDER BY authors ASC
    LIMIT ? OFFSET ?
  `;
  const authorRows = db.prepare(authorsSql).all(...filterParams, pageSize, offset);

  if (!authorRows.length) {
    const totalAuthorsSql = `SELECT COUNT(DISTINCT COALESCE(authors, '')) AS count FROM suppressed_books ${filterWhere}`;
    const total = db.prepare(totalAuthorsSql).get(...filterParams)?.count || 0;
    return { total, totalBooks: 0, rows: [] };
  }

  const authors = authorRows.map(r => r.authors);
  const placeholders = authors.map(() => '?').join(',');

  const booksSql = `
    SELECT * FROM suppressed_books
    WHERE COALESCE(authors, '') IN (${placeholders})
      ${hasTokens ? `AND ${filterWhere.replace(/^WHERE /, '')}` : ''}
    ORDER BY COALESCE(authors, '') ASC, title ASC
  `;
  const booksParams = [...authors];
  if (hasTokens) booksParams.push(...filterParams);
  const rows = db.prepare(booksSql).all(...booksParams);

  const totalAuthorsSql = `SELECT COUNT(DISTINCT COALESCE(authors, '')) AS count FROM suppressed_books ${filterWhere}`;
  const total = db.prepare(totalAuthorsSql).get(...filterParams)?.count || 0;

  return { total, totalBooks, rows };
}

let _stmtCountSuppressed;
/** Дешёвый счётчик скрытых книг — для дашборда. Готовится один раз, кешируется. */
export function countSuppressedBooks() {
  _stmtCountSuppressed ??= db.prepare('SELECT COUNT(*) AS count FROM suppressed_books');
  return _stmtCountSuppressed.get()?.count || 0;
}

let _stmtCountIndexedDeleted;
/** Книги с deleted≠0, не из suppressed (типично INPX DEL=1) — для дашборда. */
export function countIndexedDeletedBooks() {
  _stmtCountIndexedDeleted ??= db.prepare(`
    SELECT COUNT(*) AS count FROM books b
    WHERE b.deleted != 0
      AND NOT EXISTS (SELECT 1 FROM suppressed_books sp WHERE sp.book_id = b.id)
  `);
  return _stmtCountIndexedDeleted.get()?.count || 0;
}

/* ── Database size breakdown ───────────────────────────────────────
 * Группировка размеров таблиц/индексов по категориям для визуального
 * стэкового бара «что внутри БД». Использует виртуальную таблицу
 * dbstat (включена в better-sqlite3 по умолчанию). Кеш на 60 секунд —
 * dbstat сканирует структуру BTree, тяжеловато гонять каждые 5 сек.
 */

/* Маппинг: точные имена таблиц → категория. Индексы (idx_*) разносятся
   по префиксам ниже. Шадоу-таблицы FTS (books_fts_*) попадают в 'books'. */
const DB_TABLE_TO_CATEGORY = {
  books: 'books', books_fts: 'books', books_fts_data: 'books', books_fts_idx: 'books',
  books_fts_docsize: 'books', books_fts_config: 'books',
  library_dedup_projection: 'books', meta: 'books', excluded_filters: 'books',
  suppressed_books: 'books', sources: 'books', settings: 'books',
  authors: 'catalogs', series_catalog: 'catalogs', genres_catalog: 'catalogs',
  book_authors: 'catalogs', book_series: 'catalogs', book_genres: 'catalogs',
  book_details_cache: 'covers',
  book_reviews: 'sidecar', flibusta_author_shard: 'sidecar', flibusta_author_portrait: 'sidecar',
  users: 'activity', oauth_users: 'activity',
  bookmarks: 'activity', read_books: 'activity', book_ratings: 'activity',
  reading_history: 'activity', reading_positions: 'activity', reader_bookmarks: 'activity',
  favorite_authors: 'activity', favorite_series: 'activity', not_recommended_authors: 'activity',
  shelves: 'activity', shelf_books: 'activity',
  system_events: 'activity', scan_schedule_log: 'activity'
};

function classifyDbObject(name) {
  if (DB_TABLE_TO_CATEGORY[name]) return DB_TABLE_TO_CATEGORY[name];
  /* Индексы идут с префиксами idx_<table>_…; маппим по корню таблицы. */
  if (name.startsWith('idx_book_details_cache')) return 'covers';
  if (name.startsWith('idx_books_') || name.startsWith('idx_dedup_projection')) return 'books';
  if (name.startsWith('idx_book_authors') || name.startsWith('idx_book_series') || name.startsWith('idx_book_genres')) return 'catalogs';
  if (name.startsWith('idx_authors_') || name.startsWith('idx_series_catalog_') || name.startsWith('idx_genres_catalog_')) return 'catalogs';
  if (name.startsWith('idx_bookmarks_') || name.startsWith('idx_reading_') || name.startsWith('idx_reader_bookmarks_')) return 'activity';
  if (name.startsWith('idx_read_books_') || name.startsWith('idx_favorite_') || name.startsWith('idx_shelves_') || name.startsWith('idx_shelf_books_')) return 'activity';
  if (name.startsWith('idx_book_ratings_') || name.startsWith('idx_system_events_') || name.startsWith('idx_scan_schedule_log_')) return 'activity';
  if (name.startsWith('idx_sources_')) return 'books';
  /* sqlite_sequence, sqlite_stat*, autoindexes, неопознанные — в «прочее». */
  return 'other';
}

let _dbBreakdownCache = null;
let _stmtDbStat = null;
let _dbStatSupported = null;
/* dbstat читает все страницы 1.8 ГБ БД: разбивка обновляется раз в час и только на простое
   (см. shouldRefreshDbBreakdown в services/db-maintenance.js); остальное время показываем кэш. */
const DB_BREAKDOWN_TTL_MS = 60 * 60_000;
const DB_CATEGORY_ORDER = ['books', 'catalogs', 'covers', 'sidecar', 'activity', 'other'];

/**
 * Сводка по содержимому БД: размеры по категориям. {supported, total, segments[]}.
 * dbstat сканирует все страницы файла — не вызывать на 2-секундном poll админки.
 * @param {{ compute?: boolean }} [opts] compute=false — только кэш, без скана.
 */
export function getDbBreakdown({ compute = true } = {}) {
  const now = Date.now();
  if (_dbBreakdownCache && now < _dbBreakdownCache.expiresAt) return _dbBreakdownCache.value;
  if (!compute) {
    return _dbBreakdownCache?.value || { supported: false, total: 0, segments: [] };
  }

  /* Один раз проверяем, поддерживается ли dbstat — если нет, возвращаем
     «неподдерживаемый» режим (UI покажет просто размер без разбивки). */
  if (_dbStatSupported === null) {
    try {
      db.prepare('SELECT 1 FROM dbstat LIMIT 1').get();
      _dbStatSupported = true;
    } catch (err) {
      _dbStatSupported = false;
      console.warn('[db] dbstat virtual table unavailable:', err.message);
    }
  }

  if (!_dbStatSupported) {
    return markDbBreakdownUnsupported();
  }

  try {
    _stmtDbStat ??= db.prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name');
    return storeDbBreakdownFromStatRows(_stmtDbStat.all());
  } catch (err) {
    console.warn('[db] getDbBreakdown failed:', err.message);
    _dbStatSupported = false;
    return markDbBreakdownUnsupported();
  }
}

export function isDbBreakdownFresh() {
  return Boolean(_dbBreakdownCache && Date.now() < _dbBreakdownCache.expiresAt);
}

export function markDbBreakdownUnsupported() {
  const value = { supported: false, total: 0, segments: [] };
  _dbBreakdownCache = { value, expiresAt: Date.now() + DB_BREAKDOWN_TTL_MS };
  return value;
}

/** Собрать полоску дашборда из строк dbstat. Вызывается после скана в отдельном потоке. */
export function storeDbBreakdownFromStatRows(rows) {
  const buckets = Object.create(null);
  let total = 0;
  for (const row of rows || []) {
    const bytes = Number(row.bytes) || 0;
    if (bytes <= 0) continue;
    const category = classifyDbObject(String(row.name || ''));
    buckets[category] = (buckets[category] || 0) + bytes;
    total += bytes;
  }
  const segments = DB_CATEGORY_ORDER
    .map((key) => ({
      key,
      bytes: buckets[key] || 0,
      pct: total > 0 ? ((buckets[key] || 0) / total) * 100 : 0
    }))
    .filter((s) => s.bytes > 0);
  const value = { supported: true, total, segments };
  _dbBreakdownCache = { value, expiresAt: Date.now() + DB_BREAKDOWN_TTL_MS };
  return value;
}

/* ── Scan schedule log ─────────────────────────────────────────── */

let _stmtScheduleLogInsert = null;
let _stmtScheduleLogTrim = null;
let _stmtScheduleLogList = null;
const SCAN_SCHEDULE_LOG_MAX = 50;

/** Добавить запись в лог расписания. status: 'started' | 'ok' | 'skipped' | 'error'. */
export function addScheduleLog({ mode = '', full = false, status = 'started', message = '' } = {}) {
  _stmtScheduleLogInsert ??= db.prepare(
    'INSERT INTO scan_schedule_log(mode, full, status, message) VALUES(?, ?, ?, ?)'
  );
  _stmtScheduleLogInsert.run(String(mode), full ? 1 : 0, String(status), String(message || ''));
  /* Обрезаем хвост, чтобы таблица не росла бесконечно — храним только последние N. */
  _stmtScheduleLogTrim ??= db.prepare(`
    DELETE FROM scan_schedule_log
    WHERE id NOT IN (SELECT id FROM scan_schedule_log ORDER BY id DESC LIMIT ?)
  `);
  _stmtScheduleLogTrim.run(SCAN_SCHEDULE_LOG_MAX);
}

export function getScheduleLog(limit = 10) {
  const n = Math.max(1, Math.min(SCAN_SCHEDULE_LOG_MAX, Math.floor(Number(limit) || 10)));
  _stmtScheduleLogList ??= db.prepare(
    'SELECT id, ran_at AS ranAt, mode, full, status, message FROM scan_schedule_log ORDER BY id DESC LIMIT ?'
  );
  return _stmtScheduleLogList.all(n);
}

export function getSuppressedBookSubquery() {
  return 'SELECT book_id FROM suppressed_books';
}

export function getSuppressedBookIds() {
  const ids = new Set();
  for (const row of db.prepare('SELECT book_id FROM suppressed_books').iterate()) {
    ids.add(row.book_id);
  }
  if (ids.size > 50000) {
    console.warn(`[db] Large suppression list: ${ids.size} entries – consider SQL subquery approach`);
  }
  return ids;
}

// ── Book Ratings ──

export function setBookRating(username, bookId, rating) {
  if (rating < 1 || rating > 5) throw new Error('Rating must be 1-5');
  db.prepare(`
    INSERT INTO book_ratings (username, book_id, rating) VALUES (?, ?, ?)
    ON CONFLICT(username, book_id) DO UPDATE SET rating = excluded.rating
  `).run(username, bookId, rating);
}

export function removeBookRating(username, bookId) {
  db.prepare('DELETE FROM book_ratings WHERE username = ? AND book_id = ?').run(username, bookId);
}

export function getBookRating(username, bookId) {
  return db.prepare('SELECT rating FROM book_ratings WHERE username = ? AND book_id = ?').get(username, bookId)?.rating || 0;
}

export function getBookAverageRating(bookId) {
  const row = db.prepare('SELECT AVG(rating) AS avg, COUNT(*) AS cnt FROM book_ratings WHERE book_id = ?').get(bookId);
  return { average: row?.avg ? Math.round(row.avg * 10) / 10 : 0, count: row?.cnt || 0 };
}
