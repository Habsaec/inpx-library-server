/**
 * Portable backup: everything that is NOT the catalog (users, settings, sources, shelves, per-book user data,
 * appearance files) as gzipped JSONL, restorable on a clean server before or after re-indexing.
 *
 * Book-bound rows carry a fingerprint (lib_id + archive + file + ext), never a trusted book id: ids differ
 * between servers (`6:857614` here can be another book there). On import such rows are written under a
 * namespaced id `restore:<stamp>:<oldId>` together with a `detached_book_refs` row (source_id NULL, never
 * expires); `reattachDetachedUserData` then moves them onto the real books — now, or when indexing creates them.
 * Merge rule: rows that already exist win (INSERT OR IGNORE / UPDATE OR IGNORE).
 *
 * The compressed input is streamed to disk before a single database transaction applies the restore.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import {
  db, runWithForeignKeysOff, reattachDetachedUserData, touchUserReaderRevision, encryptValue, decryptValue,
  normalizeReadingHistoryTimestamp
} from '../db.js';
import { config } from '../config.js';
import { createEncryptTransform, openBackupSource } from './portable-backup-crypto.js';
import { resolvePendingFavorites } from './pending-favorites.js';

export function importPortableBackupInWorker(filePath, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./portable-restore-worker.js', import.meta.url), {
      execArgv: [],
      env: { ...process.env, DATA_DIR: config.dataDir },
      workerData: { filePath, options }
    });
    worker.once('message', ({ summary, error }) => {
      if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
      else resolve(summary);
    });
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`Portable restore worker exited without a result (${code})`)));
  });
}

export const PORTABLE_BACKUP_FORMAT = 'inpx-portable-backup';
export const PORTABLE_BACKUP_VERSION = 1;
const RESTORE_CHUNK_SIZE = 250;
const RESTORE_CHUNK_YIELD_MS = 5;

/** Book-bound tables (rows exported with a fingerprint). Auto-increment `id` is not kept (new ids on import). */
const BOOK_TABLES = [
  'bookmarks', 'read_books', 'book_ratings', 'reading_history', 'reading_positions',
  'reader_bookmarks', 'reader_annotations', 'reader_book_revisions', 'want_to_read',
  'user_downloads', 'reading_time_daily', 'ereader_sends'
];
const AUTO_ID_TABLES = new Set(['reader_bookmarks', 'reader_annotations']);

/** Plain user / settings tables copied column by column. */
const SIMPLE_TABLES = [
  { type: 'not_recommended', table: 'not_recommended_authors' },
  { type: 'reading_goal', table: 'reading_goals' },
  { type: 'kosync_key', table: 'kosync_keys' },
  { type: 'telegram_chat', table: 'telegram_chats' },
  { type: 'oauth_user', table: 'oauth_users' },
  { type: 'excluded_filter', table: 'excluded_filters' },
  { type: 'setting', table: 'settings' }
];

/**
 * Every table is classified: exported by this module, or skipped on purpose. `test/portable-backup.test.js`
 * fails when the schema has a table that is in neither list — a new user table must not silently drop out.
 */
export const PORTABLE_EXPORTED_TABLES = new Set([
  ...BOOK_TABLES, ...SIMPLE_TABLES.map((s) => s.table),
  'users', 'shelves', 'shelf_books', 'smart_shelves', 'favorite_authors', 'favorite_series',
  'pending_favorite_authors', 'pending_favorite_series',
  'collections', 'collection_items', 'collection_pins', 'sources'
]);
export const PORTABLE_SKIPPED_TABLES = new Set([
  // catalog / derived: rebuilt by indexing
  'books', 'authors', 'series_catalog', 'genres_catalog', 'book_authors', 'book_series', 'book_genres',
  'book_details_cache', 'cover_tones', 'book_files', 'book_reviews', 'calibre_book_state', 'catalog_lang_counts', 'opds_title_prefix_counts',
  'author_name_tokens', 'series_name_tokens', 'search_title_tokens', 'active_book_ids', 'index_previous_dates',
  'active_books_projection_state', 'library_dedup_projection', 'duplicate_scan_keys',
  'flibusta_author_portrait', 'flibusta_author_shard', 'suppressed_books', 'book_works', 'book_cover_overrides', 'book_metadata_overrides',
  // restore machinery / runtime state
  'book_swaps', 'book_file_writes', // transient status of local background writes
  'detached_book_refs', 'meta', 'scan_schedule_log', 'system_events', 'user_reader_revisions',
  // bounded admin activity journal (derived trail); not carried across restore
  'user_activity_log',
  // KOReader progress is keyed by a per-download document hash that maps to a book only after a download
  'kosync_documents', 'kosync_progress',
  // ephemeral tokens
  'app_pairing_tokens', 'password_reset_tokens', 'telegram_link_tokens',
  // on-demand FantLab & LitRes caches (refetched from API)
  'fantlab_book_links', 'fantlab_responses_cache',
  'litres_book_links', 'litres_reviews_cache'
]);

