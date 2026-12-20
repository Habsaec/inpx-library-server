/**
 * Formal SQL migrations runner backed by SQLite's PRAGMA user_version.
 *
 * The existing schema is bootstrapped via idempotent `CREATE TABLE IF NOT EXISTS`
 * and `ALTER TABLE` statements in `db.js#initDb()`. This runner is layered on top
 * of that for future *forward-only* schema changes that need versioning,
 * one-time data migrations, or atomic multi-statement upgrades.
 *
 * Each migration is an object: { version: number, name: string, up(db) }.
 * Migrations are applied in ascending order, transactionally, and the version is
 * recorded in PRAGMA user_version. A migration runs at most once.
 *
 * Adding a migration:
 *   1. Append a new entry to MIGRATIONS with version = max+1.
 *   2. Implement `up(db)` using `db.exec(...)` / `db.prepare(...).run(...)`.
 *   3. Restart the server — the runner executes pending migrations on init.
 */

import { logSystemEvent } from './system-events.js';

/** @typedef {{ version: number, name: string, up: (db: import('better-sqlite3').Database) => void }} Migration */

/** @type {Migration[]} */
export const MIGRATIONS = [
  {
    version: 1,
    name: 'users_oidc_email_and_local_password',
    up(db) {
      const columns = db.prepare(`PRAGMA table_info(users)`).all();
      if (!columns.some((c) => c.name === 'email')) {
        db.exec(`ALTER TABLE users ADD COLUMN email TEXT DEFAULT ''`);
      }
      if (!columns.some((c) => c.name === 'has_local_password')) {
        db.exec(`ALTER TABLE users ADD COLUMN has_local_password INTEGER NOT NULL DEFAULT 1`);
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique
        ON users(email)
        WHERE email IS NOT NULL AND email != ''
      `);
    }
  },
  {
    version: 2,
    name: 'reading_history_utc_sort_order',
    up(db) {
      db.exec(`
        UPDATE reading_history
        SET last_opened_at = CASE
          WHEN strftime('%f', last_opened_at) LIKE '%.000' THEN datetime(last_opened_at)
          ELSE strftime('%Y-%m-%d %H:%M:%f', last_opened_at)
        END
        WHERE substr(last_opened_at, 11, 1) = 'T' AND julianday(last_opened_at) IS NOT NULL
      `);
    }
  },
  {
    version: 3,
    name: 'fantlab_cache',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS fantlab_book_links (
          book_id TEXT PRIMARY KEY,
          work_id INTEGER NOT NULL,
          work_name TEXT NOT NULL DEFAULT '',
          work_name_orig TEXT NOT NULL DEFAULT '',
          work_type TEXT NOT NULL DEFAULT '',
          work_year INTEGER,
          author_name TEXT NOT NULL DEFAULT '',
          rating REAL,
          voters INTEGER NOT NULL DEFAULT 0,
          total_responses INTEGER NOT NULL DEFAULT 0,
          fetched_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS fantlab_responses_cache (
          work_id INTEGER NOT NULL,
          sort TEXT NOT NULL DEFAULT 'rating',
          page INTEGER NOT NULL,
          total_count INTEGER NOT NULL DEFAULT 0,
          items_json TEXT NOT NULL,
          fetched_at TEXT NOT NULL,
          PRIMARY KEY (work_id, sort, page)
        );
      `);
    }
  },
  {
    version: 4,
    name: 'litres_cache',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS litres_book_links (
          book_id TEXT PRIMARY KEY,
          art_id INTEGER NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          author_name TEXT NOT NULL DEFAULT '',
          work_year INTEGER,
          url TEXT NOT NULL DEFAULT '',
          rating REAL,
          voters INTEGER NOT NULL DEFAULT 0,
          fetched_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS litres_reviews_cache (
          art_id INTEGER NOT NULL,
          sort TEXT NOT NULL DEFAULT 'rating',
          page INTEGER NOT NULL,
          has_more INTEGER NOT NULL DEFAULT 0,
          items_json TEXT NOT NULL,
          fetched_at TEXT NOT NULL,
          PRIMARY KEY (art_id, sort, page)
        );
      `);
    }
  },
  {
    version: 5,
    name: 'review_links_follow_book_lifecycle',
    up(db) {
      const tables = new Set(
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((row) => row.name)
      );
      if (!tables.has('books')) return;

      const linkDeletes = [];
      if (tables.has('fantlab_book_links')) {
        linkDeletes.push('DELETE FROM fantlab_book_links WHERE book_id = OLD.id;');
      }
      if (tables.has('litres_book_links')) {
        linkDeletes.push('DELETE FROM litres_book_links WHERE book_id = OLD.id;');
      }
      if (!linkDeletes.length) return;
      const deleteBody = linkDeletes.join('\n        ');

      // Remove orphan bindings accumulated before this migration introduced lifecycle triggers.
      if (tables.has('fantlab_book_links')) {
        db.exec('DELETE FROM fantlab_book_links WHERE book_id NOT IN (SELECT id FROM books)');
      }
      if (tables.has('litres_book_links')) {
        db.exec('DELETE FROM litres_book_links WHERE book_id NOT IN (SELECT id FROM books)');
      }

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_review_links_books_delete
        AFTER DELETE ON books
        BEGIN
          ${deleteBody}
        END;
      `);

      // Only columns that identify the book/file/content. Counters, sort/search fields and
      // visibility flags deliberately stay out, otherwise every index pass would drop links.
      const availableColumns = new Set(db.prepare('PRAGMA table_info(books)').all().map((row) => row.name));
      const identityColumns = ['title', 'authors', 'lib_id', 'file_name', 'archive_name', 'ext', 'size']
        .filter((name) => availableColumns.has(name));
      if (!identityColumns.length) return;
      const changed = identityColumns.map((name) => `OLD.${name} IS NOT NEW.${name}`).join(' OR ');
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_review_links_books_metadata_update
        AFTER UPDATE OF ${identityColumns.join(', ')} ON books
        WHEN ${changed}
        BEGIN
          ${deleteBody}
        END;
      `);
    }
  },
  {
    version: 6,
    name: 'reader_local_ids_without_book_fk',
    up(db) {
      const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
      const columnsOf = (name) => new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => row.name));
      const hasColumns = (name, required) => hasTable(name) && required.every((column) => columnsOf(name).has(column));
      const rebuildWithoutBookFk = (table, createSql, columns) => {
        if (!hasTable(table)) return;
        if (!columns.split(', ').every((column) => columnsOf(table).has(column))) return;
        if (db.prepare(`PRAGMA foreign_key_list(${table})`).all().length === 0) return;
        db.exec(`DROP TABLE IF EXISTS ${table}__local_tmp`);
        db.exec(createSql.replace(`CREATE TABLE ${table}`, `CREATE TABLE ${table}__local_tmp`));
        db.exec(`INSERT INTO ${table}__local_tmp (${columns}) SELECT ${columns} FROM ${table}`);
        db.exec(`DROP TABLE ${table}`);
        db.exec(`ALTER TABLE ${table}__local_tmp RENAME TO ${table}`);
      };
      /* read_books/reading_history may store Android-local ids (local:<sha256>) that have no
         `books` row. Their FK to books(id) prevented that: mark-read silently inserted nothing
         and the history endpoint failed with SQLITE_CONSTRAINT_FOREIGNKEY. Rebuild the two
         tables without the FK while keeping all existing rows. Do NOT emulate the old cascade
         with an AFTER DELETE ON books trigger: source deletion/reindex deliberately deletes
         books with PRAGMA foreign_keys=OFF to preserve user data for re-attachment. */
      rebuildWithoutBookFk('read_books', `CREATE TABLE read_books (
        username TEXT NOT NULL,
        book_id TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (username, book_id)
      )`, 'username, book_id, created_at');
      rebuildWithoutBookFk('reading_history', `CREATE TABLE reading_history (
        username TEXT NOT NULL,
        book_id TEXT NOT NULL,
        last_opened_at TEXT DEFAULT CURRENT_TIMESTAMP,
        open_count INTEGER DEFAULT 1,
        PRIMARY KEY (username, book_id)
      )`, 'username, book_id, last_opened_at, open_count');
      if (hasColumns('read_books', ['username', 'book_id', 'created_at'])) {
        db.exec('CREATE INDEX IF NOT EXISTS idx_read_books_username ON read_books(username, book_id)');
      }
      if (hasColumns('reading_history', ['username', 'book_id', 'last_opened_at', 'open_count'])) {
        db.exec('CREATE INDEX IF NOT EXISTS idx_reading_history_username_opened ON reading_history(username, last_opened_at DESC)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_reading_history_book_id ON reading_history(book_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_reading_history_book_user_open ON reading_history(book_id, username, last_opened_at DESC)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_reading_history_username_book ON reading_history(username, book_id, last_opened_at DESC)');
      }
    }
  },
  {
    version: 7,
    name: 'reader_book_ids_nul_normalization',
    up(db) {
      /* Legacy U+FFFD URLs were persisted raw by older reader endpoints even though the catalog
         lookup maps U+FFFD back to NUL. Normalise those stored keys once so old positions,
         bookmarks, annotations, history, read state and reading time remain reachable after
         the endpoints switched to canonical ids. */
      const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
      const columnsOf = (name) => new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((column) => column.name));
      const hasBookId = (name) => hasTable(name) && columnsOf(name).has('book_id');
      const legacyWhere = "instr(book_id, char(65533)) > 0";
      const tables = [
        'read_books', 'reading_history', 'reading_positions', 'reader_bookmarks',
        'reader_annotations', 'reader_book_revisions'
      ];
      /* reading_time_daily rows for the same user/day merge by summing (same cap as
         moveUserBookRows); OR IGNORE would silently discard the legacy seconds. */
      if (hasTable('reading_time_daily') && ['username', 'book_id', 'day', 'seconds', 'updated_at'].every((c) => columnsOf('reading_time_daily').has(c))) {
        const legacyRows = db.prepare(`SELECT username, book_id, day, seconds, updated_at FROM reading_time_daily WHERE ${legacyWhere}`).all();
        const merge = db.prepare(`
          INSERT INTO reading_time_daily(username, book_id, day, seconds, updated_at)
          VALUES(?, ?, ?, ?, ?)
          ON CONFLICT(username, book_id, day) DO UPDATE SET
            seconds = MIN(86400, reading_time_daily.seconds + excluded.seconds),
            updated_at = CURRENT_TIMESTAMP
        `);
        for (const row of legacyRows) {
          merge.run(row.username, String(row.book_id).replace(/\uFFFD/g, '\0'), row.day,
            Math.max(0, Number(row.seconds) || 0), row.updated_at);
        }
        db.prepare(`DELETE FROM reading_time_daily WHERE ${legacyWhere}`).run();
      }
      const legacyDuplicateIds = new Map();
      for (const table of tables) {
        if (!hasBookId(table)) continue;
        if ((table === 'reader_bookmarks' || table === 'reader_annotations') && columnsOf(table).has('id')) {
          legacyDuplicateIds.set(table, db.prepare(`SELECT id FROM ${table} WHERE ${legacyWhere}`).pluck().all());
        }
        db.prepare(`
          UPDATE OR IGNORE ${table}
          SET book_id = replace(book_id, char(65533), char(0))
          WHERE ${legacyWhere}
        `).run();
        /* A canonical row already existed: keep it and drop the unmergeable legacy duplicate. */
        db.prepare(`DELETE FROM ${table} WHERE ${legacyWhere}`).run();
      }
      /* Unlike the PK tables, bookmark/annotation tables allow duplicate legacy + canonical
         copies after book_id normalisation. Prefer the pre-existing canonical row over the
         migrated legacy row (which may be stale), then keep the newest remaining copy. */
      db.exec('CREATE TEMP TABLE IF NOT EXISTS _migration_v7_legacy_ids (id INTEGER PRIMARY KEY)');
      try {
        for (const [table, keyColumn] of [['reader_bookmarks', 'position'], ['reader_annotations', 'cfi']]) {
          if (!['id', 'username', 'book_id', keyColumn].every((c) => hasTable(table) && columnsOf(table).has(c))) continue;
          const legacyIds = legacyDuplicateIds.get(table) || [];
          if (legacyIds.length) {
            db.exec('DELETE FROM _migration_v7_legacy_ids');
            const insertLegacy = db.prepare('INSERT OR IGNORE INTO _migration_v7_legacy_ids(id) VALUES(?)');
            for (const id of legacyIds) insertLegacy.run(id);
            db.prepare(`
              DELETE FROM ${table}
              WHERE id IN (SELECT id FROM _migration_v7_legacy_ids) AND EXISTS (
                SELECT 1 FROM ${table} x
                WHERE x.username = ${table}.username AND x.book_id = ${table}.book_id
                  AND x.${keyColumn} IS ${table}.${keyColumn}
                  AND x.id NOT IN (SELECT id FROM _migration_v7_legacy_ids)
              )
            `).run();
          }
          db.prepare(`
            DELETE FROM ${table} WHERE id NOT IN (
              SELECT MAX(id) FROM ${table} GROUP BY username, book_id, ${keyColumn}
            )
          `).run();
        }
      } finally {
        db.exec('DROP TABLE IF EXISTS _migration_v7_legacy_ids');
      }
      /* Favorites have a books FK. Normalize only rows whose canonical book exists (an
         orphan legacy favorite cannot be updated without violating the FK and stays hidden);
         when both raw and canonical favorite exist, keep the canonical row. */
      if (hasTable('bookmarks') && columnsOf('bookmarks').has('book_id')) {
        const hasBooks = hasTable('books');
        const bookExistsSql = hasBooks
          ? ' AND EXISTS (SELECT 1 FROM books b WHERE b.id = replace(bookmarks.book_id, char(65533), char(0)))'
          : '';
        db.prepare(`
          UPDATE OR IGNORE bookmarks
          SET book_id = replace(book_id, char(65533), char(0))
          WHERE ${legacyWhere}${bookExistsSql}
        `).run();
        db.prepare(`
          DELETE FROM bookmarks
          WHERE ${legacyWhere} AND EXISTS (
            SELECT 1 FROM bookmarks b2
            WHERE b2.username = bookmarks.username
              AND b2.book_id = replace(bookmarks.book_id, char(65533), char(0))
          )
        `).run();
      }
    }
  },
  {
    version: 8,
    name: 'unique_user_email_identity',
    up(db) {
      const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
      if (!hasTable('users')) return;
      const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
      if (!columns.has('email') || !columns.has('ereader_email')) return;
      /* Both account and e-reader email are password-reset identities. Enforce cross-field
         uniqueness atomically (SQLite serializes writers); app setters pre-check for friendly
         errors, but imports/OIDC/cluster races must not be able to commit a duplicate. */
      const conflict = (newEmail, newEreader) => `(
        (TRIM(COALESCE(${newEmail}, '')) <> '' AND (
          LOWER(TRIM(COALESCE(u.email, ''))) = LOWER(TRIM(${newEmail}))
          OR LOWER(TRIM(COALESCE(u.ereader_email, ''))) = LOWER(TRIM(${newEmail}))
        ))
        OR (TRIM(COALESCE(${newEreader}, '')) <> '' AND (
          LOWER(TRIM(COALESCE(u.email, ''))) = LOWER(TRIM(${newEreader}))
          OR LOWER(TRIM(COALESCE(u.ereader_email, ''))) = LOWER(TRIM(${newEreader}))
        ))
      )`;
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_users_email_identity_insert
        BEFORE INSERT ON users
        WHEN TRIM(COALESCE(NEW.email, '')) <> '' OR TRIM(COALESCE(NEW.ereader_email, '')) <> ''
        BEGIN
          SELECT RAISE(ABORT, 'Email already in use') WHERE EXISTS (
            SELECT 1 FROM users u WHERE u.username <> NEW.username AND ${conflict('NEW.email', 'NEW.ereader_email')}
          );
        END
      `);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_users_email_identity_update
        BEFORE UPDATE OF email, ereader_email ON users
        WHEN TRIM(COALESCE(NEW.email, '')) <> '' OR TRIM(COALESCE(NEW.ereader_email, '')) <> ''
        BEGIN
          SELECT RAISE(ABORT, 'Email already in use') WHERE EXISTS (
            SELECT 1 FROM users u WHERE u.username <> NEW.username AND ${conflict('NEW.email', 'NEW.ereader_email')}
          );
        END
      `);
    }
  },
  {
    version: 9,
    name: 'email_identity_changed_field_triggers',
    up(db) {
      const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
      if (!hasTable('users')) return;
      const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
      if (!columns.has('email') || !columns.has('ereader_email')) return;
      /* v8's single UPDATE OF email, ereader_email trigger re-checked both NEW values, so an
         unrelated change of one field was rejected while a legacy duplicate existed on the other.
         Split it: each trigger validates only the field that actually changed. */
      db.exec('DROP TRIGGER IF EXISTS trg_users_email_identity_update');
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_users_email_identity_update_email
        BEFORE UPDATE OF email ON users
        WHEN NEW.email IS NOT OLD.email AND TRIM(COALESCE(NEW.email, '')) <> ''
        BEGIN
          SELECT RAISE(ABORT, 'Email already in use') WHERE EXISTS (
            SELECT 1 FROM users u
            WHERE u.username <> NEW.username
              AND (
                LOWER(TRIM(COALESCE(u.email, ''))) = LOWER(TRIM(NEW.email))
                OR LOWER(TRIM(COALESCE(u.ereader_email, ''))) = LOWER(TRIM(NEW.email))
              )
          );
        END
      `);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_users_email_identity_update_ereader
        BEFORE UPDATE OF ereader_email ON users
        WHEN NEW.ereader_email IS NOT OLD.ereader_email AND TRIM(COALESCE(NEW.ereader_email, '')) <> ''
        BEGIN
          SELECT RAISE(ABORT, 'Email already in use') WHERE EXISTS (
            SELECT 1 FROM users u
            WHERE u.username <> NEW.username
              AND (
                LOWER(TRIM(COALESCE(u.email, ''))) = LOWER(TRIM(NEW.ereader_email))
                OR LOWER(TRIM(COALESCE(u.ereader_email, ''))) = LOWER(TRIM(NEW.ereader_email))
              )
          );
        END
      `);
    }
  },
  {
    version: 10,
    name: 'pending_favorite_authors_series',
    up(db) {
      /* Additive: favorites restored before the catalog is indexed are stored by name here
         and resolved into favorite_authors / favorite_series after indexing creates the rows. */
      db.exec(`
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
        `);
    }
  },
  {
    version: 11,
    name: 'users_last_login_at',
    up(db) {
      /* Sign-in timestamps are new. Seed them from the retained auth events so existing
         accounts do not look as if they never signed in until their next visit. */
      const hasUsers = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'`).get();
      if (!hasUsers) return;
      const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
      if (!columns.has('last_login_at')) {
        db.exec('ALTER TABLE users ADD COLUMN last_login_at TEXT DEFAULT NULL');
      }
      const hasEvents = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'system_events'`).get();
      if (!hasEvents) return;
      db.exec(`
        UPDATE users
        SET last_login_at = (
          SELECT MAX(se.created_at)
          FROM system_events se
          WHERE se.category = 'auth' AND julianday(se.created_at) >= julianday(users.created_at)
            AND se.message IN (
              'login successful', 'admin login successful',
              'lite login successful', 'oidc login successful', 'user registered'
            )
            AND CASE WHEN json_valid(se.details) THEN json_extract(se.details, '$.username') END = users.username
        )
        WHERE last_login_at IS NULL
          AND EXISTS (
            SELECT 1 FROM system_events se
            WHERE se.category = 'auth' AND julianday(se.created_at) >= julianday(users.created_at)
              AND se.message IN (
                'login successful', 'admin login successful',
                'lite login successful', 'oidc login successful', 'user registered'
              )
              AND CASE WHEN json_valid(se.details) THEN json_extract(se.details, '$.username') END = users.username
          )
      `);
    }
  },
  {
    version: 12,
    name: 'discard_logins_before_account_creation',
    up(db) {
      const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map(row => row.name));
      if (!columns.has('created_at') || !columns.has('last_login_at')) return;
      db.exec('UPDATE users SET last_login_at = NULL WHERE julianday(last_login_at) < julianday(created_at)');
    }
  }
];

/**
 * Explicit cleanup for code paths that re-read a book file without changing its catalog
 * identity columns (for example an incremental folder/Calibre reread). The v5 triggers cover
 * DELETE and meaningful UPDATE on books; call this inside the same transaction when the
 * file/content changed, even if the metadata strings stayed the same.
 *
 * @param {import('better-sqlite3').Database} database
 * @param {Iterable<string | number>} bookIds
 * @returns {number} removed link rows across both review providers
 */
export function clearReviewLinksForBooks(database, bookIds) {
  const tables = new Set(
    database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('fantlab_book_links', 'litres_book_links')
    `).all().map((row) => row.name)
  );
  if (!tables.size) return 0;
  const statements = [];
  if (tables.has('fantlab_book_links')) statements.push(database.prepare('DELETE FROM fantlab_book_links WHERE book_id = ?'));
  if (tables.has('litres_book_links')) statements.push(database.prepare('DELETE FROM litres_book_links WHERE book_id = ?'));
  let removed = 0;
  for (const rawId of bookIds || []) {
    if (rawId == null) continue;
    const bookId = String(rawId);
    for (const statement of statements) removed += Number(statement.run(bookId).changes) || 0;
  }
  return removed;
}

