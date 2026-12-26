import { resolveIndexImportMode } from '../index-import-mode.js';

export const SOURCE_TYPES = new Set(['inpx', 'folder', 'calibre', 'metabib']);
export const CALIBRE_TAG_MODES = new Set(['genres', 'keywords', 'ignore']);

export function normalizeCalibreTagsMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return CALIBRE_TAG_MODES.has(mode) ? mode : 'genres';
}

/**
 * Пользовательские данные по книгам (ключ — books.id). При удалении источника они сохраняются
 * как «осиротевшие» строки (UI их не показывает — запросы джойнятся с active_books), а id книг
 * зависят от source.id, поэтому рядом пишем отпечаток книги и перепривязываем после индексации.
 */
const USER_BOOK_TABLES = [
  'bookmarks', 'read_books', 'book_ratings', 'reading_history', 'shelf_books',
  'reading_positions', 'reader_bookmarks', 'reader_book_revisions', 'reader_annotations',
  'want_to_read', 'user_downloads', 'ereader_sends', 'reading_time_daily'
];

const isAllSources = (sourceId) => sourceId == null || sourceId === '';

/** Сколько ждёт «переезда» книга, пропавшая при инкрементальной индексации папки; потом её данные удаляются. */
const MOVED_BOOK_REF_TTL_DAYS = 30;
const TITLE_KEY_SQL = "lower(trim(COALESCE(b.title, ''))) || char(31) || lower(trim(COALESCE(b.authors, '')))";
const EMPTY_TITLE_KEY = String.fromCharCode(31);
const fileBaseName = (fileName) => String(fileName || '').split('/').pop().toLowerCase();

/** Батчи, иначе одна транзакция на сотни тысяч строк блокирует БД и «подвешивает» HTTP на минуты. */
const SIDECAR_INDEX_DB_BATCH = 4000;