/**
 * Secrets stored encrypted with a key derived from this install's session secret (`data/.session-secret`).
 * They travel as plain text (`enc: 1`) and are re-encrypted with the target server's key on import —
 * otherwise a restore onto a fresh install would carry values nobody can decrypt.
 */
/** Tied to this install (key encrypted with its session secret): never exported, never imported. */
const LOCAL_ONLY_SETTINGS = new Set(['backup_key', 'backup_key_salt']);
const ENCRYPTED_SETTINGS = new Set(['smtp_pass', 'telegram_bot_token', 'oidc_client_secret', 'recaptcha_secret_key']);

const UI_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const UI_FILE_MAX_BYTES = 16 * 1024 * 1024;
const SLICE_MS = 40;

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

function tableExists(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/* Restore applies many rows of the same handful of tables. Caching the column list and the
   prepared INSERT per generated SQL avoids PRAGMA + prepare on every restored row. */
const _tableColumnsCache = new Map();
const _insertStatementCache = new Map();

function tableColumns(name) {
  let cols = _tableColumnsCache.get(name);
  if (!cols) {
    cols = db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name);
    _tableColumnsCache.set(name, cols);
  }
  return cols;
}

/* ───────────────────────────── export ───────────────────────────── */

/** Keyset paging by rowid: no statement stays open across awaits. */
async function* pageRows(table, { joins = '', select = '', where = '1', pageSize = 2000 } = {}) {
  if (!tableExists(table)) return;
  const stmt = db.prepare(`
    SELECT t.rowid AS _rid, t.*${select} FROM ${table} t ${joins}
    WHERE t.rowid > ? AND (${where}) ORDER BY t.rowid LIMIT ${pageSize}
  `);
  let last = 0;
  for (;;) {
    const rows = stmt.all(last);
    if (!rows.length) return;
    last = rows[rows.length - 1]._rid;
    for (const row of rows) {
      delete row._rid;
      yield row;
    }
    await yieldLoop();
  }
}

function pick(row, drop = []) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('_') || drop.includes(key)) continue;
    out[key] = value;
  }
  return out;
}

const FP_SELECT = `, COALESCE(b.lib_id, d.lib_id) AS _lib, COALESCE(b.archive_name, d.archive_name) AS _arc,
  COALESCE(b.file_name, d.file_name) AS _file, COALESCE(b.ext, d.ext) AS _ext, (b.id IS NOT NULL OR d.old_book_id IS NOT NULL) AS _known`;
const FP_JOINS = 'LEFT JOIN books b ON b.id = t.book_id LEFT JOIN detached_book_refs d ON d.old_book_id = t.book_id';

function fingerprintOf(row) {
  return { id: row.book_id, lib: row._lib || '', arc: row._arc || '', file: row._file || '', ext: row._ext || '' };
}

/**
 * Writes the backup to `out` (any Writable). Returns { records, bytesIn } counts per type.
 */
