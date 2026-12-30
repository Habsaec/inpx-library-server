import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { runBackground } from './services/background-process.js';
import { normalizeLookupEmail } from './utils/email-address.js';
import { formatGenreLabel, withGenreNameEn } from './genre-map.js';
import Database from 'better-sqlite3';
import { config, parseTelegramApiBase } from './config.js';
import { hashPassword } from './auth.js';
import { runMigrations } from './services/migrations.js';
import { resolveIndexImportMode } from './index-import-mode.js';
import { createSortKey } from './text-normalize.js';
import { IDLE_MS, sessionStatusFromActivityAt } from '../public/position-sync.js';
import { resolveQueryPoolConfig, setQueryWorkerMemory } from './services/query-pool.js';
import { encryptValue, decryptValue } from './db/crypto.js';
export { encryptValue, decryptValue };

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
/**
 * Resolve SQLite page cache / mmap / temp_store pragmas for the current process.
 * Child workers (`INPX_CHILD_ROLE` set) get a bounded 8–16 MB page cache and `mmap_size = 0`
 * so short-lived maintenance/index/count children do not duplicate the HTTP server's SQLite RAM.
 */
export function resolveSqlitePragmas({
  totalMemMb = config.totalMemMb,
  sqliteCacheSizeMb = config.sqliteCacheSizeMb,
  sqliteMmapSizeMb = config.sqliteMmapSizeMb,
  childRole = process.env.INPX_CHILD_ROLE
} = {}) {
  const role = String(childRole || '').trim();
  if (role) {
    const lowMem = totalMemMb <= 2048;
    const capMb = lowMem ? 8 : 16;
    const cacheMb = Math.min(sqliteCacheSizeMb, capMb);
    return {
      cacheSizeKb: Math.max(2048, Math.floor(cacheMb * 1024)),
      mmapSize: 0,
      tempStore: lowMem ? 'FILE' : 'MEMORY'
    };
  }
  return {
    cacheSizeKb: Math.max(2048, Math.floor(sqliteCacheSizeMb * 1024)),
    mmapSize: Math.max(0, Math.floor(sqliteMmapSizeMb * 1024 * 1024)),
    tempStore: totalMemMb <= 1024 ? 'FILE' : 'MEMORY'
  };
}

/* Startup values from env / perf profile; Admin → Dashboard can override them at runtime
   (applyDbMemorySettings). Code that temporarily drops mmap restores _mmapSize. */
