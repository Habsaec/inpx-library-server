import fs from 'node:fs';
import { workerMemoryMB } from '../services/cache-registry.js';
import { config } from '../config.js';

const LIBRARY_STATS_META_KEY = 'library_stats_snapshot';
const ACTIVE_BOOKS_PROJECTION_VERSION = 'v1';

const _metaChangeListeners = new Set();
const _catalogLangsChangeListeners = new Set();

/** Subscribe to meta mutations on device-token keys so auth caches evict immediately on revoke. */
export function onMetaChange(listener) {
  if (typeof listener !== 'function') return () => {};
  _metaChangeListeners.add(listener);
  return () => { _metaChangeListeners.delete(listener); };
}

/** Subscribe to catalog language / excluded_languages mutations so cached raw langs evict immediately. */
export function onCatalogLangsChange(listener) {
  if (typeof listener !== 'function') return () => {};
  _catalogLangsChangeListeners.add(listener);
  return () => { _catalogLangsChangeListeners.delete(listener); };
}

export function notifyCatalogLangsChange() {
  for (const listener of _catalogLangsChangeListeners) {
    try { listener(); } catch { /* listener error must not break callers */ }
  }
}

function notifyMetaChange(op, key) {
  const k = String(key || '');
  if (k === 'catalog_lang_counts_ready' || k === 'catalog_lang_counts_live' || k === 'catalog_lang_counts_excluded') {
    notifyCatalogLangsChange();
  }
  if (!_metaChangeListeners.size) return;
  if (!k.startsWith('device_token_hash:') && !k.startsWith('device_token:')) return;
  for (const listener of _metaChangeListeners) {
    try { listener({ op, key: k }); } catch { /* listener error must not break meta writes */ }
  }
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

export function createSettingsMetaStore({
  db,
  getCatalogLangKind,
  getCacheSizeKb,
  setCacheSizeKb,
  getMmapSize,
  setMmapSize,
  onMmapChange,
  isActiveBooksProjectionFresh
}) {
  db.exec(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  )`);

  const _settingCache = new Map();
  let _settingsChangedNotifier = null;
  let _stmtGetMeta = null;
  let _stmtSetMeta = null;
  let _stmtDeleteMeta = null;
  let _stmtLibraryStats = null;
  let _stmtGetSetting = null;
  let _stmtSetSetting = null;
  let _stmtDistinctLanguagesDb = null;
  let _stmtDistinctGenresDb = null;
  let _stmtProjectionDirty = null;
  let _stmtBookInActiveProjection = null;
  let _stmtBookInActiveView = null;

  function resetStatements() {
    _stmtGetSetting = null;
    _stmtSetSetting = null;
    _stmtGetMeta = null;
    _stmtSetMeta = null;
    _stmtDeleteMeta = null;
    _stmtLibraryStats = null;
    _stmtDistinctLanguagesDb = null;
    _stmtDistinctGenresDb = null;
    _stmtProjectionDirty = null;
    _stmtBookInActiveProjection = null;
    _stmtBookInActiveView = null;
  }

  function getMeta(key) {
    _stmtGetMeta ??= db.prepare('SELECT value FROM meta WHERE key = ?');
    const row = _stmtGetMeta.get(key);
    return row?.value ?? null;
  }

  function setMeta(key, value) {
    _stmtSetMeta ??= db.prepare(`
      INSERT INTO meta(key, value) VALUES(?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    _stmtSetMeta.run(key, value);
    notifyMetaChange('set', key);
  }

  /** Hard-remove a meta row (unlike setMeta(key, '') it leaves no tombstone). */
  function deleteMeta(key) {
    _stmtDeleteMeta ??= db.prepare('DELETE FROM meta WHERE key = ?');
    const changes = _stmtDeleteMeta.run(key).changes;
    notifyMetaChange('delete', key);
    return changes;
  }

  /** Дешёвые счётчики дашборда: без COUNT(DISTINCT) по VIEW на миллионах строк.
   *  Тот же SQL пишет поток обслуживания (db-maintenance-worker.js) — не дублировать врозь. */
  function writeLibraryStatsSnapshot() {
    _stmtLibraryStats ??= db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM books b
          LEFT JOIN sources s ON s.id = b.source_id
          WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)
        ) AS totalBooks,
        (SELECT COUNT(*) FROM authors) AS totalAuthors,
        (SELECT COUNT(*) FROM series_catalog) AS totalSeries,
        (SELECT COUNT(*) FROM genres_catalog) AS totalGenres,
        (SELECT COUNT(DISTINCT NULLIF(b.lang, '')) FROM books b
          LEFT JOIN sources s ON s.id = b.source_id
          WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)
        ) AS totalLanguages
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
      db.prepare(`SELECT DISTINCT lang FROM books WHERE lang != '' ORDER BY lang`).all().map((r) => r.lang)
    ));
    setMeta('catalog_distinct_exts', JSON.stringify(
      db.prepare(`SELECT DISTINCT ext FROM books WHERE ext != '' ORDER BY ext`).all().map((r) => r.ext)
    ));
    return snapshot;
  }

  function getLibraryStatsSnapshot() {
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

  /**
   * Точечная правка book_count для одной книги (delta = ±1) вместо полного пересчёта
   * (три GROUP BY по всей библиотеке). Вызывать только если книга видна в active_books
   * до скрытия / после восстановления — иначе счётчики разойдутся.
   */
  function adjustCatalogCountsForBook(bookId, delta, { updateSnapshot = true } = {}) {
    const id = String(bookId);
    const kindMap = getCatalogLangKind();
    db.transaction(() => {
      db.prepare(`UPDATE authors SET book_count = MAX(0, COALESCE(book_count, 0) + ?)
        WHERE id IN (SELECT author_id FROM book_authors WHERE book_id = ?)`).run(delta, id);
      if (getMeta('authors_alias_counts_ready') === '1') {
        const touchedAuthors = db.prepare(`
          SELECT a.id, a.search_name AS searchName
          FROM authors a
          WHERE a.id IN (SELECT author_id FROM book_authors WHERE book_id = ?)
        `).all(id);
        if (touchedAuthors.length) {
          const updateAuthorAlias = db.prepare(`
            UPDATE authors SET is_preferred = ?, alias_book_count = ?
            WHERE id = ? AND (is_preferred IS NOT ? OR alias_book_count IS NOT ?)
          `);
          const groupStmt = db.prepare(`
            SELECT id, book_count AS bookCount
            FROM authors
            WHERE search_name = ?
            ORDER BY book_count DESC, LENGTH(name) DESC, id ASC
          `);
          const singleStmt = db.prepare('SELECT id, book_count AS bookCount FROM authors WHERE id = ?');
          const seenSearchNames = new Set();
          for (const row of touchedAuthors) {
            const key = row.searchName == null ? '' : String(row.searchName);
            if (!key.trim()) {
              const cur = singleStmt.get(row.id);
              if (!cur) continue;
              const cnt = Math.max(0, Number(cur.bookCount) || 0);
              const pref = cnt > 0 ? 1 : 0;
              updateAuthorAlias.run(pref, cnt, cur.id, pref, cnt);
              continue;
            }
            if (seenSearchNames.has(key)) continue;
            seenSearchNames.add(key);
            const members = groupStmt.all(key);
            let groupTotal = 0;
            for (const m of members) {
              const cnt = Math.max(0, Number(m.bookCount) || 0);
              if (cnt > 0) groupTotal += cnt;
            }
            let preferredAssigned = false;
            for (const m of members) {
              const cnt = Math.max(0, Number(m.bookCount) || 0);
              if (cnt > 0) {
                const pref = preferredAssigned ? 0 : 1;
                preferredAssigned = true;
                updateAuthorAlias.run(pref, groupTotal, m.id, pref, groupTotal);
              } else {
                updateAuthorAlias.run(0, 0, m.id, 0, 0);
              }
            }
          }
        }
      }
      db.prepare(`UPDATE series_catalog SET book_count = MAX(0, COALESCE(book_count, 0) + ?)
        WHERE id IN (SELECT series_id FROM book_series WHERE book_id = ?)`).run(delta, id);
      db.prepare(`UPDATE genres_catalog SET book_count = MAX(0, COALESCE(book_count, 0) + ?)
        WHERE id IN (SELECT genre_id FROM book_genres WHERE book_id = ?)`).run(delta, id);
      const lang = db.prepare("SELECT COALESCE(lang, '') AS lang FROM books WHERE id = ?").get(id)?.lang ?? '';
      // Older databases may have per-entity counters but no language totals yet.
      if (getMeta('catalog_lang_counts_live') === '1' || db.prepare('SELECT 1 FROM catalog_lang_counts WHERE kind = 0 LIMIT 1').get()) {
        db.prepare(`INSERT INTO catalog_lang_counts(kind, id, lang, book_count)
          VALUES (0, 0, ?, MAX(0, ?))
          ON CONFLICT(kind, id, lang) DO UPDATE SET book_count = MAX(0, book_count + ?)`).run(lang, delta, delta);
      }
      for (const [kind, link, key] of [[kindMap.authors, 'book_authors', 'author_id'], [kindMap.series, 'book_series', 'series_id'], [kindMap.genres, 'book_genres', 'genre_id']]) {
        db.prepare(`INSERT OR IGNORE INTO catalog_lang_counts (kind, id, lang, book_count)
          SELECT ?, ${key}, ?, 0 FROM ${link} WHERE book_id = ?`).run(kind, lang, id);
        db.prepare(`UPDATE catalog_lang_counts SET book_count = MAX(0, book_count + ?)
          WHERE kind = ? AND lang = ? AND id IN (SELECT ${key} FROM ${link} WHERE book_id = ?)`).run(delta, kind, lang, id);
      }
      const snapshot = updateSnapshot && getLibraryStatsSnapshot();
      if (snapshot) {
        snapshot.totalBooks = Math.max(0, snapshot.totalBooks + delta);
        if (lang && !db.prepare(`SELECT 1 FROM books b LEFT JOIN sources s ON s.id = b.source_id
          WHERE b.lang = ? AND b.id <> ? AND b.deleted = 0
            AND (b.source_id IS NULL OR s.enabled = 1) LIMIT 1`).get(lang, id)) {
          snapshot.totalLanguages = Math.max(0, snapshot.totalLanguages + delta);
        }
        setMeta(LIBRARY_STATS_META_KEY, JSON.stringify(snapshot));
      }
    })();
    notifyCatalogLangsChange();
  }

  // The writer lock keeps both sets of links and the dictionary high-water marks consistent.
  function editBookWithCatalogCounts(bookId, lang, edit) {
    const id = String(bookId);
    return db.transaction(() => {
      const old = db.prepare(`SELECT b.lang, (b.source_id IS NULL OR s.enabled = 1) AS enabled
        FROM books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.id = ? AND b.deleted = 0`).get(id);
      if (!old) return null;
      const snapshot = getLibraryStatsSnapshot();
      const tables = [['authors', 'totalAuthors'], ['series_catalog', 'totalSeries'], ['genres_catalog', 'totalGenres']];
      const maxima = snapshot && tables.map(([table]) => db.prepare(`SELECT MAX(id) FROM ${table}`).pluck().get() ?? 0);
      const live = getMeta('catalog_lang_counts_live') === '1';
      const wasVisible = isBookInActiveView(id);
      if (wasVisible) adjustCatalogCountsForBook(id, -1, { updateSnapshot: false });
      const result = edit();
      const visible = isBookInActiveView(id);
      // The language trigger marks totals stale. Only restore previously current totals.
      if (live && old.lang !== lang) setMeta('catalog_lang_counts_live', '1');
      if (visible) adjustCatalogCountsForBook(id, 1, { updateSnapshot: false });
      if (visible !== wasVisible && old.lang === lang) {
        db.prepare("UPDATE meta SET value = value + 1 WHERE key = 'catalog_lang_revision'").run();
      }

      // Dashboard totals include excluded languages/genres and all dictionary rows, even unused ones.
      if (snapshot) {
        for (const [i, [table, key]] of tables.entries()) {
          snapshot[key] += db.prepare(`SELECT COUNT(*) FROM ${table} WHERE id > ?`).pluck().get(maxima[i]);
        }
      }
      if (old.lang !== lang) {
        // SQLite can prefer a table scan for skewed language distributions. Imports temporarily drop this index.
        const index = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_books_lang'").get()
          ? 'INDEXED BY idx_books_lang' : '';
        if (snapshot && old.enabled) {
          const other = db.prepare(`SELECT 1 FROM books b ${index}
            WHERE b.lang = ? AND b.id <> ? AND b.deleted = 0 AND (b.source_id IS NULL OR
              EXISTS (SELECT 1 FROM sources s WHERE s.id = b.source_id AND s.enabled = 1)) LIMIT 1`);
          if (old.lang && !other.get(old.lang, id)) snapshot.totalLanguages = Math.max(0, snapshot.totalLanguages - 1);
          if (lang && !other.get(lang, id)) snapshot.totalLanguages++;
        }
        let cached;
        try { cached = JSON.parse(getMeta('catalog_distinct_langs')); } catch { /* missing or stale */ }
        if (Array.isArray(cached)) {
          const codes = new Set(cached);
          if (lang) codes.add(lang);
          if (old.lang && !db.prepare(`SELECT 1 FROM books ${index} WHERE lang = ? LIMIT 1`).get(old.lang)) codes.delete(old.lang);
          setMeta('catalog_distinct_langs', JSON.stringify([...codes].sort()));
        } else deleteMeta('catalog_distinct_langs');
      }
      if (snapshot) setMeta(LIBRARY_STATS_META_KEY, JSON.stringify(snapshot));
      return result;
    }).immediate();
  }

  function isProjectionFresh() {
    if (typeof isActiveBooksProjectionFresh === 'function') {
      return Boolean(isActiveBooksProjectionFresh());
    }
    try {
      _stmtProjectionDirty ??= db.prepare('SELECT dirty FROM active_books_projection_state WHERE id = 1');
      if (Number(_stmtProjectionDirty.get()?.dirty ?? 1) !== 0) return false;
      const excluded = getSetting('excluded_languages');
      const excludedGenres = getSetting('excluded_genres');
      const showDeleted = getSetting('show_deleted_books') === '1';
      const fp = `${ACTIVE_BOOKS_PROJECTION_VERSION}\n${excluded}\n${excludedGenres}\n${showDeleted ? '1' : '0'}`;
      return getMeta('active_books_projection_fp') === fp;
    } catch {
      return false;
    }
  }

  function isBookInActiveView(bookId) {
    const id = String(bookId);
    if (isProjectionFresh()) {
      _stmtBookInActiveProjection ??= db.prepare('SELECT 1 FROM active_book_ids WHERE book_id = ? LIMIT 1');
      return Boolean(_stmtBookInActiveProjection.get(id));
    }
    _stmtBookInActiveView ??= db.prepare('SELECT 1 FROM active_books WHERE id = ? LIMIT 1');
    return Boolean(_stmtBookInActiveView.get(id));
  }

  function invalidateSettingsCache() {
    _settingCache.clear();
    notifyCatalogLangsChange();
  }

  /** Called after any setting write (in a worker the server schedules a coalesced settings-changed IPC). */
  function setSettingsChangedNotifier(fn) {
    _settingsChangedNotifier = typeof fn === 'function' ? fn : null;
  }

  function getSetting(key) {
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
  function dryRunSettings(fn) {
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

  function setSetting(key, value) {
    _stmtSetSetting ??= db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    _stmtSetSetting.run(key, String(value ?? ''));
    _settingCache.delete(key);
    if (key === 'excluded_languages') notifyCatalogLangsChange();
    try { _settingsChangedNotifier?.(); } catch { /* peer refresh is best-effort */ }
  }

  /** Read admin overrides (empty = env / auto profile) and apply them to this process's connection. */
  function applyDbMemorySettings() {
    const L = DB_MEMORY_LIMITS;
    const cacheMb = clampInt(getSetting('db_cache_mb') || NaN, L.cacheMinMb, L.cacheMaxMb) ?? config.sqliteCacheSizeMb;
    const mmapMb = clampInt(getSetting('db_mmap_mb') || NaN, L.mmapMinMb, L.mmapMaxMb) ?? config.sqliteMmapSizeMb;
    const nextCacheKb = cacheMb * 1024;
    const nextMmap = mmapMb * 1024 * 1024;
    setCacheSizeKb(nextCacheKb);
    setMmapSize(nextMmap);
    db.pragma(`cache_size = -${nextCacheKb}`);
    db.pragma(`mmap_size = ${nextMmap}`);
    try { onMmapChange?.(mmapMb); } catch { /* ignore */ }
    return { cacheMb, mmapMb };
  }

  /** Save admin values ('' / null = back to env / auto) and apply them right away. */
  function saveDbMemorySettings({ cacheMb, mmapMb }) {
    const L = DB_MEMORY_LIMITS;
    const c = cacheMb === '' || cacheMb == null ? null : clampInt(cacheMb, L.cacheMinMb, L.cacheMaxMb);
    const m = mmapMb === '' || mmapMb == null ? null : clampInt(mmapMb, L.mmapMinMb, L.mmapMaxMb);
    setSetting('db_cache_mb', c == null ? '' : String(c));
    setSetting('db_mmap_mb', m == null ? '' : String(m));
    return applyDbMemorySettings();
  }

  /** Current values, where they come from, and the recommendation for the admin card. */
  function getDbMemoryInfo() {
    const totalMemMb = workerMemoryMB;
    let dbSizeMb = 0;
    try { dbSizeMb = Math.round(fs.statSync(config.dbPath).size / (1024 * 1024)); } catch { /* ignore */ }
    const custom = getSetting('db_cache_mb') !== '' || getSetting('db_mmap_mb') !== '';
    return {
      totalMemMb,
      dbSizeMb,
      cacheMb: Math.round(getCacheSizeKb() / 1024),
      mmapMb: Math.round(getMmapSize() / (1024 * 1024)),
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
  function getDistinctLanguages() {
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
  function getDistinctGenres() {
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

  return {
    resetStatements,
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
  };
}