export async function writePortableBackup(out, { appVersion = '', encryption = null } = {}) {
  const gz = zlib.createGzip({ level: 6 });
  // Without a backup password the file is plain and carries NO secrets (bot token, SMTP / OIDC passwords)
  const includeSecrets = Boolean(encryption);
  const done = encryption
    ? pipeline(gz, createEncryptTransform(encryption.key, encryption.salt), out)
    : pipeline(gz, out);
  const counts = {};
  let chunk = [];
  let chunkBytes = 0;
  let sliceStart = Date.now();

  const flush = async () => {
    if (!chunk.length) return;
    const data = chunk.join('');
    chunk = [];
    chunkBytes = 0;
    if (!gz.write(data)) await once(gz, 'drain');
    if (Date.now() - sliceStart > SLICE_MS) {
      await yieldLoop();
      sliceStart = Date.now();
    }
  };
  const emit = async (type, r, fp) => {
    const line = `${JSON.stringify(fp ? { t: type, r, fp } : { t: type, r })}\n`;
    chunk.push(line);
    chunkBytes += line.length;
    counts[type] = (counts[type] || 0) + 1;
    if (chunkBytes > 256 * 1024) await flush();
  };

  chunk.push(`${JSON.stringify({
    format: PORTABLE_BACKUP_FORMAT, version: PORTABLE_BACKUP_VERSION, appVersion, createdAt: new Date().toISOString(),
    encrypted: includeSecrets, secrets: includeSecrets
  })}\n`);

  try {
    // accounts first: every later record is applied only for users that exist
    for await (const row of pageRows('users')) await emit('user', pick(row, ['session_gen']));
    // uploaded (non-builtin) collections with their author/title items
    if (tableExists('collections')) {
      for await (const row of pageRows('collections', { where: 't.builtin = 0' })) {
        const items = db.prepare('SELECT position, author, title, year, note FROM collection_items WHERE collection_id = ? ORDER BY position').all(row.id);
        await emit('collection', { ...pick(row, ['id', 'matched_at', 'content_hash']), items });
      }
    }
    for await (const row of pageRows('shelves')) await emit('shelf', pick(row));
    for await (const row of pageRows('shelf_books', { joins: FP_JOINS, select: FP_SELECT })) {
      if (row._known) await emit('shelf_book', pick(row, ['book_id']), fingerprintOf(row));
    }
    for await (const row of pageRows('smart_shelves')) await emit('smart_shelf', pick(row));
    for await (const row of pageRows('favorite_authors', { joins: 'JOIN authors a ON a.id = t.author_id', select: ', a.name AS _name' })) {
      await emit('fav_author', { username: row.username, name: row._name, created_at: row.created_at });
    }
    for await (const row of pageRows('favorite_series', { joins: 'JOIN series_catalog s ON s.id = t.series_id', select: ', s.name AS _name' })) {
      await emit('fav_series', { username: row.username, name: row._name, created_at: row.created_at });
    }
    // Favorites still waiting for their catalog row travel as the same fav_* records, so a
    // restore-before-index install does not lose them on the next backup.
    for await (const row of pageRows('pending_favorite_authors')) {
      await emit('fav_author', { username: row.username, name: row.name, created_at: row.created_at });
    }
    for await (const row of pageRows('pending_favorite_series')) {
      await emit('fav_series', { username: row.username, name: row.name, created_at: row.created_at });
    }
    if (tableExists('collection_pins') && tableExists('collections')) {
      for await (const row of pageRows('collection_pins', { joins: 'JOIN collections c ON c.id = t.collection_id', select: ', c.slug AS _slug' })) {
        await emit('collection_pin', { username: row.username, slug: row._slug, pinned_at: row.pinned_at });
      }
    }
    for (const spec of SIMPLE_TABLES) {
      for await (const row of pageRows(spec.table)) {
        const r = pick(row);
        if (spec.table === 'settings' && LOCAL_ONLY_SETTINGS.has(r.key)) continue;
        if (spec.table === 'settings' && ENCRYPTED_SETTINGS.has(r.key)) {
          if (!includeSecrets || !r.value) continue;
          const plain = decryptValue(r.value);
          if (!plain) continue; // cannot be decrypted with this install's key: nothing to carry over
          await emit(spec.type, { key: r.key, value: plain, enc: 1 });
          continue;
        }
        await emit(spec.type, r);
      }
    }
    for await (const row of pageRows('sources')) await emit('source', pick(row, ['id', 'last_indexed_at', 'book_count']));
    for (const table of BOOK_TABLES) {
      const drop = AUTO_ID_TABLES.has(table) ? ['book_id', 'id'] : ['book_id'];
      for await (const row of pageRows(table, { joins: FP_JOINS, select: FP_SELECT })) {
        if (row._known) await emit(table, pick(row, drop), fingerprintOf(row));
      }
    }
    // appearance files (logo, background, header, custom font)
    const uiDir = path.join(config.dataDir, 'ui');
    let uiNames = [];
    try { uiNames = await fs.promises.readdir(uiDir); } catch { /* no custom appearance */ }
    for (const name of uiNames) {
      if (!UI_FILE_RE.test(name)) continue;
      const full = path.join(uiDir, name);
      const stat = await fs.promises.stat(full).catch(() => null);
      if (!stat?.isFile() || stat.size > UI_FILE_MAX_BYTES) continue;
      await emit('ui_file', { name, b64: (await fs.promises.readFile(full)).toString('base64') });
    }
    await flush();
    gz.end();
  } catch (error) {
    gz.destroy(error);
    await done.catch(() => {});
    throw error;
  }
  await done;
  return counts;
}

