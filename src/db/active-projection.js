import { launchBackground } from '../services/background-process.js';
import { config } from '../config.js';
import { hasActiveRequests } from '../services/perf-metrics.js';

const ACTIVE_BOOKS_PROJECTION_VERSION = 'v1';
const ACTIVE_BOOKS_PROJECTION_MAX_PASSES = 3;
const ACTIVE_BOOKS_PROJECTION_WORKER = new URL('../services/active-books-projection-worker.js', import.meta.url);

/** Trigger-only, indexed single-book maintenance. A racing full build is invalidated. */
export function updateProjectedBookSql(id, oldId = id) {
  return `
    DELETE FROM active_book_ids WHERE book_id = ${oldId}
      AND (SELECT dirty FROM active_books_projection_state WHERE id = 1) = 0;
    INSERT OR IGNORE INTO active_book_ids(book_id)
      SELECT id FROM active_books WHERE id = ${id}
        AND (SELECT dirty FROM active_books_projection_state WHERE id = 1) = 0;
    UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND dirty = 2;
  `;
}

export function createActiveProjectionStore({
  db,
  getMeta,
  setMeta,
  getSetting,
  resetDbPreparedStatements,
  refreshCatalogBookCounts
}) {
  let _activeBooksProjectionPromise = null;
  let _activeBooksProjectionTimer = null;
  let _activeBooksProjectionJob = null;
  const _viewResetCallbacks = [];

  /**
   * Register a callback to be called when the active_books VIEW is rebuilt.
   * Used by other modules (e.g. inpx.js) to reset their cached prepared statements.
   */
  function onViewRebuild(cb) {
    _viewResetCallbacks.push(cb);
  }

  function notifyViewReset() {
    for (const cb of _viewResetCallbacks) cb();
  }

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

  function getActiveBooksProjectionFingerprint() {
    const { excluded, excludedGenres, showDeleted } = readActiveBooksFilters();
    return `${ACTIVE_BOOKS_PROJECTION_VERSION}\n${excluded}\n${excludedGenres}\n${showDeleted ? '1' : '0'}`;
  }

  function isActiveBooksProjectionFresh() {
    try {
      const dirty = Number(db.prepare('SELECT dirty FROM active_books_projection_state WHERE id = 1').get()?.dirty ?? 1);
      return dirty === 0
        && getMeta('active_books_projection_fp') === getActiveBooksProjectionFingerprint();
    } catch {
      return false;
    }
  }

  function projectionBackgroundBusy() {
    if (hasActiveRequests()) return true;
    if (getMeta('index_active') !== '1') return false;
    const heartbeat = Date.parse(getMeta('index_heartbeat') || '');
    const pid = Number(getMeta('index_pid'));
    if (!pid || !Number.isFinite(heartbeat) || Date.now() - heartbeat > 10 * 60_000) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  /** true, пока идёт HTTP-трафик или фоновая перестройка каталога: тяжёлый dbstat сейчас не нужен. */
  function isBackgroundMaintenanceBusy() {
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
      const input = { dbPath: config.dbPath, fingerprint: getActiveBooksProjectionFingerprint(), filters: readActiveBooksFilters() };
      const worker = launchBackground(ACTIVE_BOOKS_PROJECTION_WORKER);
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
        } else worker.send({ type: 'continue' });
      };
      const timeout = setTimeout(() => {
        worker.kill();
        finish(new Error('active_books projection worker timed out'));
      }, 10 * 60_000);
      timeout.unref?.();
      worker.on('message', (message) => {
        if (message?.type === 'checkpoint') resumeWhenIdle();
        else if (message?.type === 'progress') {
          console.log(`[db] active_books projection start: generation ${message.generation}, dirty ${message.previousDirty} (worker)`);
          try { job.onProgress?.(message); }
          catch (error) { worker.kill(); finish(error); }
        }
        else if (message?.type === 'done') {
          console.log(`[db] active_books projection pass: ${message.published ? 'published' : message.superseded ? 'superseded' : 'stale, will retry'} in ${message.elapsedMs} ms (worker, max chunk ${message.maxChunkMs} ms)`);
          finish(null, message);
        } else if (message?.type === 'error') finish(new Error(message.message));
      });
      worker.on('error', (error) => finish(error));
      worker.on('exit', (code) => finish(new Error(`active_books projection worker exited with code ${code}`)));
      worker.send(input);
    });
  }

  /**
   * Materialize the expensive language/genre visibility predicate for the plain
   * catalog. The global active_books view stays dynamic for write-heavy code and
   * compatibility; catalog browsing uses this projection only while it is fresh.
   * Single-flight, non-blocking: resolves once the projection is fresh (or after a few raced passes).
   */
  function ensureActiveBooksProjection({ background = false, onProgress } = {}) {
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
          if (rebuilt) notifyViewReset();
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
  function scheduleActiveBooksProjection(delayMs = 15_000) {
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

  function installActiveBooksProjectionSchema() {
    // A catalog mutation cancels publication of a recount in flight.
    const invalidateOpds = "UPDATE meta SET value = '0' WHERE key IN ('series_cover_book_ids_ready','opds_title_prefix_counts_ready') AND value <> '0';";
    // The live flag alone cannot distinguish consecutive edits while counts are stale.
    const invalidateLangCountsSql = `
      ${invalidateOpds}
      UPDATE meta SET value = '0' WHERE key = 'catalog_lang_counts_live' AND value = '1';
      UPDATE meta SET value = value + 1 WHERE key = 'catalog_lang_revision';
    `;
    db.exec(`
      INSERT OR IGNORE INTO meta(key, value) VALUES('catalog_lang_revision', '0');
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
      CREATE TRIGGER IF NOT EXISTS opds_book_metadata AFTER UPDATE OF title_search, series, series_no, series_index ON books
        BEGIN ${invalidateOpds} END;
      ${['INSERT', 'UPDATE', 'DELETE'].map(op => `CREATE TRIGGER IF NOT EXISTS opds_series_${op}
        AFTER ${op} ON book_series BEGIN ${invalidateOpds} END;`).join('\n')}
      CREATE VIEW IF NOT EXISTS catalog_active_books AS
        SELECT b.* FROM books b JOIN active_book_ids visible ON visible.book_id = b.id;

      CREATE TRIGGER IF NOT EXISTS active_books_projection_books_insert
        AFTER INSERT ON books BEGIN
          ${updateProjectedBookSql('NEW.id')}
          ${invalidateLangCountsSql}
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_books_update
        AFTER UPDATE OF id, deleted, lang, source_id, rowid ON books
        WHEN OLD.id IS NOT NEW.id OR OLD.deleted IS NOT NEW.deleted
          OR OLD.lang IS NOT NEW.lang OR OLD.source_id IS NOT NEW.source_id
          OR OLD.rowid IS NOT NEW.rowid BEGIN
          ${updateProjectedBookSql('NEW.id', 'OLD.id')}
          ${invalidateLangCountsSql}
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_books_delete
        AFTER DELETE ON books BEGIN
          DELETE FROM active_book_ids WHERE book_id = OLD.id
            AND (SELECT dirty FROM active_books_projection_state WHERE id = 1) = 0;
          UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND dirty = 2;
          ${invalidateLangCountsSql}
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_sources_change
        AFTER UPDATE OF enabled ON sources WHEN OLD.enabled IS NOT NEW.enabled BEGIN
          ${invalidateLangCountsSql}
          DELETE FROM active_book_ids WHERE book_id IN (SELECT id FROM books WHERE source_id = NEW.id)
            AND (SELECT dirty FROM active_books_projection_state WHERE id = 1) = 0;
          INSERT OR IGNORE INTO active_book_ids(book_id)
            SELECT id FROM active_books WHERE source_id = NEW.id
              AND (SELECT dirty FROM active_books_projection_state WHERE id = 1) = 0;
          UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND dirty = 2;
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_genres_insert
        AFTER INSERT ON book_genres BEGIN
          ${invalidateOpds}
          ${updateProjectedBookSql('NEW.book_id')}
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_genres_delete
        AFTER DELETE ON book_genres BEGIN
          ${invalidateOpds}
          ${updateProjectedBookSql('OLD.book_id')}
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_genres_update
        AFTER UPDATE OF book_id, genre_id ON book_genres
        WHEN OLD.book_id IS NOT NEW.book_id OR OLD.genre_id IS NOT NEW.genre_id BEGIN
          ${invalidateOpds}
          ${updateProjectedBookSql('OLD.book_id')}
          ${updateProjectedBookSql('NEW.book_id')}
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_genre_name
        AFTER UPDATE OF name ON genres_catalog WHEN OLD.name IS NOT NEW.name BEGIN
          ${invalidateOpds}
          UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND dirty != 1;
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_suppressed_insert
        AFTER INSERT ON suppressed_books BEGIN
          ${invalidateOpds}
          ${updateProjectedBookSql('NEW.book_id')}
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_suppressed_delete
        AFTER DELETE ON suppressed_books BEGIN
          ${invalidateOpds}
          ${updateProjectedBookSql('OLD.book_id')}
        END;
      CREATE TRIGGER IF NOT EXISTS active_books_projection_suppressed_update
        AFTER UPDATE OF book_id ON suppressed_books WHEN OLD.book_id IS NOT NEW.book_id BEGIN
          ${invalidateOpds}
          ${updateProjectedBookSql('OLD.book_id')}
          ${updateProjectedBookSql('NEW.book_id')}
        END;
    `);
    if (!db.pragma('table_info(active_books_projection_state)').some((column) => column.name === 'generation')) {
      db.exec('ALTER TABLE active_books_projection_state ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
    }
  }

  /**
   * Пересоздание VIEW active_books с учётом исключённых языков/жанров и
   * настройки show_deleted_books (INPX DEL=1). Вызывается при изменении фильтров.
   */
  async function rebuildActiveBooksView() {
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

    setMeta('series_cover_book_ids_ready', '0');
    setMeta('opds_title_prefix_counts_ready', '0');
    db.exec('DROP VIEW IF EXISTS active_books');
    db.exec(`CREATE VIEW active_books AS SELECT b.* FROM books b LEFT JOIN sources s ON s.id = b.source_id WHERE (b.source_id IS NULL OR s.enabled = 1)${deletedFilter}${langFilter}${genreFilter}`);
    resetDbPreparedStatements();
    notifyViewReset();
    await ensureActiveBooksProjection();
    setMeta('authors_alias_counts_ready', '0');
    await refreshCatalogBookCounts();
    setMeta('active_books_filter_fp', `v2\n${excluded || ''}\n${excludedGenres || ''}\n${showDeleted ? '1' : '0'}`);
  }

  return {
    getActiveBooksProjectionFingerprint,
    isActiveBooksProjectionFresh,
    isBackgroundMaintenanceBusy,
    ensureActiveBooksProjection,
    scheduleActiveBooksProjection,
    installActiveBooksProjectionSchema,
    onViewRebuild,
    notifyViewReset,
    rebuildActiveBooksView
  };
}