export function createSourcesStore({
  db,
  getMmapSize,
  setMeta,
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
  refreshCatalogBookCounts,
  tryIdleWalTruncate,
  waitForPostIndexMaintenance
}) {
  let _stmtGetSources = null;
  let _stmtGetEnabledSources = null;
  let _stmtGetSourceById = null;
  let _stmtGetSourceByPath = null;
  let _stmtAddSource = null;
  let stashMovedRefStmt = null;

  function resetStatements() {
    _stmtGetSources = null;
    _stmtGetEnabledSources = null;
    _stmtGetSourceById = null;
    _stmtGetSourceByPath = null;
    _stmtAddSource = null;
    stashMovedRefStmt = null;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS detached_book_refs (
      old_book_id TEXT PRIMARY KEY,
      lib_id TEXT NOT NULL DEFAULT '',
      archive_name TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL DEFAULT '',
      ext TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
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
    if (!names.has('created_at')) db.exec("ALTER TABLE detached_book_refs ADD COLUMN created_at TEXT NOT NULL DEFAULT ''");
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

  function getSources() {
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

  function getEnabledSources() {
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

  function getSourceById(id) {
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

  function getSourceByPath(sourcePath) {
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

  function addSource({ name, type, path: sourcePath, fastScan = false, calibreTags = 'genres', folderSeries = false }) {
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
  function convertFolderSourceToCalibre(id) {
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

  function updateSource(id, { name, enabled, path: sourcePath, calibreTags, folderSeries }) {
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
    await new Promise((r) => setImmediate(r));  // Single yield after all cleanup
  }

  /**
   * Запоминает отпечаток книг источника (null/'' — всех книг), на которые есть пользовательские данные.
   * Вызывать до удаления книг.
   */
  function stashUserDataRefsForSource(sourceId) {
    const all = isAllSources(sourceId);
    const sid = Number(sourceId);
    if (!all && !Number.isFinite(sid)) return 0;
    let added = 0;
    db.transaction(() => {
      for (const table of USER_BOOK_TABLES) {
        const stmt = db.prepare(`
          INSERT OR IGNORE INTO detached_book_refs(old_book_id, lib_id, archive_name, file_name, ext, created_at)
          SELECT b.id, COALESCE(b.lib_id, ''), COALESCE(b.archive_name, ''), COALESCE(b.file_name, ''), COALESCE(b.ext, ''),
                 COALESCE(b.created_at, '')
          FROM books b
          WHERE ${all ? '1' : 'b.source_id = ?'} AND b.id IN (SELECT DISTINCT book_id FROM ${table})
        `);
        added += (all ? stmt.run() : stmt.run(sid)).changes;
      }
    })();
    return added;
  }

  /**
   * A source row is being removed: moved-file refs that were scoped to its old numeric id
   * must become exact fingerprints (source_id NULL) so a later re-added source (new id)
   * can still reattach the waiting user data instead of leaving it stranded forever.
   */
  function detachSourceScopedBookRefs(sourceId) {
    const sid = Number(sourceId);
    if (!Number.isFinite(sid)) return 0;
    return db.prepare('UPDATE detached_book_refs SET source_id = NULL WHERE source_id = ?').run(sid).changes;
  }

  /**
   * Удаляет книги без каскада ON DELETE CASCADE на пользовательские таблицы. PRAGMA foreign_keys
   * не меняется внутри транзакции, поэтому fn (обычно db.transaction(...)()) должна быть синхронной
   * и без yield — FK возвращается в ON сразу после неё.
   */
  function runWithForeignKeysOff(fn) {
    db.pragma('foreign_keys = OFF');
    try {
      return fn();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }

  function moveUserBookRows(oldId, newId) {
    for (const table of USER_BOOK_TABLES) {
      if (table === 'reading_time_daily') {
        db.prepare(`
          INSERT INTO reading_time_daily(username, book_id, day, seconds, updated_at)
          SELECT username, ?, day, seconds, updated_at
          FROM reading_time_daily
          WHERE book_id = ?
          ON CONFLICT(username, book_id, day) DO UPDATE SET
            seconds = MIN(86400, reading_time_daily.seconds + excluded.seconds),
            updated_at = CURRENT_TIMESTAMP
        `).run(newId, oldId);
        db.prepare('DELETE FROM reading_time_daily WHERE book_id = ?').run(oldId);
        continue;
      }
      // OR IGNORE: у пользователя уже может быть запись по новой книге — она приоритетнее.
      db.prepare(`UPDATE OR IGNORE ${table} SET book_id = ? WHERE book_id = ?`).run(newId, oldId);
      db.prepare(`DELETE FROM ${table} WHERE book_id = ?`).run(oldId);
    }
  }

  /** Keep the original first-added timestamp when a book moves to a new id. */
  function carryBookCreatedAt(oldId, newId, oldCreatedAt) {
    if (!newId || oldId === newId || !String(oldCreatedAt || '').trim()) return;
    db.prepare(`
      UPDATE books
      SET created_at = CASE
        WHEN created_at IS NULL OR TRIM(created_at) = '' OR created_at > ? THEN ?
        ELSE created_at
      END
      WHERE id = ?
    `).run(oldCreatedAt, oldCreatedAt, newId);
  }

  /**
   * Переносит пользовательские данные со старых id книг удалённого источника на заново
   * проиндексированные книги источника sourceId (совпадение lib_id + archive + file + ext).
   * Нет совпадений — запись остаётся до следующей индексации.
   */
  function reattachDetachedUserData(sourceId) {
    const all = isAllSources(sourceId);
    const sid = Number(sourceId);
    if (!all && !Number.isFinite(sid)) return 0;
    if (!db.prepare('SELECT 1 FROM detached_book_refs LIMIT 1').get()) return 0;

    const matchStmt = db.prepare(`
      SELECT d.old_book_id AS oldId, MIN(b.id) AS newId, MAX(d.created_at) AS oldCreatedAt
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
      SELECT d.old_book_id AS oldId, MIN(b.id) AS newId, MAX(d.created_at) AS oldCreatedAt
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
      for (const { oldId, newId, oldCreatedAt } of matches) {
        if (oldId !== newId) {
          moveUserBookRows(oldId, newId);
          carryBookCreatedAt(oldId, newId, oldCreatedAt);
        }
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
  function moveUserDataToBooks(pairs) {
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

  /**
   * Инкрементальная индексация папки: файл пропал (удалён, переименован или перенесён). Запоминает отпечаток,
   * переживающий перенос (size + ext + title/authors + имя файла), и created_at. Ссылки для книг без
   * пользовательских данных тоже нужны: иначе переименование сбрасывает дату первого добавления и «Новинки».
   */
  function stashMovedFolderBookRef(bookId, sourceId) {
    // Лениво: books и reader_* создаются позже загрузки модуля.
    stashMovedRefStmt ||= db.prepare(`
      INSERT INTO detached_book_refs(old_book_id, lib_id, archive_name, file_name, ext, source_id, size, title_key, created_at)
      SELECT b.id, COALESCE(b.lib_id, ''), COALESCE(b.archive_name, ''), COALESCE(b.file_name, ''), COALESCE(b.ext, ''),
             b.source_id, COALESCE(b.size, 0), ${TITLE_KEY_SQL}, COALESCE(b.created_at, '')
      FROM books b
      WHERE b.id = ? AND b.source_id = ?
      ON CONFLICT(old_book_id) DO UPDATE SET
        lib_id = excluded.lib_id,
        archive_name = excluded.archive_name,
        file_name = excluded.file_name,
        ext = excluded.ext,
        source_id = excluded.source_id,
        size = excluded.size,
        title_key = excluded.title_key,
        created_at = CASE WHEN detached_book_refs.created_at != '' THEN detached_book_refs.created_at ELSE excluded.created_at END,
        detached_at = CURRENT_TIMESTAMP
    `);
    return stashMovedRefStmt.run(bookId, Number(sourceId)).changes > 0;
  }

  function hasMovedFolderBookRefs(sourceId) {
    return !!db.prepare('SELECT 1 FROM detached_book_refs WHERE source_id = ? LIMIT 1').get(Number(sourceId));
  }

  /**
   * Переносит пользовательские данные пропавших файлов источника на книги, появившиеся в этом проходе
   * (newBookIds). Ступени от точной к грубой: size+ext+title/authors → size+ext+имя файла → size+ext.
   * Пара принимается, только если отпечаток однозначен с обеих сторон (одна старая книга и одна новая) —
   * не угадываем, ссылка ждёт следующего прохода. Для файла в zip/7z size — размер контейнера (общий
   * у всех его книг), поэтому ступень «только size+ext» — лишь для отдельных файлов.
   * Ссылки старше MOVED_BOOK_REF_TTL_DAYS — файл удалён насовсем: данные удаляются (отложенный каскад).
   */
  function reattachMovedFolderUserData(sourceId, newBookIds = []) {
    const sid = Number(sourceId);
    if (!Number.isFinite(sid)) return 0;
    const refs = db.prepare(`
      SELECT old_book_id AS id, archive_name AS archiveName, file_name AS fileName, ext, size, title_key AS titleKey,
             created_at AS createdAt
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
        const createdAtByOld = new Map(refs.map((r) => [r.id, r.createdAt]));
        db.transaction(() => {
          for (const [oldId, newId] of pairs) {
            moveUserBookRows(oldId, newId);
            carryBookCreatedAt(oldId, newId, createdAtByOld.get(oldId));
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

  /**
   * After a full pass's moved matching, remaining source-scoped refs belong to vanished/unmatched
   * old ids. A ref whose old id still exists is redundant (user data is already on that id). For a
   * vanished old id with user data, restore exact (source_id NULL) semantics so a later source
   * delete -> re-add matches by fingerprint; data-less refs are dropped. Called only after full
   * passes — incremental passes keep unmatched source-scoped refs for the next scan / 30-day TTL.
   */
  function finalizeMovedFolderRefsForSource(sourceId) {
    const sid = Number(sourceId);
    if (!Number.isFinite(sid)) return 0;
    return db.transaction(() => {
      db.prepare('DELETE FROM detached_book_refs WHERE source_id = ? AND old_book_id IN (SELECT id FROM books)').run(sid);
      if (!db.prepare('SELECT 1 FROM detached_book_refs WHERE source_id = ? LIMIT 1').get(sid)) return 0;
      db.exec('CREATE TEMP TABLE IF NOT EXISTS _moved_ref_user_books (book_id TEXT PRIMARY KEY); DELETE FROM _moved_ref_user_books;');
      for (const table of USER_BOOK_TABLES) {
        db.prepare(`
          INSERT OR IGNORE INTO _moved_ref_user_books(book_id)
          SELECT DISTINCT t.book_id
          FROM ${table} t
          JOIN detached_book_refs d ON d.old_book_id = t.book_id
          WHERE d.source_id = ?
        `).run(sid);
      }
      const demoted = db.prepare(`
        UPDATE detached_book_refs SET source_id = NULL
        WHERE source_id = ? AND old_book_id IN (SELECT book_id FROM _moved_ref_user_books)
      `).run(sid).changes;
      db.prepare('DELETE FROM detached_book_refs WHERE source_id = ?').run(sid);
      db.exec('DELETE FROM _moved_ref_user_books');
      return demoted;
    })();
  }

  async function deleteSourceProgressive(
    id,
    {
      onProgress = null,
      deleteSourceRow = true
    } = {}
  ) {
    // Wait for post-index maintenance (ANALYZE) to finish before modifying the DB
    try {
      await waitForPostIndexMaintenance?.(60_000);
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
      detachSourceScopedBookRefs(sid);
      await new Promise((r) => setImmediate(r));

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
      setMeta('authors_alias_counts_ready', '0');
      try { await cleanupOrphanedCatalogs(); } catch {}
      await new Promise((r) => setImmediate(r));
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
          db.pragma(`mmap_size = ${getMmapSize()}`);
        } else {
          console.warn(`[db] skipping mmap re-enable: ${lastCkpt.busy} busy pages remain after checkpoint`);
        }
        tryIdleWalTruncate();
      } catch (vacErr) {
        console.warn('[db] incremental_vacuum after source delete failed:', vacErr.message);
        try {
          const recoverCkpt = db.pragma('wal_checkpoint(PASSIVE)')[0] || {};
          if (recoverCkpt.busy === 0) {
            db.pragma(`mmap_size = ${getMmapSize()}`);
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

  function detachSource(id) {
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
  async function forceDetachSourceRowUnsafe(id) {
    const sid = Number(id);
    if (!Number.isFinite(sid)) {
      throw new Error('Некорректный id источника');
    }

    try {
      try { stashUserDataRefsForSource(sid); detachSourceScopedBookRefs(sid); } catch { /* best-effort */ }
      try { db.prepare('DELETE FROM calibre_book_state WHERE source_id = ?').run(sid); } catch { /* best-effort */ }
      try { db.prepare('DELETE FROM book_files WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid); } catch { /* best-effort */ }

      dropBooksFtsTriggers();
      try {
        db.pragma('foreign_keys = OFF'); // не каскадить удаление пользовательских данных
        try {
          /* Зеркало deleteSourceProgressive: без FK-каскада производные строки удаляем явно. */
          try { db.prepare('DELETE FROM book_reviews WHERE source_id = ?').run(sid); } catch { /* best-effort */ }
          try { db.prepare('DELETE FROM book_details_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid); } catch { /* best-effort */ }
          try {
            if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cover_tones'`).get()) {
              db.prepare('DELETE FROM cover_tones WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
            }
          } catch { /* best-effort */ }
          try { db.prepare('DELETE FROM book_authors WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid); } catch { /* best-effort */ }
          try { db.prepare('DELETE FROM book_series WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid); } catch { /* best-effort */ }
          try { db.prepare('DELETE FROM book_genres WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid); } catch { /* best-effort */ }
          try { db.prepare('DELETE FROM books WHERE source_id = ?').run(sid); } catch { /* книги останутся сиротами, но будут скрыты через active_books */ }
        } finally {
          db.pragma('foreign_keys = ON');
        }
      } finally {
        ensureBooksFtsTriggers();
      }
    } catch {
      // при любой ошибке всё равно удаляем строку источника
    }

    const fkPrev = db.pragma('foreign_keys', { simple: true });
    let result = 0;
    try {
      db.pragma('foreign_keys = OFF');
      result = db.prepare('DELETE FROM sources WHERE id = ?').run(sid).changes;
      try { rebuildBooksFtsFromContentSync(); } catch {}
    } finally {
      db.pragma(`foreign_keys = ${Number(fkPrev) ? 'ON' : 'OFF'}`);
    }
    setMeta('authors_alias_counts_ready', '0');
    try { await cleanupOrphanedCatalogs(); } catch { /* best-effort */ }
    try { await refreshCatalogBookCounts(); } catch (err) {
      console.warn('[db] catalog recount after forced source detach failed:', err?.message || err);
    }
    return result;
  }

  function updateSourceBookCount(id) {
    const count = db.prepare('SELECT COUNT(*) AS cnt FROM books WHERE source_id = ?').get(id)?.cnt || 0;
    db.prepare('UPDATE sources SET book_count = ? WHERE id = ?').run(count, id);
    return count;
  }

  function updateSourceIndexedAt(id) {
    db.prepare('UPDATE sources SET last_indexed_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  function updateSourceFlibustaSidecar(id, enabled) {
    db.prepare('UPDATE sources SET flibusta_sidecar = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  }

  /** Запись отзыва: legacy body и/или указатель на 7z (как в FLibrary). */
  function getBookReviewRecord(bookId) {
    return db.prepare(`
      SELECT body, review_shard, entry_key FROM book_reviews WHERE book_id = ?
    `).get(bookId);
  }

  /** Указатель на etc/reviews (заполняется при индексации sidecar). Legacy body не затираем. */
  function upsertBookReviewPointer(bookId, sourceId, reviewShard, entryKey) {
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

  /** Книги источника для построения указателей на отзывы (листинг архивов, без тел JSON). */
  function getBookRowsForReviewPointerBuild(sourceId) {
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
  async function replaceBookReviewPointersForSource(sourceId, rows) {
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
    for (let i = 0; i < list.length; i += SIDECAR_INDEX_DB_BATCH) {
      const part = list.slice(i, i + SIDECAR_INDEX_DB_BATCH);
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
  async function replaceFlibustaAuthorShardsForSource(sourceId, rows) {
    const del = db.prepare('DELETE FROM flibusta_author_shard WHERE source_id = ?');
    const ins = db.prepare(`
      INSERT INTO flibusta_author_shard (author_key, source_id, shard_name, entry_path, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    `);
    del.run(sourceId);
    const list = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < list.length; i += SIDECAR_INDEX_DB_BATCH) {
      const part = list.slice(i, i + SIDECAR_INDEX_DB_BATCH);
      db.transaction(() => {
        for (const r of part) {
          ins.run(r.authorKey, sourceId, r.shardName, r.entryPath);
        }
      })();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  function getFlibustaAuthorShardRow(authorKey, sourceId) {
    return db.prepare(`
      SELECT shard_name, entry_path FROM flibusta_author_shard
      WHERE LOWER(author_key) = LOWER(?) AND source_id = ?
    `).get(authorKey, sourceId);
  }

  function upsertFlibustaAuthorPortrait(key, zipName, entryPath) {
    db.prepare(`
      INSERT INTO flibusta_author_portrait (author_key, zip_name, entry_path, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(author_key) DO UPDATE SET
        zip_name = excluded.zip_name,
        entry_path = excluded.entry_path,
        updated_at = CURRENT_TIMESTAMP
    `).run(key, zipName, entryPath);
  }

  function getFlibustaAuthorPortrait(key) {
    return db.prepare('SELECT zip_name, entry_path FROM flibusta_author_portrait WHERE author_key = ?').get(key) || null;
  }

  function migrateInpxToSources() {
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

  return {
    resetStatements,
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
  };
}