/** Writes a backup file atomically (`.part` → rename). */
export async function writePortableBackupFile(filePath, opts) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const part = `${filePath}.part`;
  try {
    const counts = await writePortableBackup(fs.createWriteStream(part), opts);
    await fs.promises.rename(part, filePath);
    return counts;
  } catch (error) {
    await fs.promises.unlink(part).catch(() => {});
    throw error;
  }
}

/* ───────────────────────────── import ───────────────────────────── */

class BackupFormatError extends Error {
  constructor(message) {
    super(message);
    this.code = 'INVALID_BACKUP';
  }
}

function insertByColumns(table, row, { orIgnore = true, drop = [] } = {}) {
  const cols = tableColumns(table);
  const keys = Object.keys(row).filter((k) => cols.includes(k) && !drop.includes(k));
  if (!keys.length) return 0;
  const sql = `INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`;
  let stmt = _insertStatementCache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    _insertStatementCache.set(sql, stmt);
  }
  return stmt.run(...keys.map((k) => row[k])).changes;
}

function rewriteHomeLayout(raw, maps) {
  if (!raw) return raw;
  try {
    const layout = JSON.parse(raw);
    if (Array.isArray(layout?.shelfOrder)) {
      layout.shelfOrder = layout.shelfOrder.map((key) => {
        const m = /^(shelf|smart):(\d+)$/.exec(String(key));
        if (!m) return null;
        const mapped = (m[1] === 'shelf' ? maps.shelf : maps.smart).get(Number(m[2]));
        return mapped ? `${m[1]}:${mapped}` : null;
      }).filter(Boolean);
    }
    return JSON.stringify(layout);
  } catch {
    return raw;
  }
}

/**
 * Imports a portable backup file.
 * @param {string} filePath  gzipped JSONL, optionally encrypted (see portable-backup-crypto.js)
 * @param {{ dryRun?: boolean, replaceUsers?: boolean, includeSources?: boolean, includeSettings?: boolean, password?: string }} opts
 * @returns summary with per-type counts
 */