/** Single-book convenience wrapper around {@link clearReviewLinksForBooks}. */
export function clearReviewLinksForBook(database, bookId) {
  return clearReviewLinksForBooks(database, [bookId]);
}

export function getCurrentSchemaVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  return Number(row?.user_version ?? 0);
}

export function setSchemaVersion(db, version) {
  // PRAGMA does not accept bound parameters; version comes from a number-only constant.
  const safe = Math.max(0, Math.floor(Number(version) || 0));
  db.exec(`PRAGMA user_version = ${safe}`);
}

/**
 * Applies pending migrations in ascending order. Each migration runs in its own
 * transaction; on failure the transaction is rolled back and the error is
 * re-thrown so the caller (server bootstrap) can decide how to handle it.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {Migration[]} [migrations]
 * @returns {{ applied: number[], current: number }}
 */
export function runMigrations(db, migrations = MIGRATIONS) {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  // Validate: monotonic, unique, positive integers.
  const seen = new Set();
  for (const m of sorted) {
    if (!Number.isInteger(m.version) || m.version < 1) {
      throw new Error(`Invalid migration version: ${m.version} (${m.name})`);
    }
    if (seen.has(m.version)) {
      throw new Error(`Duplicate migration version: ${m.version}`);
    }
    seen.add(m.version);
    if (typeof m.up !== 'function') {
      throw new Error(`Migration ${m.version} (${m.name}) must define up(db)`);
    }
  }

  const current = getCurrentSchemaVersion(db);
  const pending = sorted.filter((m) => m.version > current);
  const applied = [];

  for (const migration of pending) {
    const tx = db.transaction(() => {
      migration.up(db);
      setSchemaVersion(db, migration.version);
    });
    try {
      tx();
      applied.push(migration.version);
      try {
        logSystemEvent('info', 'db', `migration applied: v${migration.version} (${migration.name})`);
      } catch { /* logger may be unavailable in tests */ }
    } catch (error) {
      try {
        logSystemEvent('error', 'db', `migration failed: v${migration.version} (${migration.name})`, {
          error: error?.message || String(error)
        });
      } catch { /* ignore */ }
      throw error;
    }
  }

  return { applied, current: getCurrentSchemaVersion(db) };
}
