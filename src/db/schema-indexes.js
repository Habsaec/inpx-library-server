import fs from 'node:fs';
import { config } from '../config.js';
import { appendIndexDiaryLine } from '../services/file-log.js';

const WAL_TRUNCATE_MIN_BYTES = 32 * 1024 * 1024;

function walFileSize() {
  try {
    return fs.statSync(`${config.dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

function sqliteQuoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

const SCHEMA_INDEXES = [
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
  'CREATE INDEX IF NOT EXISTS idx_authors_pref_alias_cnt ON authors(alias_book_count DESC, sort_name ASC) WHERE is_preferred = 1 AND alias_book_count > 0',
  'CREATE INDEX IF NOT EXISTS idx_authors_pref_sort_name ON authors(sort_name ASC) WHERE is_preferred = 1 AND alias_book_count > 0',
  'CREATE INDEX IF NOT EXISTS idx_series_catalog_book_count ON series_catalog(book_count DESC)',
  'CREATE INDEX IF NOT EXISTS idx_genres_catalog_book_count ON genres_catalog(book_count DESC)',
  'CREATE INDEX IF NOT EXISTS idx_book_ratings_book ON book_ratings(book_id)',
  'CREATE INDEX IF NOT EXISTS idx_book_ratings_user_book ON book_ratings(username, book_id)',
  // Expression indexes для facet-запросов
  "CREATE INDEX IF NOT EXISTS idx_books_recent_sort ON books(COALESCE(NULLIF(date, ''), imported_at) DESC, imported_at DESC, id DESC)",
  // Новинки: MAX/диапазон/сортировка по SUBSTR(date,1,10) — без индекса это три полных скана по ~850 мс
  'CREATE INDEX IF NOT EXISTS idx_books_date10 ON books(SUBSTR(date, 1, 10))',
  // Новинки и «Новое у любимых»: MAX/диапазон/сортировка по SUBSTR(created_at,1,19) DESC, id DESC
  'CREATE INDEX IF NOT EXISTS idx_books_created_at19 ON books(SUBSTR(created_at, 1, 19) DESC, id DESC) WHERE deleted = 0',
  // show_deleted_books=1 replaces `deleted=0` with `deleted=0 OR NOT EXISTS(suppressed)`, which
  // cannot use the partial index above; the full ordering index keeps the 200-work home walk
  // from sorting the whole catalog in a TEMP B-TREE on every boot/5-min warm-up.
  'CREATE INDEX IF NOT EXISTS idx_books_created_at19_all ON books(SUBSTR(created_at, 1, 19) DESC, id DESC)',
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

export function createSchemaIndexesStore({
  db,
  getMmapSize,
  resetDbPreparedStatements,
  notifyViewReset
}) {
  let fastSqliteImportDepth = 0;
  let savedSynchronousLevel = null;
  let savedBusyTimeoutMs = null;

  /* ── Exclusive operation lock: prevents simultaneous indexing + deletion ── */
  let _activeOperation = null; // 'indexing' | 'deleting' | null

  let _savedBulkImportIndexes = [];
  let _savedBooksIndexes = [];

  /**
   * Усечь WAL, если он разросся. busy_timeout короткий: не ждать HTTP-читателей
   * минутами (TRUNCATE/RESTART после удаления источника подвешивали все страницы).
   */
  function tryIdleWalTruncate() {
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
  function compactWalExclusive() {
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
      db.pragma(`mmap_size = ${getMmapSize()}`);
    }
  }

  function beginExclusiveOperation(opName) {
    if (_activeOperation && _activeOperation !== opName) {
      throw new Error(`Cannot start ${opName}: ${_activeOperation} is already in progress`);
    }
    _activeOperation = opName;
  }

  function endExclusiveOperation(opName) {
    if (_activeOperation === opName) {
      _activeOperation = null;
    }
  }

  function getActiveOperation() {
    return _activeOperation;
  }

  /**
   * На время массового импорта: synchronous=OFF (быстрее, при сбое питания возможна порча БД).
   * wal_autocheckpoint по умолчанию 0 (SQLITE_WAL_AUTOCHECKPOINT); иначе коммит, переваливший
   * порог, запускает многсекундный PASSIVE checkpoint на main thread. WAL сдерживает
   * периодический checkpoint в worker и post-index maintenance; env задаёт порог при необходимости.
   * busy_timeout увеличиваем: при конкурирующих читателях (HTTP) не ронять писатель коротким 5 с.
   * Вызывать парно с endFastSqliteImport() из finally; допускается вложенность (refcount).
   */
  function beginFastSqliteImport() {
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

  function endFastSqliteImport() {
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

  /** Удалить все пользовательские индексы на таблицах массового импорта.
   *  Сохраняет CREATE-выражения для ensureBulkImportIndexes().
   *  Автоматические индексы (sql IS NULL) и внутренние FTS-индексы игнорируются.
   */
  function dropBulkImportIndexes() {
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
  function ensureBulkImportIndexes() {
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
  async function ensureBulkImportIndexesAsync(options = {}) {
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

  /** Удалить пользовательские индексы только на таблице books.
   *  Оставляет junction-индексы (book_authors и т.д.) — они нужны для FK CASCADE.
   */
  function dropBooksTableIndexes() {
    _savedBooksIndexes = db.prepare(`
      SELECT name, sql FROM sqlite_master
      WHERE type = 'index' AND tbl_name = 'books'
        AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    `).all();
    for (const idx of _savedBooksIndexes) {
      db.exec(`DROP INDEX IF EXISTS ${idx.name}`);
    }
  }

  /**
   * ANALYZE по каждому индексу books отдельно (100–300 мс на 600k строк) с уступкой event loop,
   * затем сброс кэшированных prepared statements — иначе они остаются со старыми планами.
   */
  async function analyzeBooksIndexesYielding() {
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
    notifyViewReset();
    console.log(`[analyze] books indexes: ${names.length} in ${Date.now() - t0} ms`);
  }

  /** Восстановить индексы таблицы books, удалённые dropBooksTableIndexes(). */
  async function ensureBooksTableIndexes() {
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

  /** Статистика индексов books отсутствует/неполная (например, после DROP INDEX без ANALYZE). */
  function booksIndexStatsMissing() {
    const idx = db.prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index' AND tbl_name = 'books'`).get()?.c ?? 0;
    let stats = 0;
    try {
      stats = db.prepare(`SELECT COUNT(*) AS c FROM sqlite_stat1 WHERE tbl = 'books'`).get()?.c ?? 0;
    } catch {
      return true;
    }
    return stats < idx;
  }

  function runIntegrityCheck() {
    try {
      const result = db.pragma('integrity_check(100)');
      return { ok: result[0]?.integrity_check === 'ok', details: result };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * ANALYZE по каждой таблице с уступкой event loop между таблицами — меньше «замираний» HTTP на огромной БД,
   * чем один монолитный `ANALYZE` без аргументов.
   */
  function analyzeDatabaseYielding() {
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

  /*
   * ANALYZE после создания индексов на большой БД — это десятки секунд блокировки:
   * analyzeDatabaseYielding уступает цикл только между таблицами, а одна таблица books
   * молотит 20–60 с и держит writer-lock SQLite. Поэтому запускаем тот же ANALYZE в
   * db-maintenance worker (как post-index maintenance), а в процесс возвращаемся только
   * если worker недоступен.
   */
  async function analyzeDatabaseInMaintenanceWorker() {
    try {
      const { runDbMaintenance } = await import('../services/db-maintenance.js');
      await runDbMaintenance('analyze');
    } catch (err) {
      console.warn('[boot] ANALYZE в worker не удался, выполняем в процессе:', err.message);
      await analyzeDatabaseYielding();
    }
  }

  /**
   * Создаёт индексы схемы по одному с уступкой event loop — предотвращает
   * многосекундную блокировку HTTP-сервера при старте на большой БД.
   */
  function ensureSchemaIndexes({ sync = false } = {}) {
    const indexes = SCHEMA_INDEXES;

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
      return Promise.resolve();
    }

    // CREATE INDEX IF NOT EXISTS is cheap when present; ANALYZE on a multi‑GB DB is not.
    // Only ANALYZE when this boot actually added indexes.
    const finishIndexSetup = (createdCount) => {
      if (createdCount > 0) {
        console.log(`[boot] Создано индексов: ${createdCount} — запускаем ANALYZE в фоне…`);
        return analyzeDatabaseInMaintenanceWorker()
          .then(() => console.log('[boot] ANALYZE завершён после создания индексов.'))
          .catch((err) => console.warn('[boot] ANALYZE после индексов не удался:', err.message));
      } else if (booksIndexStatsMissing()) {
        console.log('[boot] Нет статистики индексов books — ANALYZE по индексам в фоне…');
        return analyzeDatabaseInMaintenanceWorker()
          .catch((err) => console.warn('[boot] ANALYZE индексов books не удался:', err.message));
      }
      return Promise.resolve();
    };

    // CREATE INDEX itself is one blocking statement (13.5 s on a 664k-row books table in the
    // runtime log): yielding only between statements does not help. Ask the maintenance worker
    // (own connection) to create the missing indexes; fall back to the inline loop only on error.
    const runInlineIndexCreation = () => new Promise((resolve) => {
      i = 0;
      created = 0;
      beforeCount = indexCountBefore();
      const step = () => {
        if (i >= indexes.length) {
          resolve(created);
          return;
        }
        createOne();
        setImmediate(step);
      };
      setImmediate(step);
    });
    return import('../services/db-maintenance.js')
      .then(({ runDbMaintenance }) => runDbMaintenance({ type: 'createIndexes', statements: indexes }))
      .then((result) => {
        if (result?.errors?.length) {
          console.warn('[boot] индексы: часть не создана в worker:',
            result.errors.slice(0, 3).map((item) => item.error).join('; '));
        }
        return finishIndexSetup(Number(result?.created) || 0);
      })
      .catch((err) => {
        console.warn('[boot] создание индексов в worker не удалось, выполняем в процессе:', err.message);
        return runInlineIndexCreation()
          .then(finishIndexSetup)
          .catch((fallbackErr) => console.warn('[boot] индексы в процессе не удались:', fallbackErr.message));
      });
  }

  return {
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
  };
}