export async function importPortableBackup(filePath, {
  dryRun = false, replaceUsers = false, includeSources = true, includeSettings = true, password = ''
} = {}) {
  const summary = {
    dryRun, header: null,
    users: { created: 0, replaced: 0, kept: 0, invalid: 0 },
    shelves: 0, smartShelves: 0, collections: 0,
    bookRows: 0, bookRefs: 0, favorites: 0, settings: 0, sources: 0, uiFiles: 0, skipped: 0,
    matchedNow: 0
  };
  const stamp = { value: '' };
  const maps = { shelf: new Map(), smart: new Map() };
  const touchedUsers = new Set();
  const homeRewrite = new Set();
  const userExists = new Map();
  const seenRefs = new Set();
  const restoreDir = await fs.promises.mkdtemp(path.join(config.dataDir, '.restore-'));
  const uiChanges = [];
  let staging;
  let preserveRestoreDir = false;

  const hasUser = (username) => {
    if (!userExists.has(username)) userExists.set(username, Boolean(db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)));
    return userExists.get(username);
  };
  const restoreId = (fp) => `restore:${stamp.value}:${fp.id}`;
  const ensureRef = (fp) => {
    const id = restoreId(fp);
    if (!seenRefs.has(id)) {
      seenRefs.add(id);
      if (!dryRun) {
        const added = db.prepare(`
          INSERT OR IGNORE INTO detached_book_refs(old_book_id, lib_id, archive_name, file_name, ext, source_id, size, title_key)
          VALUES(?, ?, ?, ?, ?, NULL, 0, '')
        `).run(id, fp.lib, fp.arc, fp.file, fp.ext).changes;
        if (added) summary.bookRefs += 1;
      } else {
        summary.bookRefs += 1;
      }
    }
    return id;
  };

  const userCols = tableColumns('users');
  const applyUser = (r) => {
    const username = String(r.username || '').trim();
    if (!username) { summary.users.invalid += 1; return; }
    const exists = hasUser(username);
    if (exists && !replaceUsers) { summary.users.kept += 1; return; }
    if (dryRun) { summary.users[exists ? 'replaced' : 'created'] += 1; userExists.set(username, true); return; }
    /* session_gen is never taken from the backup (it is dropped on export): a restored or
       replaced account gets a fresh nonzero generation, so an old session cookie cannot
       authenticate after delete + re-import and replaceUsers ends previous sessions. */
    const keys = Object.keys(r).filter((k) => userCols.includes(k) && k !== 'username' && k !== 'session_gen');
    const nextSessionGen = crypto.randomInt(1, 0x7fffffff);
    const attempt = (cols) => {
      if (exists) {
        db.prepare(`UPDATE users SET ${[...cols.map((k) => `${k} = ?`), 'session_gen = ?'].join(', ')} WHERE username = ?`)
          .run(...cols.map((k) => r[k]), nextSessionGen, username);
      } else {
        db.prepare(`INSERT INTO users(username${cols.map((k) => `, ${k}`).join('')}, session_gen) VALUES(?${cols.map(() => ', ?').join('')}, ?)`)
          .run(username, ...cols.map((k) => r[k]), nextSessionGen);
      }
    };
    try {
      attempt(keys);
    } catch {
      try {
        attempt(keys.filter((k) => !['email', 'ereader_email', 'telegram_id'].includes(k))); // identity clash with another account
      } catch { summary.users.invalid += 1; return; }
    }
    summary.users[exists ? 'replaced' : 'created'] += 1;
    userExists.set(username, true);
    homeRewrite.add(username);
    touchedUsers.add(username);
  };

  const apply = (rec) => {
    const { t, r, fp } = rec;
    switch (t) {
      case 'collection': {
        if (!tableExists('collections') || !r?.slug) { summary.skipped += 1; break; }
        if (db.prepare('SELECT 1 FROM collections WHERE slug = ?').get(r.slug)) { summary.skipped += 1; break; }
        summary.collections += 1;
        if (dryRun) break;
        const id = Number(db.prepare(`
          INSERT INTO collections(slug, title, description, source, source_url, display_order, builtin, enabled)
          VALUES(?, ?, ?, ?, ?, ?, 0, ?)
        `).run(r.slug, r.title || r.slug, r.description || '', r.source || '', r.source_url || '', Number(r.display_order) || 0, r.enabled === 0 ? 0 : 1).lastInsertRowid);
        const item = db.prepare('INSERT OR IGNORE INTO collection_items(collection_id, position, author, title, year, note) VALUES(?, ?, ?, ?, ?, ?)');
        for (const it of Array.isArray(r.items) ? r.items : []) item.run(id, Number(it.position) || 0, it.author || '', it.title || '', it.year ?? null, it.note || '');
        break;
      }
      case 'shelf': {
        const existing = db.prepare('SELECT id FROM shelves WHERE username = ? AND name = ?').get(r.username, r.name);
        if (existing) { maps.shelf.set(Number(r.id), existing.id); summary.skipped += 1; break; }
        if (!hasUser(r.username)) { summary.skipped += 1; break; }
        summary.shelves += 1;
        if (dryRun) { maps.shelf.set(Number(r.id), -1); break; }
        const res = db.prepare('INSERT INTO shelves(username, name, description, created_at, on_home, is_shared) VALUES(?, ?, ?, ?, ?, ?)')
          .run(r.username, r.name, r.description || '', r.created_at || null, Number(r.on_home) || 0, Number(r.is_shared) ? 1 : 0);
        maps.shelf.set(Number(r.id), Number(res.lastInsertRowid));
        break;
      }
      case 'shelf_book': {
        const shelfId = maps.shelf.get(Number(r.shelf_id));
        if (!shelfId || !fp) { summary.skipped += 1; break; }
        const id = ensureRef(fp);
        summary.bookRows += 1;
        if (!dryRun) db.prepare('INSERT OR IGNORE INTO shelf_books(shelf_id, book_id, added_at) VALUES(?, ?, ?)').run(shelfId, id, r.added_at || null);
        break;
      }
      case 'smart_shelf': {
        if (!hasUser(r.username)) { summary.skipped += 1; break; }
        const existing = db.prepare('SELECT id FROM smart_shelves WHERE username = ? AND name = ? AND query = ?').get(r.username, r.name, r.query);
        if (existing) { maps.smart.set(Number(r.id), existing.id); summary.skipped += 1; break; }
        summary.smartShelves += 1;
        if (dryRun) { maps.smart.set(Number(r.id), -1); break; }
        const res = db.prepare('INSERT INTO smart_shelves(username, name, query, created_at, on_home) VALUES(?, ?, ?, ?, ?)')
          .run(r.username, r.name, r.query, r.created_at || null, Number(r.on_home) || 0);
        maps.smart.set(Number(r.id), Number(res.lastInsertRowid));
        break;
      }
      case 'user': applyUser(r); break;
      case 'fav_author': {
        if (!hasUser(r.username)) { summary.skipped += 1; break; }
        const name = String(r.name || '').trim();
        if (!name) { summary.skipped += 1; break; }
        const row = db.prepare('SELECT id FROM authors WHERE name = ?').get(name);
        summary.favorites += 1;
        if (!dryRun) {
          if (row) {
            db.prepare('INSERT OR IGNORE INTO favorite_authors(username, author_id, created_at) VALUES(?, ?, ?)').run(r.username, row.id, r.created_at || null);
          } else {
            // The catalog is not indexed yet: keep the favorite by name until it is.
            db.prepare('INSERT OR IGNORE INTO pending_favorite_authors(username, name, created_at) VALUES(?, ?, ?)').run(r.username, name, r.created_at || null);
          }
        }
        break;
      }
      case 'fav_series': {
        if (!hasUser(r.username)) { summary.skipped += 1; break; }
        const name = String(r.name || '').trim();
        if (!name) { summary.skipped += 1; break; }
        const row = db.prepare('SELECT id FROM series_catalog WHERE name = ?').get(name);
        summary.favorites += 1;
        if (!dryRun) {
          if (row) {
            db.prepare('INSERT OR IGNORE INTO favorite_series(username, series_id, created_at) VALUES(?, ?, ?)').run(r.username, row.id, r.created_at || null);
          } else {
            db.prepare('INSERT OR IGNORE INTO pending_favorite_series(username, name, created_at) VALUES(?, ?, ?)').run(r.username, name, r.created_at || null);
          }
        }
        break;
      }
      case 'collection_pin': {
        if (!tableExists('collections') || !hasUser(r.username)) { summary.skipped += 1; break; }
        const row = db.prepare('SELECT id FROM collections WHERE slug = ?').get(r.slug);
        if (!dryRun && row) db.prepare('INSERT OR IGNORE INTO collection_pins(username, collection_id, pinned_at) VALUES(?, ?, ?)').run(r.username, row.id, r.pinned_at || null);
        break;
      }
      case 'setting': {
        if (!includeSettings || !r?.key || LOCAL_ONLY_SETTINGS.has(r.key)) { summary.skipped += 1; break; }
        summary.settings += 1;
        const value = r.enc && ENCRYPTED_SETTINGS.has(r.key) ? encryptValue(String(r.value ?? '')) : String(r.value ?? '');
        if (!dryRun) db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(r.key, value);
        break;
      }
      case 'source': {
        if (!includeSources || !r?.path) { summary.skipped += 1; break; }
        if (db.prepare('SELECT 1 FROM sources WHERE path = ?').get(r.path)) { summary.skipped += 1; break; }
        summary.sources += 1;
        // imported disabled: the path may not exist on this machine; the admin enables and indexes it
        if (!dryRun) insertByColumns('sources', { ...r, enabled: 0 }, { drop: ['id'] });
        break;
      }
      case 'ui_file': {
        if (!includeSettings || !UI_FILE_RE.test(String(r?.name || '')) || typeof r.b64 !== 'string') { summary.skipped += 1; break; }
        summary.uiFiles += 1;
        if (!dryRun) {
          const dir = path.join(config.dataDir, 'ui');
          const target = path.join(dir, r.name);
          const previous = path.join(restoreDir, `ui-original-${uiChanges.length}`);
          const next = path.join(restoreDir, 'ui-next');
          const data = Buffer.from(r.b64, 'base64');
          if (data.length > UI_FILE_MAX_BYTES) throw new BackupFormatError('Appearance file is too large');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(next, data, { flag: 'wx' });
          let hadPrevious = false;
          try {
            if (!fs.lstatSync(target).isFile()) throw new BackupFormatError('Appearance file target is not a regular file');
            fs.renameSync(target, previous);
            hadPrevious = true;
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
          const change = { target, previous, hadPrevious, installed: false };
          uiChanges.push(change);
          fs.renameSync(next, target);
          change.installed = true;
        }
        break;
      }
      default: {
        const simple = SIMPLE_TABLES.find((s) => s.type === t);
        if (simple && tableExists(simple.table)) {
          if (r.username && !hasUser(r.username)) { summary.skipped += 1; break; }
          if (!dryRun) insertByColumns(simple.table, r);
          break;
        }
        if (BOOK_TABLES.includes(t) && fp) {
          if (!r.username || !hasUser(r.username)) { summary.skipped += 1; break; }
          const id = ensureRef(fp);
          summary.bookRows += 1;
          if (dryRun) break;
          const row = { ...r, book_id: id };
          if (t === 'reading_history') row.last_opened_at = normalizeReadingHistoryTimestamp(row.last_opened_at);
          if (t === 'reader_book_revisions') {
            const now = new Date().toISOString();
            row.bookmarks_rev = now;
            row.annotations_rev = now;
          }
          insertByColumns(t, row);
          touchedUsers.add(r.username);
          break;
        }
        summary.skipped += 1;
      }
    }
  };

  try {
    staging = new Database(path.join(restoreDir, 'records.db'));
    staging.pragma('journal_mode = OFF');
    staging.exec('CREATE TABLE records (line TEXT NOT NULL)');
    const insert = staging.prepare('INSERT INTO records (line) VALUES (?)');
    const stageBatch = staging.transaction((lines) => {
      for (const line of lines) insert.run(line);
    });
    const input = await openBackupSource(filePath, password);
    const gunzip = zlib.createGunzip();
    const decompressed = pipeline(input, gunzip);
    // Await the pipeline independently of the readline iterator to verify the gzip trailer.
    decompressed.catch(() => {});
    const rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity });
    try {
      let batch = [];
      for await (const line of rl) {
        if (!line) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { throw new BackupFormatError('Invalid JSON line'); }
        if (!summary.header) {
          if (rec?.format !== PORTABLE_BACKUP_FORMAT) throw new BackupFormatError('Not a portable backup');
          if (Number(rec.version) > PORTABLE_BACKUP_VERSION) throw new BackupFormatError('Backup is from a newer version');
          summary.header = rec;
          stamp.value = String(rec.createdAt || '').replace(/[^0-9TZ]/g, '').slice(0, 20) || 'x';
          continue;
        }
        if (!rec || typeof rec.t !== 'string') throw new BackupFormatError('Invalid backup record');
        batch.push(line);
        if (batch.length >= 400 || line.length > 64 * 1024) {
          stageBatch(batch);
          batch = [];
          await yieldLoop();
        }
      }
      await decompressed;
      if (!summary.header) throw new BackupFormatError('Empty file');
      stageBatch(batch);
    } catch (error) {
      gunzip.destroy();
      await decompressed.catch(() => {});
      if (error instanceof BackupFormatError) throw error;
      throw new BackupFormatError(`Backup file cannot be read: ${error.message}`);
    }

    if (dryRun) {
      let lastRowid = 0;
      const selectChunk = staging.prepare('SELECT rowid, line FROM records WHERE rowid > ? ORDER BY rowid LIMIT ?');
      for (;;) {
        const rows = selectChunk.all(lastRowid, RESTORE_CHUNK_SIZE);
        if (!rows.length) break;
        for (const row of rows) apply(JSON.parse(row.line));
        lastRowid = rows[rows.length - 1].rowid;
        if (rows.length === RESTORE_CHUNK_SIZE) await yieldLoop();
      }
      return summary;
    }

    // Validate and install appearance files upfront before any database chunk commits so a
    // bad appearance target or oversized payload leaves both the DB and UI files untouched.
    for (const { line } of staging.prepare('SELECT line FROM records ORDER BY rowid').iterate()) {
      if (!line.includes('"ui_file"')) continue;
      const rec = JSON.parse(line);
      if (rec.t === 'ui_file') apply(rec);
    }

    const applyChunk = db.transaction((records) => {
      for (const rec of records) apply(rec);
    });
    const selectChunk = staging.prepare('SELECT rowid, line FROM records WHERE rowid > ? ORDER BY rowid LIMIT ?');
    let lastRowid = 0;
    let chunksApplied = 0;
    for (;;) {
      const rows = selectChunk.all(lastRowid, RESTORE_CHUNK_SIZE);
      if (!rows.length) break;
      lastRowid = rows[rows.length - 1].rowid;
      const batch = [];
      for (const row of rows) {
        const rec = JSON.parse(row.line);
        if (rec.t !== 'ui_file') batch.push(rec);
      }
      if (batch.length) {
        runWithForeignKeysOff(() => applyChunk.immediate(batch));
        chunksApplied += 1;
      }
      if (rows.length === RESTORE_CHUNK_SIZE) await delay(RESTORE_CHUNK_YIELD_MS);
    }

    if (chunksApplied > 0) await delay(RESTORE_CHUNK_YIELD_MS);
    const finalizeRestore = db.transaction(() => {
      for (const username of homeRewrite) {
        const row = db.prepare('SELECT home_layout FROM users WHERE username = ?').get(username);
        if (row?.home_layout) {
          db.prepare('UPDATE users SET home_layout = ? WHERE username = ?').run(rewriteHomeLayout(row.home_layout, maps), username);
        }
      }
      summary.matchedNow = reattachDetachedUserData(null);
      resolvePendingFavorites();
      for (const username of touchedUsers) {
        touchUserReaderRevision(username, 'read_books_rev');
        touchUserReaderRevision(username, 'reading_history_rev');
      }
    });
    runWithForeignKeysOff(() => finalizeRestore.immediate());
    return summary;
  } catch (error) {
    const rollbackErrors = [];
    for (const { target, previous, hadPrevious, installed } of uiChanges.reverse()) {
      try {
        if (installed) fs.unlinkSync(target);
        if (hadPrevious) fs.renameSync(previous, target);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      preserveRestoreDir = true;
      throw new AggregateError([error, ...rollbackErrors], `Restore failed and appearance files need recovery from ${restoreDir}`);
    }
    throw error;
  } finally {
    staging?.close();
    if (!preserveRestoreDir) await fs.promises.rm(restoreDir, { recursive: true, force: true }).catch((error) => {
      console.warn('[backup] Could not remove restore staging directory:', error.message);
    });
  }
}