const _startupPragmas = resolveSqlitePragmas();
let _cacheSizeKb = _startupPragmas.cacheSizeKb;
let _mmapSize = _startupPragmas.mmapSize;
db.pragma(`cache_size = -${_cacheSizeKb}`);        // configurable page cache
db.pragma(`mmap_size = ${_mmapSize}`);              // configurable memory-mapped I/O
db.pragma(`temp_store = ${_startupPragmas.tempStore}`);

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

  if (!columns.some((column) => column.name === 'last_login_at')) {
    db.exec(`ALTER TABLE users ADD COLUMN last_login_at TEXT DEFAULT NULL`);
  }

  if (!columns.some((column) => column.name === 'password_relaxed')) {
    db.exec(`ALTER TABLE users ADD COLUMN password_relaxed INTEGER DEFAULT NULL`);
  }

  if (!columns.some(column => column.name === 'activity_id')) {
    db.exec('ALTER TABLE users ADD COLUMN activity_id TEXT');
  }
  // An account keeps its journal across password changes, never across recreation.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS users_activity_id AFTER INSERT ON users
    BEGIN
      UPDATE users SET activity_id = lower(hex(randomblob(16))) WHERE username = NEW.username;
    END;
    UPDATE users SET activity_id = lower(hex(randomblob(16))) WHERE activity_id IS NULL;
  `);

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

/** `on_home` — полка закреплена на главной; `is_shared` — общая полка (видна всем пользователям). */
function ensureShelfHomeColumns() {
  for (const table of ['shelves', 'smart_shelves']) {
    const names = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    if (names.size && !names.has('on_home')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN on_home INTEGER NOT NULL DEFAULT 0`);
    }
    if (table === 'shelves' && names.size && !names.has('is_shared')) {
      db.exec('ALTER TABLE shelves ADD COLUMN is_shared INTEGER NOT NULL DEFAULT 0');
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

  if (tableName === 'series_catalog' && !columnNames.has('cover_book_id')) {
    db.exec(`ALTER TABLE series_catalog ADD COLUMN cover_book_id TEXT`);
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
    for (const table of ALLOWED_CATALOG_TABLES) {
      const tableChanged = backfillCatalogNames(table, repairLegacyKeys);
      if (table === 'authors' && tableChanged > 0) {
        setMeta('authors_alias_counts_ready', '0');
      }
      changed += tableChanged;
    }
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

import {
  createSettingsMetaStore,
  DB_MEMORY_LIMITS,
  recommendDbMemory,
  onCatalogLangsChange,
  notifyCatalogLangsChange
} from './db/settings-meta.js';
export { DB_MEMORY_LIMITS, recommendDbMemory, onCatalogLangsChange };

const _settingsMetaStore = createSettingsMetaStore({
  db,
  getCatalogLangKind: () => CATALOG_LANG_KIND,
  getCacheSizeKb: () => _cacheSizeKb,
  setCacheSizeKb: (v) => { _cacheSizeKb = v; },
  getMmapSize: () => _mmapSize,
  setMmapSize: (v) => { _mmapSize = v; },
  onMemoryChange: setQueryWorkerMemory,
  getReaderConfig: resolveQueryPoolConfig
});

export const {
  getMeta,
  setMeta,
  deleteMeta,
  writeLibraryStatsSnapshot,
  adjustCatalogCountsForBook,
  editBookWithCatalogCounts,
  isBookInActiveView,
  getLibraryStatsSnapshot,
  invalidateSettingsCache,
  setSettingsChangedNotifier,
  getSetting,
  dryRunSettings,
  setSetting,
  applyDbMemorySettings,
  saveDbMemorySettings,
  getDbMemoryInfo,
  getDistinctLanguages,
  getDistinctGenres
} = _settingsMetaStore;

// Restrict every anonymous delivery path, even if downloads or OPDS were already enabled.
export function guestSamplesOnly(user) {
  return !user?.username && getSetting('anonymous_samples_only') === '1';
}

// Older installations granted reading together with anonymous browsing.
export function isGuestReadingEnabled() {
  const value = getSetting('allow_anonymous_read');
  return value === '' ? getSetting('allow_anonymous_browse') === '1' : value === '1';
}

import { createUserActivityStore, USER_ACTIVITY_PAGE_SIZE } from './db/user-activity-log.js';
export { USER_ACTIVITY_PAGE_SIZE };

const _userActivityStore = createUserActivityStore({ db });
export const {
  recordUserActivity,
  getUserActivityLog,
  discardUserActivityLog,
  flushUserActivityLog,
  setAsyncMode: setUserActivityAsyncMode
} = _userActivityStore;

import {
  createUsersStore,
  normalizeTelegramId,
  isTelegramBotAllowedForUser,
  isEreaderEmailAllowedForUser
} from './db/users.js';
export { normalizeTelegramId, isTelegramBotAllowedForUser, isEreaderEmailAllowedForUser };

const _usersStore = createUsersStore({
  db,
  getMeta,
  getSetting,
  setSetting,
  normalizeLookupEmail,
  getUserByEmail: (...args) => getUserByEmail(...args),
  getEreaderEmail: (...args) => getEreaderEmail(...args),
  getSmtpSettings: (...args) => getSmtpSettings(...args),
  recordUserActivity: (...args) => recordUserActivity(...args),
  discardUserActivityLog: (...args) => discardUserActivityLog(...args)
});

export const {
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
} = _usersStore;

import { createSchemaIndexesStore } from './db/schema-indexes.js';

const _schemaIndexesStore = createSchemaIndexesStore({
  db,
  getMmapSize: () => _mmapSize,
  resetDbPreparedStatements: () => resetDbPreparedStatements(),
  notifyViewReset: () => notifyViewReset()
});

export const {
  tryIdleWalTruncate,
  compactWalExclusive,
  beginExclusiveOperation,
  endExclusiveOperation,
  getActiveOperation,
  beginFastSqliteImport,
  endFastSqliteImport,
  dropBulkImportIndexes,
  ensureBulkImportIndexes,
  ensureBulkImportIndexesAsync,
  dropBooksTableIndexes,
  ensureBooksTableIndexes,
  analyzeBooksIndexesYielding,
  booksIndexStatsMissing,
  runIntegrityCheck,
  ensureSchemaIndexes,
  analyzeDatabaseYielding
} = _schemaIndexesStore;

import { createFtsMaintenanceStore } from './db/fts-maintenance.js';

const _ftsMaintenanceStore = createFtsMaintenanceStore({
  db,
  getMeta,
  setMeta
});

export const {
  ensureBooksFtsTriggers,
  dropBooksFtsTriggers,
  rebuildBooksFtsFromContent,
  rebuildBooksFtsFromContentSync,
  isBootFtsRecoveryPending,
  getBooksFtsStatus,
  invalidateBooksFtsHealthCache,
  isBooksFtsUsable,
  isFtsRebuildActive,
  claimFtsRebuild,
  scheduleBootFtsRecoveryIfNeeded
} = _ftsMaintenanceStore;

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

import { createActiveProjectionStore } from './db/active-projection.js';

const _activeProjectionStore = createActiveProjectionStore({
  db,
  getMeta,
  setMeta,
  getSetting,
  resetDbPreparedStatements: () => resetDbPreparedStatements(),
  refreshCatalogBookCounts: () => refreshCatalogBookCounts()
});

export const {
  getActiveBooksProjectionFingerprint,
  isActiveBooksProjectionFresh,
  isBackgroundMaintenanceBusy,
  ensureActiveBooksProjection,
  scheduleActiveBooksProjection,
  onViewRebuild,
  rebuildActiveBooksView
} = _activeProjectionStore;

const { installActiveBooksProjectionSchema, notifyViewReset } = _activeProjectionStore;

export function initDb() {
  const newLibrary = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get();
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
      PRIMARY KEY (username, book_id)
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
      search_name TEXT,
      cover_book_id TEXT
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

    CREATE TABLE IF NOT EXISTS ereader_sends (
      username TEXT NOT NULL, book_id TEXT NOT NULL, year TEXT NOT NULL,
      title TEXT NOT NULL, authors TEXT NOT NULL, series TEXT NOT NULL,
      format TEXT NOT NULL, sent_at TEXT NOT NULL,
      PRIMARY KEY (username, book_id, year)
    );
    CREATE INDEX IF NOT EXISTS idx_ereader_sends_book ON ereader_sends(book_id);

    CREATE TABLE IF NOT EXISTS reading_history (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      last_opened_at TEXT DEFAULT CURRENT_TIMESTAMP,
      open_count INTEGER DEFAULT 1,
      PRIMARY KEY (username, book_id)
    );

    /* Admin → Users → Statistics: bounded per-user action trail (login, reading, downloads). */
    CREATE TABLE IF NOT EXISTS user_activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      book_id TEXT,
      book_title TEXT NOT NULL DEFAULT '',
      details TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_user_activity_log_username_id
      ON user_activity_log(username, id DESC);
    CREATE INDEX IF NOT EXISTS idx_user_activity_log_created_at
      ON user_activity_log(created_at DESC);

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

    /* Portable restore may run before the catalog is indexed: favorites wait by name here and
       move into favorite_authors / favorite_series once indexing creates the catalog row. */
    CREATE TABLE IF NOT EXISTS pending_favorite_authors (
      username TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, name)
    );

    CREATE TABLE IF NOT EXISTS pending_favorite_series (
      username TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, name)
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

    CREATE TABLE IF NOT EXISTS reading_time_daily (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      day TEXT NOT NULL,
      seconds INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id, day)
    );
    CREATE INDEX IF NOT EXISTS idx_reading_time_user_day ON reading_time_daily(username, day);
    CREATE INDEX IF NOT EXISTS idx_reading_time_book ON reading_time_daily(book_id);

    /* Снимок последнего ручного поиска дубликатов (ключи title_sort + author_sort). */
    CREATE TABLE IF NOT EXISTS duplicate_scan_keys (
      title_sort TEXT NOT NULL,
      author_sort TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (title_sort, author_sort)
    ) WITHOUT ROWID;

    -- Manual catalog data survives deletion/reinsertion of books during a full scan.
    CREATE TABLE IF NOT EXISTS book_swaps (
      token TEXT PRIMARY KEY, intent TEXT NOT NULL, created INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS book_file_writes (
      id TEXT PRIMARY KEY, book_id TEXT NOT NULL, actor TEXT NOT NULL,
      stage TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_book_file_writes ON book_file_writes(book_id, touched DESC);
    CREATE TABLE IF NOT EXISTS book_metadata_overrides (
      book_id TEXT PRIMARY KEY,
      fields TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS book_cover_overrides (
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id TEXT NOT NULL UNIQUE,
      data BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS book_works (
      book_id TEXT PRIMARY KEY,
      titles TEXT NOT NULL,
      search_suffix TEXT NOT NULL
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

    CREATE TABLE IF NOT EXISTS index_previous_dates (
      source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      created_at TEXT,
      PRIMARY KEY (source_id, id)
    ) WITHOUT ROWID;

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

  // Additive denormalized alias columns for authors (populated by catalog-counts-worker / inline fallback).
  {
    const authorCols = db.pragma('table_info(authors)').map((c) => c.name);
    if (!authorCols.includes('is_preferred')) {
      db.exec('ALTER TABLE authors ADD COLUMN is_preferred INTEGER NOT NULL DEFAULT 1');
    }
    if (!authorCols.includes('alias_book_count')) {
      db.exec('ALTER TABLE authors ADD COLUMN alias_book_count INTEGER NOT NULL DEFAULT 0');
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

  installActiveBooksProjectionSchema();
  scheduleActiveBooksProjection(2000); // chunked in the background; browse uses the dynamic view until then

  db.transaction(() => {
    if (!isBootFtsRecoveryPending()) ensureBooksFtsTriggers();
  }).immediate();
  ensureSearchTitleTokensTable();
  ensureCatalogNameTokens();

  // FTS rebuild after crash can take minutes on large libraries — defer until HTTP is up.
  scheduleBootFtsRecoveryIfNeeded();

  seedDefaultAdmin();
  if (newLibrary) setMeta('admin_setup_pending', '1');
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

// --- Sources CRUD ---
import {
  createSourcesStore,
  SOURCE_TYPES,
  CALIBRE_TAG_MODES,
  normalizeCalibreTagsMode
} from './db/sources.js';
export { SOURCE_TYPES, CALIBRE_TAG_MODES, normalizeCalibreTagsMode };

const _sourcesStore = createSourcesStore({
  db,
  getMmapSize: () => _mmapSize,
  setMeta: (...args) => setMeta(...args),
  beginExclusiveOperation,
  endExclusiveOperation,
  beginFastSqliteImport,
  endFastSqliteImport,
  invalidateBooksFtsHealthCache,
  dropBooksFtsTriggers,
  ensureBooksFtsTriggers,
  dropBooksTableIndexes,
  ensureBooksTableIndexes,
  rebuildBooksFtsFromContent,
  rebuildBooksFtsFromContentSync,
  refreshCatalogBookCounts: (...args) => refreshCatalogBookCounts(...args),
  tryIdleWalTruncate,
  waitForPostIndexMaintenance: async (ms) => {
    const { waitForPostIndexMaintenance } = await import('./server.js');
    return waitForPostIndexMaintenance(ms);
  }
});

export const {
  getSources,
  getEnabledSources,
  getSourceById,
  getSourceByPath,
  addSource,
  convertFolderSourceToCalibre,
  updateSource,
  stashUserDataRefsForSource,
  runWithForeignKeysOff,
  reattachDetachedUserData,
  moveUserDataToBooks,
  stashMovedFolderBookRef,
  hasMovedFolderBookRefs,
  reattachMovedFolderUserData,
  finalizeMovedFolderRefsForSource,
  deleteSourceProgressive,
  detachSource,
  forceDetachSourceRowUnsafe,
  updateSourceBookCount,
  updateSourceIndexedAt,
  updateSourceFlibustaSidecar,
  getBookReviewRecord,
  upsertBookReviewPointer,
  getBookRowsForReviewPointerBuild,
  replaceBookReviewPointersForSource,
  replaceFlibustaAuthorShardsForSource,
  getFlibustaAuthorShardRow,
  upsertFlibustaAuthorPortrait,
  getFlibustaAuthorPortrait,
  migrateInpxToSources
} = _sourcesStore;

/* Meta and library stats snapshot moved to src/db/settings-meta.js. */

import { createShelvesStore, SHELF_NAME_MAX_LENGTH, SHELF_DESCRIPTION_MAX_LENGTH } from './db/shelves.js';
import { createReadingTimeStore, MAX_READING_TIME_BATCH_SEC } from './db/reading-time.js';
export { SHELF_NAME_MAX_LENGTH, SHELF_DESCRIPTION_MAX_LENGTH, MAX_READING_TIME_BATCH_SEC };

const _readingTimeStore = createReadingTimeStore({ db });
export const {
  recordReadingTime,
  getReadingTimeSummary,
  getBookReadingTimeSeconds
} = _readingTimeStore;

const _shelvesStore = createShelvesStore({ db });

export const {
  getUserShelves,
  getSharedShelves,
  getShelfById,
  getVisibleShelfById,
  createShelf,
  updateShelf,
  setShelfOnHome,
  setShelfShared,
  deleteShelf,
  addBookToShelf,
  removeBookFromShelf,
  getShelfBooks,
  getVisibleShelfBooks,
  getVisibleShelfBooksCount,
  getBookShelves
} = _shelvesStore;

/* Settings, DB memory, and distinct catalog facets moved to src/db/settings-meta.js. */

/* ── Prepared statement reset (called after active_books VIEW rebuild) ── */

/**
 * Reset all cached prepared statements in db.js.
 * Must be called after DROP/CREATE VIEW active_books to avoid stale statement handles.
 */
export function resetDbPreparedStatements() {
  _userActivityStore.resetStatements();
  _settingsMetaStore.resetStatements();
  _usersStore.resetStatements();
  _sourcesStore.resetStatements();
  _readingPositionsStore.resetStatements();
  _readerBmAnnStore.resetStatements();
  _userPrefsStatsStore.resetStatements();
  _shelvesStore.resetStatements();
  _maintRatingsStore.resetStatements();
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
  return runBackground(CATALOG_COUNTS_WORKER_URL, {
    dbPath: config.dbPath, lowMemory: config.totalMemMb <= 1024
  }, stage => onProgress?.({ stage, percent: CATALOG_COUNTS_STAGE_PERCENT[stage] || 75 }), undefined, { role: 'counts' });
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
  }
}

export async function refreshCatalogBookCounts({ onProgress } = {}) {
  scheduleActiveBooksProjection();
  console.log('[index] catalog: пересчёт book_count (authors, series, genres)…');
  const t0 = Date.now();

  /* Основной путь — дочерний процесс: event loop свободен, HTTP отвечает во время пересчёта.
     Inline-вариант включается только явно. */
  if (process.env.CATALOG_COUNTS_INLINE !== '1') {
    try {
      const timings = await runCatalogCountsWorker(onProgress);
      console.log(`[index] catalog: worker done in ${((Date.now() - t0) / 1000).toFixed(1)} s ${JSON.stringify(timings)}`);
      notifyCatalogLangsChange();
      await writeLibraryStatsSnapshotOffThread();
      return;
    } catch (err) {
      console.warn('[index] catalog: worker failed:', err.message);
      throw err;
    }
  }

  /* Inline-путь не пишет catalog_lang_counts — списки с языками вернутся к подсчёту по книгам. */
  setMeta('catalog_lang_counts_ready', '0');
  setMeta('catalog_lang_counts_live', '0');
  setMeta('authors_alias_counts_ready', '0');
  setMeta('series_cover_book_ids_ready', '0');
  setMeta('opds_title_prefix_counts_ready', '0');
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
    db.exec('DROP TABLE IF EXISTS temp.author_alias_stats');
    db.exec(`
      CREATE TEMP TABLE author_alias_stats (
        id INTEGER PRIMARY KEY,
        is_preferred INTEGER NOT NULL,
        alias_book_count INTEGER NOT NULL
      )
    `);
    db.exec(`
      INSERT INTO temp.author_alias_stats (id, is_preferred, alias_book_count)
      SELECT
        id,
        CASE
          WHEN search_name IS NULL OR TRIM(search_name) = '' THEN 1
          WHEN ROW_NUMBER() OVER (
            PARTITION BY search_name
            ORDER BY book_count DESC, LENGTH(name) DESC, id ASC
          ) = 1 THEN 1
          ELSE 0
        END AS is_preferred,
        CASE
          WHEN search_name IS NULL OR TRIM(search_name) = '' THEN book_count
          ELSE SUM(book_count) OVER (PARTITION BY search_name)
        END AS alias_book_count
      FROM authors
      WHERE book_count > 0
    `);
    db.exec(`
      UPDATE authors
      SET
        is_preferred = COALESCE((SELECT s.is_preferred FROM temp.author_alias_stats s WHERE s.id = authors.id), 0),
        alias_book_count = COALESCE((SELECT s.alias_book_count FROM temp.author_alias_stats s WHERE s.id = authors.id), 0)
      WHERE is_preferred IS NOT COALESCE((SELECT s.is_preferred FROM temp.author_alias_stats s WHERE s.id = authors.id), 0)
         OR alias_book_count IS NOT COALESCE((SELECT s.alias_book_count FROM temp.author_alias_stats s WHERE s.id = authors.id), 0)
    `);
    db.exec('DROP TABLE temp.author_alias_stats');
  })();
  setMeta('authors_alias_counts_ready', '1');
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
    db.exec('DROP TABLE IF EXISTS temp.series_cover_pick');
    db.exec('CREATE TEMP TABLE series_cover_pick (id INTEGER PRIMARY KEY, cover_book_id TEXT)');
    db.exec(`
      INSERT INTO temp.series_cover_pick (id, cover_book_id)
      SELECT series_id, book_id
      FROM (
        SELECT
          bs.series_id AS series_id,
          bs.book_id AS book_id,
          ROW_NUMBER() OVER (
            PARTITION BY bs.series_id
            ORDER BY (bs.series_no IS NULL OR bs.series_no = ''), CAST(bs.series_no AS INTEGER), b.title, b.id
          ) AS rn
        FROM book_series bs
        JOIN active_books b ON b.id = bs.book_id
      )
      WHERE rn = 1
    `);
    db.exec(`
      UPDATE series_catalog
      SET cover_book_id = (SELECT p.cover_book_id FROM temp.series_cover_pick p WHERE p.id = series_catalog.id)
      WHERE cover_book_id IS NOT (SELECT p.cover_book_id FROM temp.series_cover_pick p WHERE p.id = series_catalog.id)
    `);
    db.exec('DROP TABLE temp.series_cover_pick');
  })();
  setMeta('series_cover_book_ids_ready', '1');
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
    db.exec('DELETE FROM opds_title_prefix_counts');
    db.exec(`
      INSERT INTO opds_title_prefix_counts (prefix, book_count)
      SELECT COALESCE(SUBSTR(title_search, 1, 1), '') AS prefix, COUNT(*) AS book_count
      FROM active_books
      GROUP BY COALESCE(SUBSTR(title_search, 1, 1), '')
    `);
  })();
  setMeta('opds_title_prefix_counts_ready', '1');
  await new Promise(r => setImmediate(r));
  console.log(`[index] catalog: genres done in ${((Date.now() - t2) / 1000).toFixed(1)} s, total ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  notifyCatalogLangsChange();
  await writeLibraryStatsSnapshotOffThread();
}

import { createCommunicationsStore } from './db/communications.js';

const _communicationsStore = createCommunicationsStore({
  db,
  getSetting,
  setSetting,
  encryptValue,
  decryptValue
});

export const {
  getSmtpSettings,
  setSmtpSettings,
  registerTelegramChat,
  removeTelegramChat,
  listTelegramAnnounceChats,
  countTelegramAnnounceChats,
  syncTelegramChatsFromLinkedUsers,
  getTelegramSettings,
  setTelegramSettings,
  resolveTelegramApiBase,
  resolveTelegramRuntimeConfig,
  resolveTelegramTokenForAdmin
} = _communicationsStore;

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
  CREATE TABLE IF NOT EXISTS opds_title_prefix_counts (
    prefix TEXT PRIMARY KEY,
    book_count INTEGER NOT NULL
  ) WITHOUT ROWID;
`);

export const CATALOG_LANG_KIND = { authors: 1, series: 2, genres: 3 };

/** Таблица заполнена полным пересчётом; до этого списки с языками считают по книгам. */
export function catalogLangCountsReady() {
  return getMeta('catalog_lang_counts_ready') === '1';
}

/** Денормализованные authors.is_preferred / alias_book_count готовы к чтению по partial-индексу. */
export function authorsAliasCountsReady() {
  return getMeta('authors_alias_counts_ready') === '1';
}

/** Предрасчитанные series_catalog.cover_book_id готовы к O(1)-чтению в OPDS. */
export function seriesCoverBookIdsReady() {
  return getMeta('series_cover_book_ids_ready') === '1';
}

/** Предрасчитанные depth-1 счётчики opds_title_prefix_counts готовы к чтению в OPDS. */
export function opdsTitlePrefixCountsReady() {
  return getMeta('opds_title_prefix_counts_ready') === '1';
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

import { createReadingPositionsStore } from './db/reading-positions.js';

const _readingPositionsStore = createReadingPositionsStore({
  db,
  recordUserActivity: (...args) => recordUserActivity(...args)
});

const { touchReaderBookRevision } = _readingPositionsStore;

export const {
  touchUserReaderRevision,
  getReaderBookSyncMeta,
  getReaderSyncIndex,
  getUserReaderActivitySyncMeta,
  getReadingPosition,
  migrateReadingPositionToV4,
  setReadingPositionCas,
  releaseReadingPositionSession,
  setReadingPositionIdleSteal,
  deleteReadingHistoryEntry,
  normalizeReadingHistoryTimestamp,
  upsertReadingHistoryEntry
} = _readingPositionsStore;

import { createReaderBookmarksAnnotationsStore, READER_ANNOTATION_COLORS } from './db/reader-bookmarks-annotations.js';
export { READER_ANNOTATION_COLORS };

const _readerBmAnnStore = createReaderBookmarksAnnotationsStore({
  db,
  touchReaderBookRevision
});

export const {
  getReaderBookmarks,
  getAllReaderBookmarks,
  getAllReaderBookmarksPage,
  addReaderBookmark,
  deleteReaderBookmark,
  updateReaderBookmarkTitle,
  getReaderAnnotations,
  getAllReaderAnnotations,
  getAllReaderAnnotationsPage,
  queryReaderAnnotations,
  getReaderAnnotationFacets,
  deleteReaderAnnotationsBulk,
  setReaderAnnotationsColorBulk,
  addReaderAnnotation,
  updateReaderAnnotation,
  deleteReaderAnnotation
} = _readerBmAnnStore;

import { createUserPrefsStatsStore } from './db/user-prefs-stats.js';

const _userPrefsStatsStore = createUserPrefsStatsStore({
  db,
  getUserByUsername,
  getUserByEmail: (email) => _oidcStore.getUserByEmail(email),
  normalizeLookupEmail,
  isEreaderEmailAllowedForUser,
  recordUserActivity: (...args) => recordUserActivity(...args)
});

export const {
  getUserBrowseViewPrefs,
  getUserContentLangsRaw,
  setUserContentLangsRaw,
  getUserHideRead,
  setUserHideRead,
  getUserDownloadFormat,
  setUserDownloadFormat,
  getUserHomeLayoutRaw,
  setUserHomeLayoutRaw,
  getUserTelegramDigest,
  setUserTelegramDigest,
  setUserBrowseViewPrefs,
  getEreaderEmail,
  setUserEreaderEmail,
  assertAccountEmailAvailable,
  assertEreaderEmailAvailable,
  setUserAccountEmail,
  setEreaderEmail,
  recordUserDownload,
  getUserDownloadedBooks,
  getUserSentBooks,
  getReadBooks,
  getReadBooksCount,
  invalidateReadCache,
  getReadBookIdSet,
  getFullyReadSeriesNames,
  getUserStats,
  getUserReadingStats,
  getUserYearReview,
  getAdminUserActivity,
  getReadingGoal,
  setReadingGoal
} = _userPrefsStatsStore;

import { createOidcStore, OIDC_PROVIDER, sanitizeOidcUsername, oidcAdminClaimMatches } from './db/oidc.js';
export { OIDC_PROVIDER, sanitizeOidcUsername, oidcAdminClaimMatches };

const _oidcStore = createOidcStore({
  db,
  getSetting,
  setSetting,
  encryptValue,
  decryptValue,
  normalizeLookupEmail,
  getUserByUsername,
  hashPassword,
  resetUserStmt: () => _usersStore.resetStatements()
});

export const {
  getOidcSettings,
  setOidcSettings,
  isOidcRegistrationBlocked,
  getUserByEmail,
  getOauthUser,
  linkOauthUser,
  allocateUniqueUsername,
  createOidcUser,
  promoteUserToAdmin,
  resolveOrProvisionOidcUser
} = _oidcStore;

import { createMaintenanceAndRatingsStore, getSuppressedBookSubquery } from './db/maintenance-and-ratings.js';
export { getSuppressedBookSubquery };

const _maintRatingsStore = createMaintenanceAndRatingsStore({
  db, getMeta, setMeta,
  refreshCatalogBookCounts
});

export const {
  suppressBook,
  unsuppressBook,
  unsuppressAll,
  isBookSuppressed,
  getSuppressedBooks,
  countSuppressedBooks,
  countIndexedDeletedBooks,
  getDbBreakdown,
  isDbBreakdownFresh,
  markDbBreakdownUnsupported,
  storeDbBreakdownFromStatRows,
  addScheduleLog,
  getScheduleLog,
  getSuppressedBookIds,
  setBookRating,
  removeBookRating,
  getBookRating,
  getBookAverageRating
} = _maintRatingsStore;
