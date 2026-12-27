import fs from 'node:fs';
import path from 'node:path';
import { normalizeCachedAnnotation } from './html-sanitize.js';
import { getKosyncPercentMap } from './kosync.js';
import unzipper from 'unzipper';
import iconv from 'iconv-lite';
import {
  db,
  getMeta,
  setMeta,
  getSetting,
  getEnabledSources,
  getSourceById,
  addSource,
  getSourceByPath,
  updateSourceBookCount,
  updateSourceIndexedAt,
  reattachDetachedUserData,
  stashUserDataRefsForSource,
  runWithForeignKeysOff,
  dropBooksFtsTriggers,
  ensureBooksFtsTriggers,
  rebuildBooksFtsFromContent,
  beginFastSqliteImport,
  endFastSqliteImport,
  dropBulkImportIndexes,
  ensureBulkImportIndexes,
  ensureBulkImportIndexesAsync,
  beginExclusiveOperation,
  endExclusiveOperation,
  refreshCatalogBookCounts,
  getReadBookIdSet,
  isActiveBooksProjectionFresh,
  adjustCatalogCountsForBook,
  isBookInActiveView,
  getLibraryStatsSnapshot,
  writeLibraryStatsSnapshot,
  suppressBook,
  getSuppressedBookIds,
  invalidateReadCache,
  getReadBooksCount,
  onViewRebuild,
  deleteReadingHistoryEntry,
  touchUserReaderRevision,
  isBooksFtsUsable,
  getBooksFtsStatus,
  invalidateBooksFtsHealthCache,
  ensureSearchTitleTokensTable,
  isFtsRebuildActive,
  catalogNameTokensReady,
  catalogLangCountsReady,
  CATALOG_LANG_KIND,
} from './db.js';
import { languageFilterClause, resolveContentLangFilter } from './user-content-langs.js';
import {
  resolvePendingFavorites,
  resolvePendingFavoritesForAuthors,
  resolvePendingFavoritesForSeries
} from './services/pending-favorites.js';
import { queryAsync } from './services/query-pool.js';
import { appendStemmedSearchTokens, expandSearchTokenVariants } from './search-stem.js';
import { filterSearchContentTokens, normalizeLookalikeSortKey } from './search-normalize.js';
import { createSortKey, normalizeText, normalizeYo } from './text-normalize.js';
import {
  iterateInpTextLines,
  parseSearchOperator,
  matchesSearchValue,
  normalizeAuthorToken,
  splitFacetValues,
  formatSingleAuthorName,
  withAuthorDisplayNames,
  splitAuthorValues,
  authorSortKey,
  authorDisplayName,
  authorSearchName,
  seriesDisplayName,
  seriesSortName,
  seriesSearchName,
  seriesCatalogKey,
  genreDisplayName,
  genreSortName,
  genreSearchName,
  resolvePrimaryAuthor,
  splitSeriesQualifier,
  seriesQualifierMatchesSurnames
} from './catalog-normalize.js';

export {
  createSortKey,
  normalizeText,
  splitFacetValues,
  formatSingleAuthorName,
  splitAuthorValues,
  authorSortKey,
  authorDisplayName,
  authorSearchName,
  seriesDisplayName,
  seriesSortName,
  seriesSearchName,
  seriesCatalogKey,
  genreDisplayName,
  genreSortName,
  genreSearchName,
  splitSeriesQualifier,
  seriesQualifierMatchesSurnames
};
import {
  applyDidYouMeanToQuery,
  buildOrderedTitleLikePattern,
  clearWarmSearchBooksPages,
  dedupeSearchBookItems,
  detectPreferredSearchField,
  isWeakBookSearchResult,
  rememberWarmSearchBooksPage,
  resolveSearchRouteField,
  takeWarmSearchBooksPage,
  warmupSearchFts
} from './search-enhance.js';
export { clearWarmSearchBooksPages, resolveSearchRouteField, warmupSearchFts };
import { config } from './config.js';
import { PAGE_CACHE_TTL_MS } from './constants.js';
import { formatGenreLabel, formatGenreList, formatGenreListEn, withGenreNameEn, genreLabelEn, capitalizeAuthorNamePart } from './genre-map.js';
import { getAvailableDownloadFormats, FORMAT_LABELS } from './download-formats.js';
import { t, getLocale } from './i18n.js';
import { appendIndexDiaryLine } from './services/file-log.js';
import { logSystemEvent } from './services/system-events.js';
import { invalidateAllRecommendations } from './services/recommendations.js';
import { parseEnvTimeoutMs, promiseWithTimeout } from './utils/async-timeout.js';
import { resolveIndexImportMode } from './index-import-mode.js';
import { getBulkIndexLabelKey } from './index-stage-i18n.js';
import {
  parseGenreList,
  parseGenreMode,
  buildGenreFilterSql,
  buildLanguageFilterSql,
  buildFormatFilterSql,
  buildYearFilterSql,
  buildMinRateFilterSql,
  parseHasSeries,
  buildHasSeriesFilterSql,
  buildHideReadFilterSql,
  buildCatalogExtraFilters
} from './inpx-filters.js';

export { parseGenreList, parseGenreMode, parseHasSeries };
import { createInpxDuplicatesStore, getBookDuplicateCandidates } from './inpx-duplicates.js';
export { getBookDuplicateCandidates };
import { createInpxCatalogMaintenanceStore } from './inpx-catalog-maintenance.js';
import { createInpxFollowingStore, ISO_DATE_PRED } from './inpx-following.js';
import { createInpxOpdsStore, ALPHA_INDEX_MAX_DEPTH } from './inpx-opds.js';
import { createInpxFacetsStore, FACET_SUMMARY_CACHE_TTL_MS } from './inpx-facets.js';
import { createInpxListsStore } from './inpx-lists.js';
import { createInpxLibraryViewsStore } from './inpx-library-views.js';
import { createInpxSearchStore, BROWSE_FROM_PROJECTION } from './inpx-search.js';
import {
  createInpxAuthorsMatchStore,
  parseAuthorInitialPattern,
  authorQueryTokensForSubset,
  buildAuthorWhereFromMatchedNames,
  textPrefixUpperBound,
  authorColumnPrefixClause,
  authorAliasMatchSql,
  preferredAuthorRowSql,
  authorAliasBookCountSql,
  tokensLongestFirst
} from './inpx-authors-match.js';
export { ALPHA_INDEX_MAX_DEPTH };
import { resolveLibraryArchiveFile } from './flibusta-sidecar.js';
import {
  clearArchiveStemLookupCache,
  findInpxFiles,
  effectiveSourceFlibustaForBook,
  resolveArchiveNameForInp,
  checkInpxArchivesOnDisk,
  inpEntryFingerprint,
  inpEntryChanged
} from './inpx-files.js';

export {
  findInpxFiles,
  effectiveSourceFlibustaForBook,
  checkInpxArchivesOnDisk,
  inpEntryFingerprint,
  inpEntryChanged
};
import { attachCoverTones } from './services/cover-tones.js';
import { invalidateCoverThumbCachesMany } from './services/cover.js';

/** Уступка циклу событий между тяжёлыми синхронными участками (чтобы HTTP не «замирал»).
 *  Используем setImmediate без фиксированной задержки: на больших библиотеках setTimeout(2) давал
 *  лишние минуты только из‑за накопленных пауз. */
const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/** Одна «логическая» строка INPX длиннее этого — пропуск: иначе split/нормализация могут блокировать поток надолго. */
const MAX_INPX_LINE_CHARS = 256 * 1024;

/**
 * Memory-budget constants for INPX/.inp buffering.
 *
 * MAX_INP_ENTRY_BYTES (256 MB) — single .inp files larger than this are skipped.
 *   Flibusta's biggest .inp is ~60 MB; Libruks online.inp is ~103 MB.
 *   The uncompressed entry is held in RAM only while that archive is parsed.
 *
 * HEAP_WARNING_THRESHOLD_MB (600 MB) — when V8 heap exceeds this during indexing
 *   we emit a system-level warning.  For libraries with >500 000 books the Node
 *   process typically needs ≥1.5 GB RSS; if you see repeated warnings, start the
 *   server with  --max-old-space-size=2048  (or higher).
 *
 * Minimum RAM recommendation:
 *   • <100 K books  — 512 MB is usually sufficient
 *   • 100–500 K     — 1 GB
 *   • >500 K         — 1.5 GB+  (set --max-old-space-size accordingly)
 */
const MAX_INP_ENTRY_BYTES = 256 * 1024 * 1024;
const HEAP_WARNING_THRESHOLD_MB = 600;
const BOOKS_FTS_DIRTY_META_KEY = 'books_fts_dirty';

/* Facet and author-grouped caches moved to src/inpx-facets.js. */
/* archiveStemLookupCache moved to src/inpx-files.js */

/* The browse-total memo is wiped by every catalog change; a user's first catalog page then recounted 0.5–0.9 s on the
   main thread. Re-warm the per-profile totals (on the query worker) a few seconds after the last wipe. */
let _prewarmTimer = null;
function scheduleBrowsePrewarm() {
  if (_prewarmTimer) return;
  _prewarmTimer = setTimeout(() => {
    _prewarmTimer = null;
    if (getIndexStatus().active) return; // the post-index hook warms after the pass
    prewarmBrowseTotals().catch(() => {});
  }, 4000);
  _prewarmTimer.unref?.();
}

/* ── Reset cached prepared statements when active_books VIEW is rebuilt ── */
function resetInpxPreparedStatements() {
  _stmtGetBookById = null;
  _searchStore.clearBrowseTotalMemo();
  scheduleBrowsePrewarm();
  _opdsStore.clearCaches();
  _listsStore.resetStatements();
  _duplicatesStore.resetStatements();
  _libraryViewsStore.resetStatements();
  _personalStore.resetStatements();
  _authorsMatchStore.resetStatements();
  _facetsStore.resetStatements();
  clearRuntimeQueryCaches();
}
onViewRebuild(resetInpxPreparedStatements);

function clampInt(value, min, max) {
  const n = Number.isFinite(value) ? Math.trunc(value) : min;
  return Math.max(min, Math.min(max, n));
}

function readTimedCache(cache, key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() > item.expiresAt) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, item);
  return item.value;
}

function writeTimedCache(cache, key, value, ttlMs, maxSize = 300) {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (cache.size > maxSize) {
    /* Удаляем пачку самых старых записей (≈10% maxSize), иначе при пиковой нагрузке
       кэш постоянно держится на maxSize+1 и делает O(n) eviction на каждую вставку. */
    const evictTarget = Math.max(1, Math.floor(maxSize / 10));
    let evicted = 0;
    for (const k of cache.keys()) {
      cache.delete(k);
      if (++evicted >= evictTarget) break;
    }
  }
}

let runtimeQueryCacheGeneration = 0;

/** Растёт при каждом сбросе runtime-кешей — внешние кеши (превью умных полок) вкладывают его в ключ. */
export function getRuntimeQueryCacheGeneration() {
  return runtimeQueryCacheGeneration;
}

function clearRuntimeQueryCaches() {
  runtimeQueryCacheGeneration += 1;
  _searchStore.clearRuntimeCaches();
  _listsStore.clearAuthorsTotalMemo();
  scheduleBrowsePrewarm();
  _opdsStore.clearCaches();
  _libraryViewsStore.clearRecentCutoffMemo();
  _followingStore.clearCaches();
  _facetsStore.clearCaches();
  clearArchiveStemLookupCache();
  _duplicatesStore.clearCache();
}

/** Раньше сбрасывала проекцию дедупа; оставлено имя для совместимости вызовов из server. */
export function rebuildLibraryDedupProjection() {
  clearRuntimeQueryCaches();
  return true;
}

export function markLibraryDedupProjectionStale() {
  clearRuntimeQueryCaches();
}

/** Сбросить кеши, связанные с дедупликацией (вызывается после soft-delete / auto-clean). */
export function invalidateDuplicatesCache() {
  // Suppression changes catalog visibility, including OPDS and warmed result pages.
  clearRuntimeQueryCaches();
}

/**
 * Удаляет junction-строки для отсутствующих книг (hard-deleted).
 * Серии намеренно не схлопываются: одна книга может быть в нескольких сериях
 * (авторская + издательская и т.д.) через повторные строки INP с тем же lib_id.
 */
export function repairBookJunctionLinks() {
  const removedOrphans = db.transaction(() => {
    const a = db.prepare(`
      DELETE FROM book_authors WHERE book_id NOT IN (SELECT id FROM books)
    `).run().changes;
    const s = db.prepare(`
      DELETE FROM book_series WHERE book_id NOT IN (SELECT id FROM books)
    `).run().changes;
    const g = db.prepare(`
      DELETE FROM book_genres WHERE book_id NOT IN (SELECT id FROM books)
    `).run().changes;
    return { authors: a, series: s, genres: g };
  })();

  if (removedOrphans.authors || removedOrphans.series || removedOrphans.genres) {
    console.log('[index] repairBookJunctionLinks:', removedOrphans);
    logSystemEvent('info', 'index', 'orphan book junction links removed', removedOrphans);
  }
  invalidateDuplicatesCache();
  return removedOrphans;
}

const _duplicatesStore = createInpxDuplicatesStore({
  readTimedCache,
  writeTimedCache
});

export const {
  getDuplicateScanMeta,
  runDuplicateScan,
  getDuplicateGroups,
  softDeleteBook,
  autoCleanDuplicates,
  previewAutoClean
} = _duplicatesStore;

/**
 * Приводит строку из URL к каноническому `series_catalog.name`.
 * Учитывает ё/е, пробелы и поля search_name/sort_name (как при импорте), чтобы
 * `/facet/series/Линия%20Грез` открывала ту же серию, что «Линия грёз» в каталоге.
 */
let _seriesByName;
let _seriesBySearch;
let _seriesBySort;

function ensureSeriesStmts() {
  if (!_seriesByName) {
    _seriesByName = db.prepare('SELECT name FROM series_catalog WHERE name = ?');
    _seriesBySearch = db.prepare('SELECT name FROM series_catalog WHERE search_name = ?');
    _seriesBySort = db.prepare('SELECT name FROM series_catalog WHERE sort_name = ?');
  }
}

/** Readable series name (`series_catalog.display_name`) for a URL / lowercase catalog key. */
let _stmtSeriesDisplay;
export function getSeriesCatalogDisplayName(requested) {
  const name = resolveSeriesCatalogName(requested);
  if (!name) return String(requested || '');
  _stmtSeriesDisplay ??= db.prepare('SELECT display_name FROM series_catalog WHERE name = ?');
  return _stmtSeriesDisplay.get(name)?.display_name || name;
}

export function resolveSeriesCatalogName(requested) {
  const raw = normalizeText(requested);
  if (!raw) return '';
  ensureSeriesStmts();
  const direct = _seriesByName.get(raw.toLowerCase());
  if (direct?.name) return direct.name;
  /* Старые URL / бэкапы / Android несут прежнее имя (lower-case без свёртки) — ищем по новому ключу. */
  const byKey = _seriesByName.get(seriesCatalogKey(raw));
  if (byKey?.name) return byKey.name;

  const sn = seriesSearchName(raw);
  const bySearch = _seriesBySearch.all(sn);
  if (bySearch.length === 1) return bySearch[0].name;

  const sk = seriesSortName(raw);
  const bySort = _seriesBySort.all(sk);
  if (bySort.length === 1) return bySort[0].name;

  if (bySearch.length > 1) {
    const disp = seriesDisplayName(raw);
    const hit = bySearch.find((r) => r.name === raw || seriesDisplayName(r.name) === disp);
    if (hit) return hit.name;
  }
  return raw;
}

/* Catalog maintenance (refreshGenreSearchNames, mergeSeriesCatalogByKey,
 * mergeSeriesQualifierDuplicates, backfillCatalogSearchFields) moved to
 * src/inpx-catalog-maintenance.js and wired below indexState. */

function normalizeSeriesIndex(value = '') {
  const normalized = normalizeText(value).replace(',', '.');
  const match = normalized.match(/\d+(?:\.\d+)?/);
  if (!match) {
    return 0;
  }

  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveDisplayDate(value = '') {
  const normalized = normalizeText(value);
  if (!normalized) {
    return '';
  }

  if (/^\d{4}-\d{2}-\d{2}/.test(normalized)) {
    return normalized.slice(0, 10);
  }

  if (/^\d{8}$/.test(normalized)) {
    return `${normalized.slice(0, 4)}-${normalized.slice(4, 6)}-${normalized.slice(6, 8)}`;
  }

  if (/^\d{4}-\d{2}$/.test(normalized)) {
    return `${normalized}-01`;
  }

  if (/^\d{4}$/.test(normalized)) {
    return `${normalized}-01-01`;
  }

  return normalized;
}

function buildAuthorsSearchField(authors = '') {
  return splitAuthorValues(authors)
    .map((item) => appendStemmedSearchTokens(createSortKey(formatSingleAuthorName(item) || item)))
    .filter(Boolean)
    .join(' | ');
}

export function enrichBookRow(row) {
  if (!row) {
    return null;
  }

  const primaryAuthor = resolvePrimaryAuthor(row.authors);
  const genreSearchTokens = splitFacetValues(row.genres)
    .flatMap((item) => [item, formatGenreLabel(item)])
    .map((item) => createSortKey(item))
    .filter(Boolean)
    .filter((item, index, items) => items.indexOf(item) === index);

  return {
    ...row,
    titleSort: createSortKey(row.title),
    authorSort: createSortKey(authorSortKey(primaryAuthor)),
    seriesSort: createSortKey(row.series),
    seriesIndex: normalizeSeriesIndex(row.seriesNo),
    titleSearch: appendStemmedSearchTokens(createSortKey(row.title)),
    authorsSearch: buildAuthorsSearchField(row.authors),
    seriesSearch: createSortKey(row.series),
    genresSearch: genreSearchTokens.join(' | '),
    keywordsSearch: createSortKey(row.keywords),
    date: resolveDisplayDate(row.date)
  };
}

const FIELD_SEPARATOR = String.fromCharCode(4);
const TEXT_ENCODING = 'win1251';

export function buildScopedBookId({ rawId, sourceId = null, archiveName = '', fileName = '', ext = '' }) {
  const baseId = String(rawId || '').trim();
  if (!baseId) {
    return '';
  }
  if (sourceId == null || sourceId === '') {
    return baseId;
  }
  const sid = Number(sourceId);
  const archivePart = String(archiveName || '').trim().toLowerCase();
  const filePart = String(fileName || '').trim().toLowerCase();
  const extPart = String(ext || '').trim().toLowerCase();
  return `${sid}:${baseId}\u0000${archivePart}\u0000${filePart}\u0000${extPart}`;
}

const indexState = {
  active: false,
  ready: false,
  startedAt: null,
  finishedAt: null,
  processedArchives: 0,
  totalArchives: 0,
  importedBooks: 0,
  uniqueBooks: 0,
  newBooksCount: 0,
  currentArchive: '',
  currentStage: null,
  error: '',
  pauseRequested: false,
  paused: false,
  cancelRequested: false,
  mode: '',
  sourceId: null,
  /** The last run changed nothing (Calibre metadata.db as last time): no catalog recount / post-index ANALYZE. */
  lastRunUnchanged: false
};

const _catalogMaintStore = createInpxCatalogMaintenanceStore({
  indexState,
  isClusterIndexActive,
  isProcessAlive,
  clearRuntimeQueryCaches,
  rebuildTitleTokenDictionary: (...args) => rebuildTitleTokenDictionary(...args),
  buildAuthorsSearchField
});

export const {
  refreshGenreSearchNames,
  mergeSeriesCatalogByKey,
  mergeSeriesQualifierDuplicates,
  backfillCatalogSearchFields
} = _catalogMaintStore;

function assignIndexStage(key, params = {}) {
  indexState.currentStage = { key, params };
  indexState.currentArchive = '';
}

function assignIndexArchiveRaw(text) {
  indexState.currentStage = null;
  indexState.currentArchive = String(text || '');
}

function clearIndexStageDisplay() {
  indexState.currentStage = null;
  indexState.currentArchive = '';
}

export function bumpIndexNewBooks(delta = 1) {
  const d = Math.max(0, Math.floor(Number(delta) || 0));
  if (d > 0) indexState.newBooksCount += d;
}

function persistIndexNewBooksCount() {
  try {
    setMeta('index_last_new_books_count', String(Math.max(0, indexState.newBooksCount || 0)));
  } catch { /* ignore */ }
}

const _indexCompleteListeners = [];

/** @param {(payload: { newBooksCount: number }) => void} listener */
export function onIndexComplete(listener) {
  if (typeof listener === 'function') _indexCompleteListeners.push(listener);
}

function emitIndexCompleted() {
  const newBooksCount = Math.max(0, indexState.newBooksCount || 0);
  for (const listener of _indexCompleteListeners) {
    try {
      listener({ newBooksCount, unchanged: indexState.lastRunUnchanged });
    } catch { /* ignore */ }
  }
}

function resetIndexControlState() {
  indexState.pauseRequested = false;
  indexState.paused = false;
  indexState.cancelRequested = false;
  indexState.mode = '';
  indexState.sourceId = null;
}

function beginIndexControlState(mode = 'all', sourceId = null) {
  indexState.pauseRequested = false;
  indexState.paused = false;
  indexState.cancelRequested = false;
  indexState.mode = mode;
  indexState.sourceId = sourceId;
}

/* ── Cluster-safe index state (sharing через meta-таблицу) ── */

const INDEX_HEARTBEAT_INTERVAL_MS = 5_000;
const INDEX_HEARTBEAT_STALE_MS = 30_000;
/* Живой владелец с остановленным event loop (тяжёлый синхронный SQL) тоже перестаёт обновлять heartbeat.
   Пока его pid жив, lock не отбираем — иначе две индексации пишут в одну БД. Через 10 минут тишины
   отбираем всё равно: после рестарта контейнера тот же pid может достаться уже другому процессу. */
const INDEX_HEARTBEAT_DEAD_OWNER_MS = 10 * 60_000;

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isIndexLockStale(heartbeat, lockPid) {
  if (!heartbeat) return true;
  const age = Date.now() - new Date(heartbeat).getTime();
  if (!(age > INDEX_HEARTBEAT_STALE_MS)) return false;
  if (age > INDEX_HEARTBEAT_DEAD_OWNER_MS) return true;
  return !isProcessAlive(lockPid);
}

let _indexHeartbeatTimer = null;

function isClusterIndexActive() {
  if (getMeta('index_active') !== '1') return false;
  const hb = getMeta('index_heartbeat');
  if (!hb) return false;
  // A stale row is replaced by the next atomic claim. A reader must never clear a newer owner.
  return !isIndexLockStale(hb, getMeta('index_pid'));
}

function startClusterIndexHeartbeat() {
  if (_indexHeartbeatTimer) {
    clearInterval(_indexHeartbeatTimer);
    _indexHeartbeatTimer = null;
  }
  _indexHeartbeatTimer = setInterval(() => {
    try {
      db.transaction(() => {
        if (getMeta('index_pid') !== String(process.pid)) return;
        setMeta('index_heartbeat', new Date().toISOString());
        writeClusterIndexProgress();
      }).immediate();
    } catch {}
  }, INDEX_HEARTBEAT_INTERVAL_MS);
  if (typeof _indexHeartbeatTimer.unref === 'function') _indexHeartbeatTimer.unref();
}

/** Атомарно захватить cluster-lock индексации (meta-таблица). */
function tryClaimClusterIndexLock() {
  const now = new Date().toISOString();
  const myPid = String(process.pid);
  const claimed = db.transaction(() => {
    if (isFtsRebuildActive()) return false;
    if (getMeta('index_active') === '1') {
      const lockPid = getMeta('index_pid');
      if (lockPid && lockPid !== myPid && !isIndexLockStale(getMeta('index_heartbeat'), lockPid)) return false;
    }
    setMeta('index_active', '1');
    setMeta('index_pid', myPid);
    setMeta('index_heartbeat', now);
    setMeta('index_pause_requested', '');
    setMeta('index_cancel_requested', '');
    return true;
  }).immediate();
  if (!claimed) return false;
  startClusterIndexHeartbeat();
  return true;
}

function clearClusterIndexState() {
  if (_indexHeartbeatTimer) {
    clearInterval(_indexHeartbeatTimer);
    _indexHeartbeatTimer = null;
  }
  try {
    db.transaction(() => {
      if (getMeta('index_pid') !== String(process.pid)) return;
      writeClusterIndexProgress();
      setMeta('index_active', '');
      setMeta('index_pid', '');
      setMeta('index_heartbeat', '');
      setMeta('index_pause_requested', '');
      setMeta('index_cancel_requested', '');
    }).immediate();
  } catch {}
}

function writeClusterIndexProgress() {
  try {
    setMeta('index_progress', JSON.stringify({
      processedArchives: indexState.processedArchives,
      totalArchives: indexState.totalArchives,
      importedBooks: indexState.importedBooks,
      uniqueBooks: indexState.uniqueBooks,
      newBooksCount: indexState.newBooksCount,
      currentArchive: String(indexState.currentArchive || '').slice(0, 500),
      currentStage: indexState.currentStage || null,
      startedAt: indexState.startedAt,
      mode: indexState.mode,
      sourceId: indexState.sourceId,
      paused: indexState.paused
    }));
  } catch {}
}

function readClusterIndexProgress() {
  try { return JSON.parse(getMeta('index_progress') || '{}'); } catch { return {}; }
}

function throwIfIndexCancelled() {
  if (indexState.cancelRequested || getMeta('index_cancel_requested') === '1') {
    indexState.cancelRequested = true;
    throw new Error('Indexing cancelled by user');
  }
}

function isIndexCancelledError(error) {
  const msg = String(error?.message || error || '').toLowerCase();
  return msg.includes('cancelled by user');
}

async function waitIfIndexPaused() {
  const dbPause = getMeta('index_pause_requested') === '1';
  if (!indexState.pauseRequested && !dbPause) {
    indexState.paused = false;
    return;
  }
  indexState.paused = true;
  indexState.pauseRequested = true;
  while ((indexState.pauseRequested || getMeta('index_pause_requested') === '1')
         && !indexState.cancelRequested && getMeta('index_cancel_requested') !== '1') {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  indexState.paused = false;
  indexState.pauseRequested = false;
  throwIfIndexCancelled();
}

async function checkIndexControlPoint() {
  throwIfIndexCancelled();
  await waitIfIndexPaused();
}

export function requestIndexPause() {
  if (indexState.active) {
    indexState.pauseRequested = true;
    try { setMeta('index_pause_requested', '1'); } catch {}
    return true;
  }
  if (isClusterIndexActive()) {
    setMeta('index_pause_requested', '1');
    return true;
  }
  return false;
}

export function requestIndexResume() {
  if (indexState.active) {
    indexState.pauseRequested = false;
    try { setMeta('index_pause_requested', ''); } catch {}
    return true;
  }
  if (isClusterIndexActive()) {
    setMeta('index_pause_requested', '');
    return true;
  }
  return false;
}

export function requestIndexStop() {
  if (indexState.active) {
    indexState.cancelRequested = true;
    indexState.pauseRequested = false;
    try { setMeta('index_cancel_requested', '1'); setMeta('index_pause_requested', ''); } catch {}
    return true;
  }
  if (isClusterIndexActive()) {
    setMeta('index_cancel_requested', '1');
    setMeta('index_pause_requested', '');
    return true;
  }
  return false;
}

/* Author/facet normalization helpers live in src/catalog-normalize.js */

/* Author initial/token-subset/alias matching moved to src/inpx-authors-match.js. */
const _authorsMatchStore = createInpxAuthorsMatchStore({
  buildCatalogSearchSql: (...args) => buildCatalogSearchSql(...args)
});

const {
  findAuthorsMatchingInitialPattern,
  findAuthorsMatchingTokenSubset,
  preferredAuthorAlias,
  collapsePreferredAuthorRows,
  paginateAuthorSearchMatches,
  findAuthorNamesForBookSearch,
  findAuthorsBySurnameToken,
  resolveAuthorSeriesQuerySplits,
  resolveAuthorName
} = _authorsMatchStore;
export { resolveAuthorName };

/**
 * Default field indices for standard INPX format.
 * Matches the default structure: AUTHOR;GENRE;TITLE;SERIES;SERNO;FILE;SIZE;LIBID;DEL;EXT;DATE;LANG;LIBRATE;KEYWORDS
 * Can be overridden by structure.info inside the INPX archive.
 */
const DEFAULT_FIELD_MAP = {
  authors: 0, genres: 1, title: 2, series: 3, seriesNo: 4,
  fileName: 5, size: 6, libId: 7, deleted: 8, ext: 9,
  date: 10, lang: 11, libRate: 12, keywords: 13, insNo: -1, folder: -1
};

/**
 * Parse structure.info from INPX to determine field positions.
 * Format: one line with semicolon-separated field names like
 * AUTHOR;GENRE;TITLE;SERIES;SERNO;FILE;SIZE;LIBID;DEL;EXT;DATE;LANG;FOLDER
 */
function parseStructureInfo(text) {
  const nameToKey = {
    AUTHOR: 'authors', GENRE: 'genres', TITLE: 'title',
    SERIES: 'series', SERNO: 'seriesNo', FILE: 'fileName',
    SIZE: 'size', LIBID: 'libId', DEL: 'deleted', EXT: 'ext',
    DATE: 'date', LANG: 'lang', KEYWORDS: 'keywords',
    LIBRATE: 'libRate', STARS: 'libRate',
    INSNO: 'insNo', FOLDER: 'folder'
  };
  const map = {};
  for (const key of Object.values(nameToKey)) map[key] = -1;
  const lines = String(text || '').trim().split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const fields = line.trim().toUpperCase().split(';');
    for (let i = 0; i < fields.length; i++) {
      const k = nameToKey[fields[i].trim()];
      if (k) map[k] = i;
    }
    break; // only first non-empty line matters
  }
  return map;
}

function createIndexDiagnostics() {
  return {
    totalLines: 0,
    parsedRows: 0,
    importedRows: 0,
    deletedRows: 0,
    purgedRows: 0,
    parseSkipped: 0,
    suppressedRows: 0,
    collisionScopedRows: 0,
    legacyRows: 0,
    longLineSkipped: 0,
    oversizedInpSkipped: 0,
    readErrors: 0
  };
}

function addIndexDiagnostics(target, delta) {
  if (!target || !delta) return target;
  for (const [key, value] of Object.entries(delta)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    target[key] = (target[key] || 0) + value;
  }
  return target;
}

export function parseLine(line, archiveName, sourceId = null, fieldMap = null) {
  if (!line) {
    return null;
  }
  if (line.length > MAX_INPX_LINE_CHARS) {
    console.warn(`[index] Skipped line (exceeds ${MAX_INPX_LINE_CHARS} chars): ${line.slice(0, 80)}…`);
    return null;
  }
  const parts = line.split(FIELD_SEPARATOR).map(normalizeText);
  const fm = fieldMap || DEFAULT_FIELD_MAP;
  const minFields = Math.max(6, ...(Object.values(fm).filter(v => v >= 0)));
  if (parts.length <= Math.min(5, minFields - 6)) {
    console.warn(`[index] Skipped malformed line (${parts.length} fields): ${line.slice(0, 80)}…`);
    return null;
  }
  const g = (key) => (fm[key] >= 0 && fm[key] < parts.length) ? parts[fm[key]] : '';
  const authors = g('authors');
  const genres = g('genres');
  const title = g('title');
  const series = g('series');
  const seriesNo = g('seriesNo');
  const fileName = g('fileName');
  const size = g('size');
  const libId = g('libId');
  const deleted = g('deleted');
  const ext = g('ext') || 'fb2';
  const date = g('date');
  const lang = g('lang');
  const libRate = g('libRate');
  const keywords = g('keywords');
  const folder = g('folder');

  // If FOLDER field is present and non-empty, use it as archive name
  const effectiveArchive = folder
    ? (folder.match(/\.(zip|7z)$/i) ? folder : folder + '.zip')
    : archiveName;

  const rawId = String(libId || fileName || '').trim();
  if (!rawId || !title) {
    return null;
  }
  /** Несколько INPX-источников: одинаковые lib_id в разных выкладках — уникальный первичный ключ. */
  const id = buildScopedBookId({
    rawId,
    sourceId,
    archiveName: effectiveArchive,
    fileName,
    ext
  });

  return {
    id,
    title,
    authors,
    genres,
    series,
    seriesNo,
    fileName,
    archiveName: effectiveArchive,
    size: Number(size || 0),
    libId: libId || '',
    deleted: Number(deleted || 0),
    ext: ext || 'fb2',
    date: date || '',
    lang: lang || '',
    libRate: Number(libRate || 0) || 0,
    keywords
  };
}

export function getIndexStatus() {
  // A single-source pass records its timestamp on the source, not in global
  // index metadata. Preserve that readiness across process restarts.
  const indexedAt = getMeta('indexed_at') || db.prepare(
    'SELECT MAX(last_indexed_at) AS stamp FROM sources WHERE enabled = 1'
  ).get().stamp;
  let ftsStatus = null;
  try {
    ftsStatus = getBooksFtsStatus({ recover: false });
  } catch {
    ftsStatus = null;
  }

  /* Локальная индексация — полный прогресс */
  if (indexState.active) {
    return { ...indexState, ready: indexState.ready, indexedAt, ftsStatus };
  }

  /* Другой воркер кластера индексирует — прогресс из meta */
  if (isClusterIndexActive()) {
    const p = readClusterIndexProgress();
      return {
        active: true,
        ready: false,
        startedAt: p.startedAt || null,
        finishedAt: null,
        processedArchives: p.processedArchives || 0,
        totalArchives: p.totalArchives || 0,
        importedBooks: p.importedBooks || 0,
        uniqueBooks: p.uniqueBooks || 0,
        newBooksCount: p.newBooksCount || 0,
        currentArchive: p.currentArchive || '',
        currentStage: p.currentStage || null,
        error: '',
        pauseRequested: getMeta('index_pause_requested') === '1',
        paused: p.paused || false,
        cancelRequested: getMeta('index_cancel_requested') === '1',
        mode: p.mode || '',
        sourceId: p.sourceId ?? null,
        indexedAt,
        ftsStatus
      };

  }

  /* Не индексируется нигде */
  const catalogIndexedOnce = Boolean(indexedAt) && !indexState.error;
  const ready = indexState.ready || catalogIndexedOnce;

  const out = { ...indexState, ready, indexedAt, ftsStatus };

  /* Парсим потенциально крупный inp_sizes только в legacy-ветке (нет прогресса
     из indexState), а не на каждом рендере страницы. */
  if (indexState.processedArchives === 0 && indexState.totalArchives === 0) {
    let legacyInpArchiveCount = 0;
    try {
      legacyInpArchiveCount = Object.keys(JSON.parse(getMeta('inp_sizes') || '{}')).length;
    } catch {}
    if (legacyInpArchiveCount > 0) {
      out.totalArchives = legacyInpArchiveCount;
      out.processedArchives = legacyInpArchiveCount;
    }
  }

  return out;
}

export function startBackgroundIndexing(force = false, incremental = true) {
  if (indexState.active) {
    console.warn('[index] reindex skipped: already running (wait for completion or restart server)');
    logSystemEvent('warn', 'index', 'global reindex skipped: already running', {});
    return false;
  }
  if (!tryClaimClusterIndexLock()) {
    console.warn('[index] reindex skipped: another cluster worker is indexing');
    logSystemEvent('warn', 'index', 'reindex skipped: another cluster worker is indexing', {});
    return false;
  }

  indexState.active = true;
  indexState.error = '';
  indexState.startedAt = new Date().toISOString();
  indexState.finishedAt = null;
  indexState.newBooksCount = 0;
  indexState.lastRunUnchanged = false;
  beginIndexControlState('all', null);

  if (force) {
    setMeta('catalog_normalization_v1', '');
    setMeta('yo_normalization_v1', '');
  }

  const useIncremental = !force && incremental;
  const enabledList = getEnabledSources();
  logSystemEvent('info', 'index', 'global index started', {
    force,
    incremental: useIncremental,
    enabledSources: enabledList.length,
    sourceNames: enabledList.map((s) => s.name).slice(0, 24)
  });
  indexAllSources(force, useIncremental)
    .then(async () => {
      try {
        /* Как в startSourceIndexing: счётчики до снятия active/lock и до onIndexComplete,
           иначе наблюдатель папок запускает новую индексацию параллельно с потоком счётчиков. */
        await refreshCatalogBookCounts();
        indexState.ready = true;
        indexState.active = false;
        indexState.finishedAt = new Date().toISOString();
        persistIndexNewBooksCount();
        emitIndexCompleted();
        clearClusterIndexState();
        invalidateAllRecommendations();
        resetIndexControlState();
      } catch (err) {
        indexState.active = false;
        indexState.ready = false;
        indexState.error = err.message;
        indexState.finishedAt = new Date().toISOString();
        persistIndexNewBooksCount();
        clearClusterIndexState();
        resetIndexControlState();
        logSystemEvent('error', 'index', 'global index post-processing failed', { error: err.message });
        console.error(err);
      }
    })
    .catch((error) => {
      indexState.active = false;
      clearClusterIndexState();
      if (isIndexCancelledError(error)) {
        indexState.error = '';
        logSystemEvent('warn', 'index', 'global index stopped by user', {});
      } else {
        indexState.ready = false;
        indexState.error = error.message;
        logSystemEvent('error', 'index', 'global index failed', { error: error.message });
      }
      indexState.finishedAt = new Date().toISOString();
      persistIndexNewBooksCount();
      resetIndexControlState();
      if (!isIndexCancelledError(error)) {
        console.error(error);
      }
    });
  return true;
}

export function startSourceIndexing(sourceId, force = false) {
  if (indexState.active) {
    console.warn('[index] source reindex skipped: global indexer already running');
    logSystemEvent('warn', 'index', 'source reindex skipped: global indexer already running', { sourceId });
    return false;
  }
  if (!tryClaimClusterIndexLock()) {
    console.warn('[index] source reindex skipped: another cluster worker is indexing');
    logSystemEvent('warn', 'index', 'source reindex skipped: another cluster worker is indexing', { sourceId });
    return false;
  }

  indexState.active = true;
  indexState.error = '';
  indexState.startedAt = new Date().toISOString();
  indexState.finishedAt = null;
  indexState.newBooksCount = 0;
  indexState.lastRunUnchanged = false;
  beginIndexControlState('source', Number(sourceId) || null);

  if (force) {
    setMeta('catalog_normalization_v1', '');
    setMeta('yo_normalization_v1', '');
  }

  const srcRow = getSourceById(sourceId);
  logSystemEvent('info', 'index', 'single source index started', {
    sourceId,
    force,
    name: srcRow?.name || '',
    type: srcRow?.type || ''
  });
  indexSingleSource(sourceId, force)
    .then(async (result) => {
      try {
        // Nothing changed (Calibre metadata.db as last time): counts, recommendations and planner stats are still right.
        indexState.lastRunUnchanged = Boolean(result?.unchanged);
        if (!indexState.lastRunUnchanged) {
          assignIndexStage('index.stage.catalogFull');
          writeClusterIndexProgress();
          const tCat = Date.now();
          await refreshCatalogBookCounts();
          const catSec = ((Date.now() - tCat) / 1000).toFixed(1);
          if (Number(catSec) > 3) {
            console.log(`[index] catalog book_count refresh done in ${catSec} s`);
          }
        }
        indexState.ready = true;
        indexState.active = false;
        indexState.finishedAt = new Date().toISOString();
        clearIndexStageDisplay();
        persistIndexNewBooksCount();
        emitIndexCompleted();
        clearClusterIndexState();
        if (!indexState.lastRunUnchanged) invalidateAllRecommendations();
        resetIndexControlState();
      } catch (err) {
        indexState.active = false;
        indexState.ready = false;
        indexState.error = err.message;
        indexState.finishedAt = new Date().toISOString();
        persistIndexNewBooksCount();
        clearClusterIndexState();
        resetIndexControlState();
        logSystemEvent('error', 'index', 'single source index post-processing failed', {
          sourceId, name: srcRow?.name || '', error: err.message
        });
        console.error(err);
      }
    })
    .catch((error) => {
      indexState.active = false;
      clearClusterIndexState();
      if (isIndexCancelledError(error)) {
        indexState.error = '';
        logSystemEvent('warn', 'index', 'single source index stopped by user', { sourceId, name: srcRow?.name || '' });
      } else {
        indexState.ready = false;
        indexState.error = error.message;
        logSystemEvent('error', 'index', 'single source index failed', {
          sourceId,
          name: srcRow?.name || '',
          error: error.message
        });
      }
      indexState.finishedAt = new Date().toISOString();
      persistIndexNewBooksCount();
      resetIndexControlState();
      if (!isIndexCancelledError(error)) {
        console.error(error);
      }
    });
  return true;
}

export function getSourceScanReport(sourceId) {
  const value = getMeta(`source_scan_report_${sourceId}`);
  try { return value ? JSON.parse(value) : null; } catch { return null; }
}

async function scanSource(source, force, incremental, baseImported = 0) {
  const key = `source_scan_report_${source.id}`;
  const previous = getSourceScanReport(source.id);
  const lastSuccessAt = previous ? previous.lastSuccessAt : source.lastIndexedAt;
  const newBooksBefore = indexState.newBooksCount;
  try {
    let result;
    if (source.type === 'inpx') {
      result = await ensureInpxSourceIndex(source, force, incremental);
    } else {
      const options = {
        incremental: !force && incremental,
        control: {
          waitIfPaused: waitIfIndexPaused,
          throwIfCancelled: throwIfIndexCancelled
        },
        onProgress: ({ processed, total, imported, currentArchive }) => {
          indexState.processedArchives = processed;
          indexState.totalArchives = total;
          indexState.importedBooks = baseImported + imported;
          indexState.currentArchive = currentArchive ?? `${source.name}: ${processed}/${total}`;
        }
      };
      if (source.type === 'calibre') {
        const { indexCalibre } = await import('./calibre-indexer.js');
        result = await indexCalibre(source, options);
      } else if (source.type === 'folder') {
        const { indexFolder } = await import('./folder-indexer.js');
        result = await indexFolder(source, options);
      } else if (source.type === 'metabib') {
        const { indexMetabib } = await import('./metabib-indexer.js');
        result = await indexMetabib(source, options);
      }
    }
    const scannedAt = new Date().toISOString();
    const diagnostics = result?.diagnostics ?? {};
    const partial = diagnostics.directoryReadErrors || diagnostics.archiveReadErrors
      || diagnostics.readErrors || diagnostics.oversizedInpSkipped;
    setMeta(key, JSON.stringify({
      scannedAt,
      lastSuccessAt: partial ? lastSuccessAt ?? null : scannedAt,
      imported: result?.imported ?? 0,
      added: !force && incremental && (source.type !== 'inpx' || source.lastIndexedAt)
        ? Math.max(0, indexState.newBooksCount - newBooksBefore) : null,
      skippedWholeSource: Boolean(result?.skippedWholeSource),
      unchanged: result?.skipped ?? 0,
      unchangedArchives: result?.unchangedArchives ?? 0,
      diagnostics
    }));
    return { unchanged: Boolean(result?.unchanged) };
  } catch (error) {
    if (!isIndexCancelledError(error)) {
      setMeta(key, JSON.stringify({
        scannedAt: new Date().toISOString(),
        lastSuccessAt: lastSuccessAt ?? null,
        error: error.message
      }));
    }
    throw error;
  }
}

async function indexSingleSource(sourceId, force = false) {
  await checkIndexControlPoint();
  const source = getSourceById(sourceId);
  if (!source) throw new Error(`Источник #${sourceId} не найден`);
  if (!source.enabled) throw new Error(`Источник «${source.name}» отключён`);

  const result = await scanSource(source, force, true);
  logSystemEvent('info', 'index', 'single source index phase completed', {
    sourceId, name: source.name, type: source.type, ...result
  });
  return result;
}

async function indexAllSources(force = false, incremental = true) {
  await checkIndexControlPoint();

  const sources = getEnabledSources();

  if (!sources.length) {
    logSystemEvent('info', 'index', 'legacy INPX index (no enabled sources in DB)', { force, incremental });
    const legacyResult = await ensureIndex(force, incremental);
    if (legacyResult?.error) {
      throw new Error(legacyResult.error);
    }
    return legacyResult;
  }

  logSystemEvent('info', 'index', 'indexing enabled sources', {
    count: sources.length,
    force,
    incremental,
    order: sources.map((s) => ({ id: s.id, name: s.name, type: s.type }))
  });

  const errors = [];
  for (const source of sources) {
    try {
      await checkIndexControlPoint();
      indexState.currentArchive = source.name;
      logSystemEvent('info', 'index', 'source index phase started', {
        sourceId: source.id,
        name: source.name,
        type: source.type,
        force,
        incremental: !force && incremental
      });
      await scanSource(source, force, incremental, indexState.importedBooks);
    } catch (err) {
      if (isIndexCancelledError(err)) {
        throw err;
      }
      errors.push(`${source.name}: ${err.message}`);
      console.error(`Error indexing source ${source.name}:`, err);
      logSystemEvent('error', 'index', 'source index phase failed', {
        sourceId: source.id,
        name: source.name,
        type: source.type,
        error: err.message
      });
    }
  }

  if (errors.length) {
    indexState.error = errors.join('; ');
    logSystemEvent('error', 'index', 'global index aborted: one or more sources failed', {
      errors,
      count: errors.length
    });
    throw new Error(indexState.error);
  }

  logSystemEvent('info', 'index', 'all enabled sources indexed successfully', {
    sources: sources.length,
    importedBooks: indexState.importedBooks,
    processedArchives: indexState.processedArchives,
    totalArchives: indexState.totalArchives
  });
  setMeta('indexed_at', new Date().toISOString());
}

async function ensureInpxSourceIndex(source, force = false, incremental = true) {
  const inpxPath = source.path;
  if (!fs.existsSync(inpxPath)) {
    throw new Error(`INPX файл не найден: ${inpxPath}`);
  }

  const currentMtime = String((await fs.promises.stat(inpxPath)).mtimeMs);
  const mtimeKey = `inpx_mtime_${source.id}`;
  const previousMtime = getMeta(mtimeKey);
  const useIncremental = incremental && !force && source.lastIndexedAt;

  if (!force && !incremental && source.lastIndexedAt && previousMtime === currentMtime) {
    logSystemEvent('info', 'index', 'INPX source skipped (unchanged mtime)', {
      sourceId: source.id,
      name: source.name,
      inpx: path.basename(inpxPath)
    });
    return { unchanged: true };
  }

  const result = await rebuildIndex(inpxPath, useIncremental, source.id);
  setMeta(mtimeKey, currentMtime);
  updateSourceBookCount(source.id);
  updateSourceIndexedAt(source.id);
  reattachDetachedUserData(source.id);
  return result;
}

export function getConfiguredInpxFile() {
  const sources = getEnabledSources();
  const inpxSource = sources.find((s) => s.type === 'inpx');
  if (inpxSource) return inpxSource.path;

  const saved = String(getMeta('inpx_file') || '').trim();
  if (saved) return saved;
  if (config.inpxFile) return config.inpxFile;
  if (config.libraryRoot && fs.existsSync(config.libraryRoot)) {
    const [found] = findInpxFiles(config.libraryRoot, { maxDepth: 1 });
    if (found) return found;
  }
  return '';
}

export function getLibraryRoot() {
  const inpx = getConfiguredInpxFile();
  if (inpx) return path.dirname(inpx);
  return config.libraryRoot;
}

export function getSourceRoot(sourceId) {
  if (!sourceId) return getLibraryRoot();
  const source = getSourceById(sourceId);
  if (!source) return getLibraryRoot();
  if (source.type === 'inpx' || source.type === 'metabib') return path.dirname(source.path);
  return source.path;
}

export function setConfiguredInpxFile(inpxFile) {
  const normalized = String(inpxFile || '').trim();
  if (!normalized) {
    throw new Error('Путь к INPX файлу не указан');
  }
  const resolved = path.resolve(normalized);

  const existing = getSourceByPath(resolved);
  if (existing) return resolved;

  try {
    addSource({ name: 'INPX Library', type: 'inpx', path: resolved });
  } catch {}

  setMeta('inpx_file', resolved);
  return resolved;
}

export async function ensureIndex(force = false, incremental = false) {
  const inpxFile = getConfiguredInpxFile();
  if (!inpxFile || !fs.existsSync(inpxFile)) {
    const msg = inpxFile
      ? `INPX file not found: ${inpxFile}`
      : 'INPX file path not configured. Set it in the admin panel.';
    console.error(msg);
    logSystemEvent('error', 'index', 'legacy INPX index cannot start', { error: msg });
    return { rebuilt: false, error: msg };
  }
  const currentMtime = String(fs.statSync(inpxFile).mtimeMs);
  const previousMtime = getMeta('inpx_mtime');
  const indexed = getMeta('indexed_at');
  if (!force && !incremental && indexed && previousMtime === currentMtime) {
    indexState.ready = true;
    indexState.active = false;
    indexState.finishedAt = indexed;
    logSystemEvent('info', 'index', 'legacy INPX index skipped (unchanged mtime)', { inpxFile: path.basename(inpxFile) });
    return { rebuilt: false, indexedAt: indexed };
  }

  const useIncremental = incremental && indexed && !force;
  await rebuildIndex(inpxFile, useIncremental);
  reattachDetachedUserData(null);
  setMeta('inpx_mtime', currentMtime);
  setMeta('indexed_at', new Date().toISOString());
  return { rebuilt: true, indexedAt: getMeta('indexed_at') };
}

export async function rebuildIndex(inpxPath, incremental = false, sourceId = null) {
  await checkIndexControlPoint();
  clearRuntimeQueryCaches();
  const inpxOpenMs = parseEnvTimeoutMs('INPX_OPEN_TIMEOUT_MS', 180_000);
  const directory = await promiseWithTimeout(
    unzipper.Open.file(inpxPath),
    inpxOpenMs,
    'INPX Open.file'
  );
  const inpEntries = directory.files.filter((entry) => entry.path.endsWith('.inp'));

  // Read structure.info if present — defines field positions (FOLDER, custom order, etc.)
  let fieldMap = DEFAULT_FIELD_MAP;
  const structureEntry = directory.files.find((e) => /^structure\.info$/i.test(e.path));
  if (structureEntry) {
    try {
      const buf = await structureEntry.buffer();
      const parsed = parseStructureInfo(buf.toString('utf8'));
      // Only use if it has at least the essential fields
      if (parsed.title >= 0 && parsed.fileName >= 0) {
        fieldMap = parsed;
        console.log('[index] INPX structure.info parsed:', JSON.stringify(fieldMap));
      }
    } catch (err) {
      console.warn('[index] Failed to read structure.info:', err.message);
    }
  }

  // Read collection.info and version.info — store as metadata for display
  for (const infoName of ['collection.info', 'version.info']) {
    const infoEntry = directory.files.find((e) => e.path.toLowerCase() === infoName);
    if (infoEntry) {
      try {
        const buf = await infoEntry.buffer();
        const val = buf.toString('utf8').trim();
        if (val) {
          const metaKey = sourceId
            ? `${infoName.replace('.info', '')}_info_${sourceId}`
            : `${infoName.replace('.info', '')}_info`;
          setMeta(metaKey, val);
          console.log(`[index] INPX ${infoName}: ${val.slice(0, 200)}`);
        }
      } catch { /* ignore */ }
    }
  }

  const sizesKey = sourceId ? `inp_sizes_${sourceId}` : 'inp_sizes';
  let previousSizes = {};
  if (incremental) {
    try { previousSizes = JSON.parse(getMeta(sizesKey) || '{}'); } catch { previousSizes = {}; }
  }

  const entriesToProcess = incremental
    ? inpEntries.filter((entry) => inpEntryChanged(entry, previousSizes[entry.path]))
    : inpEntries;

  const skippedCount = inpEntries.length - entriesToProcess.length;

  const { ftsBulkMode, useFastSqlite, incrementalBulk } = resolveIndexImportMode({
    incremental,
    toProcess: entriesToProcess.length,
    total: inpEntries.length
  });
  let completedSuccessfully = false;

  if (entriesToProcess.length > 0) {
    console.log(
      `[index] INPX import plan: process=${entriesToProcess.length}/${inpEntries.length} skipped=${skippedCount} ftsBulk=${ftsBulkMode} fastSqlite=${useFastSqlite}`
    );
  }

  beginExclusiveOperation('indexing');
  let fastSqliteEntered = false;
  let ftsBulkEntered = false;
  try {
  if (useFastSqlite) {
    beginFastSqliteImport();
    fastSqliteEntered = true;
  }
  if (ftsBulkMode) {
    setMeta(BOOKS_FTS_DIRTY_META_KEY, '1');
    invalidateBooksFtsHealthCache();
    dropBooksFtsTriggers();
    dropBulkImportIndexes();
    ftsBulkEntered = true;
  }
  db.exec('CREATE TEMP TABLE IF NOT EXISTS _prev_created_at (id TEXT PRIMARY KEY, created_at TEXT); DELETE FROM _prev_created_at;');
  // A full pass removes old rows with foreign keys off: snapshot their ids before the DELETE so
  // derived cover tones, memory thumbnails and disk thumbnails do not survive a re-read cover.
  const previousFullBookIds = !incremental
    ? (sourceId != null && sourceId !== ''
        ? db.prepare('SELECT id FROM books WHERE source_id = ?').all(sourceId)
        : db.prepare('SELECT id FROM books').all()).map((row) => row.id)
    : [];
  if (!incremental) {
    if (sourceId != null && sourceId !== '') {
      db.prepare('INSERT OR REPLACE INTO _prev_created_at (id, created_at) SELECT id, created_at FROM books WHERE source_id = ? AND created_at IS NOT NULL').run(sourceId);
    } else {
      db.prepare('INSERT OR REPLACE INTO _prev_created_at (id, created_at) SELECT id, created_at FROM books WHERE created_at IS NOT NULL').run();
    }
    // Пользовательские данные по книгам (позиции, «прочитано», закладки…) сохраняем:
    // отпечаток в detached_book_refs, удаление без FK-каскада, перепривязка после индексации.
    stashUserDataRefsForSource(sourceId || null);
    if (sourceId) {
      runWithForeignKeysOff(() => db.transaction(() => {
        db.prepare('DELETE FROM book_details_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sourceId);
        db.prepare('DELETE FROM book_reviews WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sourceId);
        db.prepare('DELETE FROM book_authors WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sourceId);
        db.prepare('DELETE FROM book_series WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sourceId);
        db.prepare('DELETE FROM book_genres WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sourceId);
        db.prepare('DELETE FROM books WHERE source_id = ?').run(sourceId);
      })());
    } else {
      runWithForeignKeysOff(() => db.transaction(() => {
        db.exec('DELETE FROM book_details_cache');
        db.exec('DELETE FROM book_reviews');
        db.exec('DELETE FROM book_authors');
        db.exec('DELETE FROM book_series');
        db.exec('DELETE FROM book_genres');
        db.exec('DELETE FROM authors');
        db.exec('DELETE FROM series_catalog');
        db.exec('DELETE FROM genres_catalog');
        db.exec('DELETE FROM books');
      })());
    }
    /* Без VACUUM: он синхронно переписывает всю library.db (минуты блокировки event loop и ×2 места
       на диске), а освобождённые страницы и так сразу займёт импорт ниже. */
    await yieldEventLoop();
    invalidateCoverThumbCachesMany(previousFullBookIds);
  }

  indexState.totalArchives = inpEntries.length;
  indexState.processedArchives = skippedCount;
  indexState.importedBooks = 0;
  indexState.uniqueBooks = 0;
  indexState.currentArchive = incremental && skippedCount > 0
    ? `(пропущено ${skippedCount} неизменённых)`
    : '';
  logSystemEvent('info', 'index', 'INPX rebuild started', {
    sourceId,
    incremental,
    totalInpArchives: inpEntries.length,
    archivesToProcess: entriesToProcess.length,
    skippedUnchanged: skippedCount,
    ftsBulkMode,
    incrementalBulk,
    useFastSqlite,
    inpxFile: path.basename(inpxPath)
  });
  const insertAuthor = db.prepare(`
    INSERT INTO authors(name, display_name, sort_name, search_name)
    VALUES(?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      display_name = excluded.display_name,
      sort_name = excluded.sort_name,
      search_name = excluded.search_name
  `);
  /* DO NOTHING: вариант написания, увиденный первым, остаётся именем серии (не мигает от прохода к проходу). */
  const insertSeries = db.prepare(`
    INSERT INTO series_catalog(name, display_name, sort_name, search_name)
    VALUES(?, ?, ?, ?)
    ON CONFLICT(name) DO NOTHING
  `);
  const insertGenre = db.prepare(`
    INSERT INTO genres_catalog(name, display_name, sort_name, search_name)
    VALUES(?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      display_name = excluded.display_name,
      sort_name = excluded.sort_name,
      search_name = excluded.search_name
  `);
  const selectAuthor = db.prepare('SELECT id FROM authors WHERE name = ?');
  const selectSeries = db.prepare('SELECT id FROM series_catalog WHERE name = ?');
  const selectGenre = db.prepare('SELECT id FROM genres_catalog WHERE name = ?');
  const linkAuthor = db.prepare('INSERT OR IGNORE INTO book_authors(book_id, author_id) VALUES(?, ?)');
  const linkSeries = db.prepare(`
    INSERT INTO book_series(book_id, series_id, series_no) VALUES(?, ?, ?)
    ON CONFLICT(book_id, series_id) DO UPDATE SET series_no = excluded.series_no
  `);
  const linkGenre = db.prepare('INSERT OR IGNORE INTO book_genres(book_id, genre_id) VALUES(?, ?)');
  const unlinkAuthors = db.prepare('DELETE FROM book_authors WHERE book_id = ?');
  const unlinkSeries = db.prepare('DELETE FROM book_series WHERE book_id = ?');
  const unlinkGenres = db.prepare('DELETE FROM book_genres WHERE book_id = ?');
  const deleteBookDetailsCache = db.prepare('DELETE FROM book_details_cache WHERE book_id = ?');
  const incrementalRereadBookIds = new Set();
  const deleteBookById = sourceId != null && sourceId !== ''
    ? db.prepare('DELETE FROM books WHERE id = ? AND source_id = ?')
    : db.prepare('DELETE FROM books WHERE id = ?');
  const suppressedIds = getSuppressedBookIds();
  const legacyIdCollisions = new Set();
  const legacyIdOwners = new Map();
  const diagnosticsTotal = createIndexDiagnostics();
  const seenUniqueBookIds = new Set();
  const existingBookIds = new Set();
  if (incremental) {
    if (sourceId != null && sourceId !== '') {
      db.prepare('INSERT OR REPLACE INTO _prev_created_at (id, created_at) SELECT id, created_at FROM books WHERE source_id = ? AND created_at IS NOT NULL').run(sourceId);
    } else {
      db.prepare('INSERT OR REPLACE INTO _prev_created_at (id, created_at) SELECT id, created_at FROM books WHERE created_at IS NOT NULL').run();
    }
    const loadExisting = sourceId != null && sourceId !== ''
      ? db.prepare('SELECT id FROM books WHERE source_id = ?')
      : db.prepare('SELECT id FROM books');
    const rows = sourceId != null && sourceId !== ''
      ? loadExisting.iterate(sourceId)
      : loadExisting.iterate();
    for (const row of rows) existingBookIds.add(row.id);
  }
  const insert = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (
      @id, @title, @authors, @genres, @series, @seriesNo, @titleSort, @authorSort,
      @seriesSort, @seriesIndex, @titleSearch, @authorsSearch, @seriesSearch,
      @genresSearch, @keywordsSearch, @fileName, @archiveName, @size, @libId, @deleted,
      @ext, @date, @lang, @keywords, @libRate, @sourceId,
      COALESCE((SELECT created_at FROM _prev_created_at WHERE id = @id), CURRENT_TIMESTAMP)
    )
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      authors = excluded.authors,
      genres = excluded.genres,
      series = excluded.series,
      series_no = excluded.series_no,
      title_sort = excluded.title_sort,
      author_sort = excluded.author_sort,
      series_sort = excluded.series_sort,
      series_index = excluded.series_index,
      title_search = excluded.title_search,
      authors_search = excluded.authors_search,
      series_search = excluded.series_search,
      genres_search = excluded.genres_search,
      keywords_search = excluded.keywords_search,
      file_name = excluded.file_name,
      archive_name = excluded.archive_name,
      size = excluded.size,
      lib_id = excluded.lib_id,
      deleted = excluded.deleted,
      ext = excluded.ext,
      date = excluded.date,
      lang = excluded.lang,
      keywords = excluded.keywords,
      lib_rate = excluded.lib_rate,
      source_id = excluded.source_id
      /* imported_at: only on INSERT (DEFAULT) — never refresh on reindex/update */
  `);

  const newSizes = incremental ? { ...previousSizes } : {};
  const archiveRoot = sourceId ? getSourceRoot(sourceId) : getLibraryRoot();

  function listBookIdsForArchive(archiveName) {
    const sel = sourceId != null && sourceId !== ''
      ? db.prepare('SELECT id FROM books WHERE archive_name = ? AND source_id = ?')
      : db.prepare('SELECT id FROM books WHERE archive_name = ?');
    const rows = sourceId != null && sourceId !== ''
      ? sel.all(archiveName, sourceId)
      : sel.all(archiveName);
    return rows.map((row) => row.id);
  }

  function purgeInpxBook(bookId, diagnostics) {
    if (!bookId) return;
    deleteBookDetailsCache.run(bookId);
    unlinkAuthors.run(bookId);
    unlinkSeries.run(bookId);
    unlinkGenres.run(bookId);
    /* migration v6 removed the books FK cascade from these tables (local reader ids have no
       books row). An incremental-INPX orphan purge deliberately erases user state for removed
       books before they can be re-added with the same id — keep that explicit here. */
    const readStateUsers = db.prepare('SELECT DISTINCT username FROM read_books WHERE book_id = ?').pluck().all(bookId);
    const historyUsers = db.prepare('SELECT DISTINCT username FROM reading_history WHERE book_id = ?').pluck().all(bookId);
    db.prepare('DELETE FROM read_books WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM reading_history WHERE book_id = ?').run(bookId);
    for (const username of readStateUsers) {
      touchUserReaderRevision(username, 'read_books_rev');
      invalidateReadCache(username);
    }
    for (const username of historyUsers) touchUserReaderRevision(username, 'reading_history_rev');
    if (sourceId != null && sourceId !== '') deleteBookById.run(bookId, sourceId);
    else deleteBookById.run(bookId);
    existingBookIds.delete(bookId);
    seenUniqueBookIds.delete(bookId);
    diagnostics.purgedRows = (diagnostics.purgedRows || 0) + 1;
  }

  /* Кандидаты на удаление копим до конца прохода: книга, переехавшая в другой .inp (сборка дневных
     архивов в один), сохраняет id. Удалить её сразу — каскадом стереть позиции/«прочитано»/полки,
     а через минуту вставить ту же книгу заново уже без пользовательских данных. */
  const pendingOrphanIds = new Set();
  const oversizedInpPaths = new Set();
  /* .inp, чьи кандидаты ещё не удалены: до конца прохода в meta остаётся их старый отпечаток,
     чтобы прерванная индексация нашла их снова, а не оставила книги-сироты навсегда. */
  const unsettledInpPaths = new Set();

  function persistIncrementalSizes() {
    const snapshot = { ...newSizes };
    for (const p of unsettledInpPaths) {
      if (p in previousSizes) snapshot[p] = previousSizes[p];
      else delete snapshot[p];
    }
    setMeta(sizesKey, JSON.stringify(snapshot));
  }

  function reconcileArchiveOrphans(archiveName, seenIds) {
    if (!incremental) return 0;
    let added = 0;
    for (const id of listBookIdsForArchive(archiveName)) {
      // Скрытый дубль (suppressed_books) пропущен при разборе нарочно — он не «исчез» из .inp.
      if (!seenIds.has(id) && !suppressedIds.has(id)) {
        pendingOrphanIds.add(id);
        added += 1;
      }
    }
    return added;
  }

  async function purgePendingOrphans(diagnostics) {
    const ids = [...pendingOrphanIds].filter((id) => !seenUniqueBookIds.has(id));
    pendingOrphanIds.clear();
    const PURGE_CHUNK = 500;
    for (let i = 0; i < ids.length; i += PURGE_CHUNK) {
      const slice = ids.slice(i, i + PURGE_CHUNK);
      db.transaction(() => {
        for (const id of slice) purgeInpxBook(id, diagnostics);
      })();
      await yieldEventLoop();
    }
  }

  if (incremental) {
    const currentPaths = new Set(inpEntries.map((entry) => entry.path));
    for (const oldPath of Object.keys(previousSizes)) {
      if (!currentPaths.has(oldPath)) {
        delete newSizes[oldPath];
        const removedArchive = resolveArchiveNameForInp(archiveRoot, oldPath);
        for (const id of listBookIdsForArchive(removedArchive)) pendingOrphanIds.add(id);
        unsettledInpPaths.add(oldPath);
        console.log(`[index] INPX incremental: removed .inp ${oldPath} → purge candidates from ${removedArchive}`);
      }
    }
  }

  function inpxImportChunkTarget() {
    return 500;
  }
  const importChunkSize = inpxImportChunkTarget();
  const DIARY_CHUNK_LOG_EVERY = 20;
  const authorIdCache = new Map();
  const seriesIdCache = new Map();
  const genreIdCache = new Map();

  function resolveAuthorId(name) {
    let id = authorIdCache.get(name);
    if (id !== undefined) return id;
    const key = name.toLowerCase();
    insertAuthor.run(key, authorDisplayName(name), createSortKey(authorSortKey(name)), authorSearchName(name));
    id = selectAuthor.get(key)?.id || null;
    authorIdCache.set(name, id);
    return id;
  }

  function resolveSeriesId(name) {
    let id = seriesIdCache.get(name);
    if (id !== undefined) return id;
    const key = seriesCatalogKey(name);
    insertSeries.run(key, seriesDisplayName(name), seriesSortName(name), seriesSearchName(name));
    id = selectSeries.get(key)?.id || null;
    seriesIdCache.set(name, id);
    return id;
  }

  function resolveGenreId(name) {
    let id = genreIdCache.get(name);
    if (id !== undefined) return id;
    const key = name.toLowerCase();
    insertGenre.run(key, genreDisplayName(name), genreSortName(name), genreSearchName(name));
    id = selectGenre.get(key)?.id || null;
    genreIdCache.set(name, id);
    return id;
  }

  const archiveSeenIds = new Set();

  function resolveInpxRowBookId(row, diagnostics, { respectSuppression = true } = {}) {
    const legacyId = sourceId != null && sourceId !== ''
      ? `${Number(sourceId)}:${String(row.libId || row.fileName || '').trim()}`
      : row.id;
    const rowSignature = `${String(row.archiveName || '')}\u0000${String(row.fileName || '')}\u0000${String(row.ext || '').toLowerCase()}`;
    const knownOwner = legacyIdOwners.get(legacyId);
    let usesScopedId = false;
    if (legacyIdCollisions.has(legacyId)) {
      usesScopedId = true;
      row.id = buildScopedBookId({
        rawId: row.libId || row.fileName || '',
        sourceId,
        archiveName: row.archiveName,
        fileName: row.fileName,
        ext: row.ext
      });
    } else if (knownOwner === undefined) {
      legacyIdOwners.set(legacyId, rowSignature);
      row.id = legacyId;
    } else if (knownOwner !== rowSignature) {
      legacyIdCollisions.add(legacyId);
      usesScopedId = true;
      row.id = buildScopedBookId({
        rawId: row.libId || row.fileName || '',
        sourceId,
        archiveName: row.archiveName,
        fileName: row.fileName,
        ext: row.ext
      });
    } else {
      row.id = legacyId;
    }
    if (usesScopedId) diagnostics.collisionScopedRows += 1;
    else diagnostics.legacyRows += 1;
    if (respectSuppression && (suppressedIds.has(row.id) || suppressedIds.has(legacyId))) {
      diagnostics.suppressedRows += 1;
      return null;
    }
    return row;
  }

  const processChunk = db.transaction((batch, archiveName, diagnostics) => {
    for (const line of batch) {
      diagnostics.totalLines += 1;
      const row = enrichBookRow(parseLine(line, archiveName, sourceId, fieldMap));
      if (!row) {
        diagnostics.parseSkipped += 1;
        continue;
      }
      diagnostics.parsedRows += 1;
      /* DEL=1 из INPX: оставляем в индексе с deleted=1 (как inpx-web).
         Показ в каталоге — через настройку show_deleted_books / active_books. */
      const isDeleted = Boolean(Number(row.deleted));
      if (isDeleted) diagnostics.deletedRows += 1;
      const resolved = resolveInpxRowBookId(row, diagnostics);
      if (!resolved) continue;
      resolved.sourceId = sourceId;
      resolved.deleted = isDeleted ? 1 : 0;
      if (incremental && existingBookIds.has(resolved.id)) {
        deleteBookDetailsCache.run(resolved.id);
        incrementalRereadBookIds.add(resolved.id);
      }
      insert.run(resolved);
      if (incremental && !isDeleted && !existingBookIds.has(resolved.id)) bumpIndexNewBooks();
      if (incremental) existingBookIds.add(resolved.id);
      if (!seenUniqueBookIds.has(resolved.id)) {
        seenUniqueBookIds.add(resolved.id);
        indexState.uniqueBooks += 1;
      }
      diagnostics.importedRows += 1;
      const firstInArchive = !archiveSeenIds.has(resolved.id);
      archiveSeenIds.add(resolved.id);
      // Авторы/серии/жанры при инкременте пересобираем при первом появлении book_id в .inp.
      // Несколько серий на книгу придут повторными строками того же .inp и добавятся после сброса.
      if (incremental && firstInArchive) {
        unlinkAuthors.run(resolved.id);
        unlinkSeries.run(resolved.id);
        unlinkGenres.run(resolved.id);
      }
      for (const authorName of splitAuthorValues(resolved.authors)) {
        const authorId = resolveAuthorId(authorName);
        if (authorId) {
          linkAuthor.run(resolved.id, authorId);
        }
      }

      if (resolved.series) {
        const seriesId = resolveSeriesId(resolved.series);
        if (seriesId) {
          linkSeries.run(resolved.id, seriesId, resolved.seriesNo || '');
        }
      }

      for (const genreName of splitFacetValues(resolved.genres)) {
        const genreId = resolveGenreId(genreName);
        if (genreId) {
          linkGenre.run(resolved.id, genreId);
        }
      }

      indexState.importedBooks += 1;
    }
  });

  for (let ei = 0; ei < entriesToProcess.length; ei++) {
    archiveSeenIds.clear();
    await checkIndexControlPoint();
    const entry = entriesToProcess[ei];
    indexState.currentArchive = entry.path;

    const archiveName = resolveArchiveNameForInp(archiveRoot, entry.path);
    console.log(
      `[index] INPX: ${archiveName} (chunk ${ei + 1}/${entriesToProcess.length}${skippedCount ? `, unchanged_skipped=${skippedCount}` : ''})`
    );
    const nTot = entriesToProcess.length;
    const step = nTot <= 1 ? 1 : Math.max(1, Math.floor(nTot / 10));
    if (nTot > 0 && (ei === 0 || ei === nTot - 1 || (ei + 1) % step === 0)) {
      logSystemEvent('info', 'index', 'INPX archives progress', {
        sourceId,
        archiveIndex: ei + 1,
        archiveTotal: nTot,
        archive: path.basename(String(archiveName || '')),
        importedBooks: indexState.importedBooks
      });
    }
    await yieldEventLoop();
    await checkIndexControlPoint();
    const rawUc = Number(entry.uncompressedSize);
    const uc = Number.isFinite(rawUc) ? rawUc : 0;
    if (uc > MAX_INP_ENTRY_BYTES) {
      diagnosticsTotal.oversizedInpSkipped += 1;
      console.warn(
        `[index] INPX: пропуск ${entry.path}: несжатый размер ${uc} B > лимит ${MAX_INP_ENTRY_BYTES} B`
      );
      appendIndexDiaryLine(`INPX пропуск большого .inp: ${archiveName} (${uc} B)`);
      logSystemEvent('warn', 'index', 'INPX archive skipped (oversized .inp)', {
        sourceId,
        path: entry.path,
        uncompressedBytes: uc,
        limit: MAX_INP_ENTRY_BYTES
      });
      /* Отпечаток не запоминаем: иначе после поднятия лимита (обновление) .inp считался бы
         неизменённым и так и не попал бы в индекс. */
      oversizedInpPaths.add(entry.path);
      indexState.processedArchives += 1;
      continue;
    }
    const bufferMs = Math.min(600_000, 90_000 + Math.floor(uc / 30_000));
    let buffer;
    try {
      buffer = await promiseWithTimeout(entry.buffer(), bufferMs, `INPX buffer ${archiveName}`);
    } catch (err) {
      diagnosticsTotal.readErrors += 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[index] INPX: чтение ${entry.path} (${archiveName}): ${msg}`);
      appendIndexDiaryLine(`INPX ОШИБКА чтения .inp: ${archiveName} — ${msg}`);
      indexState.processedArchives += 1;
      continue;
    }
    await yieldEventLoop();
    await checkIndexControlPoint();
    const hasUtf8Bom = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
    const content = hasUtf8Bom ? buffer.toString('utf8', 3) : iconv.decode(buffer, TEXT_ENCODING);
    const approxMiB = (buffer.length / (1024 * 1024)).toFixed(2);
    console.log(`[index] INPX: ${archiveName} декодирован ~${approxMiB} MiB — потоковый разбор строк (без split на весь файл)`);
    {
      const heapMb = Math.round(process.memoryUsage().heapUsed / (1024 * 1024));
      const bufMb = Math.round(buffer.length / (1024 * 1024));
      if (bufMb > 10) {
        console.log(`[index] .inp декодирован: ~${bufMb} МБ, heap: ${heapMb} МБ`);
      }
      if (heapMb > HEAP_WARNING_THRESHOLD_MB) {
        const warnMsg = `Высокое потребление памяти при парсинге INPX: heap ${heapMb} МБ (порог ${HEAP_WARNING_THRESHOLD_MB} МБ)`;
        console.warn(`[index] ${warnMsg}`);
        logSystemEvent('warn', 'index', warnMsg, {
          heapMb,
          thresholdMb: HEAP_WARNING_THRESHOLD_MB,
          archive: archiveName,
          suggestion: 'Consider increasing Node.js --max-old-space-size for large libraries'
        });
      }
    }
    await yieldEventLoop();

    /** Обновлять подпись в UI чаще, чем раз в 120 чанков — иначе на одном толстом .inp кажется, что индексация «застыла» на середине. */
    const UI_LINE_PROGRESS_EVERY = 20;
    const archiveDiagnostics = createIndexDiagnostics();
    let chunkSeq = 0;
    let lineCount = 0;
    let batch = [];
    let warnedLongLine = false;
    const flush = () => {
      if (!batch.length) return;
      const nextChunk = chunkSeq + 1;
      const shouldDiaryLogChunk = nextChunk === 1 || (nextChunk % DIARY_CHUNK_LOG_EVERY === 0);
      if (shouldDiaryLogChunk) {
        appendIndexDiaryLine(
          `INPX чанк ${nextChunk} → ${archiveName}: вставка ${batch.length} строк, ~строка файла ${lineCount}, в БД до чанка ~${indexState.importedBooks} книг`
        );
      }
      const t0 = Date.now();
      try {
        processChunk(batch, archiveName, archiveDiagnostics);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendIndexDiaryLine(`INPX ОШИБКА чанк ${nextChunk} ${archiveName}: ${msg}`);
        throw err;
      }
      const ms = Date.now() - t0;
      if (shouldDiaryLogChunk || ms > 30_000) {
        appendIndexDiaryLine(
          `INPX чанк ${nextChunk} ✓ ${archiveName}: ${ms} ms, книг после ~${indexState.importedBooks}`
        );
      }
      if (ms > 45_000) {
        console.warn(
          `[index] INPX: медленный чанк ${nextChunk} (${archiveName}): ${ms} ms — при большой библиотеке это нормально, не обрывайте процесс`
        );
      }
      batch = [];
      chunkSeq = nextChunk;
    };

    for (const line of iterateInpTextLines(content)) {
      lineCount += 1;
      if (lineCount % 25_000 === 0) {
        await yieldEventLoop();
        await checkIndexControlPoint();
        if (chunkSeq % DIARY_CHUNK_LOG_EVERY === 0) {
          appendIndexDiaryLine(
            `INPX разбор строк ~${lineCount} (${archiveName}, чанков БД ${chunkSeq})`
          );
        }
      }
      if (line.length > MAX_INPX_LINE_CHARS) {
        archiveDiagnostics.longLineSkipped += 1;
        if (!warnedLongLine) {
          console.warn(
            `[index] INPX: ${archiveName}: пропуск строк длиннее ${MAX_INPX_LINE_CHARS} симв.`
          );
          warnedLongLine = true;
        }
        continue;
      }
      batch.push(line);
      if (batch.length >= importChunkSize) {
        flush();
        if (chunkSeq % UI_LINE_PROGRESS_EVERY === 0) {
          indexState.currentArchive = `${archiveName} … импорт ~${lineCount} строк (чанк ${chunkSeq}, архив ${ei + 1}/${entriesToProcess.length})`;
        }
        if (chunkSeq % 120 === 0) {
          console.log(`[index] INPX: ${archiveName} … ~${lineCount} строк (чанк импорта ${chunkSeq})`);
        }
        await yieldEventLoop();
        await checkIndexControlPoint();
      }
    }
    flush();
    addIndexDiagnostics(diagnosticsTotal, archiveDiagnostics);
    if (reconcileArchiveOrphans(archiveName, archiveSeenIds) > 0) unsettledInpPaths.add(entry.path);
    indexState.currentArchive = `${archiveName} … готово ${lineCount} строк (${chunkSeq} чанков)`;
    console.log(`[index] INPX: ${archiveName} готово: ${lineCount} строк, чанков импорта ${chunkSeq}`);
    console.log(`[index] INPX diagnostics ${archiveName}: ${JSON.stringify(archiveDiagnostics)}`);
    appendIndexDiaryLine(`INPX диагностика ${archiveName}: ${JSON.stringify(archiveDiagnostics)}`);
    await yieldEventLoop();
    await checkIndexControlPoint();
    if (incrementalRereadBookIds.size) {
      invalidateCoverThumbCachesMany([...incrementalRereadBookIds], { clearGlobalDiskDir: false });
      incrementalRereadBookIds.clear();
    }

    newSizes[entry.path] = inpEntryFingerprint(entry);
    if (incremental) {
      persistIncrementalSizes();
    }
    indexState.processedArchives += 1;
    authorIdCache.clear();
    seriesIdCache.clear();
    genreIdCache.clear();
  }

  if (incremental) {
    await purgePendingOrphans(diagnosticsTotal);
    unsettledInpPaths.clear();
  }

  logSystemEvent('info', 'index', 'INPX import pass completed', {
    sourceId,
    archivesProcessed: entriesToProcess.length,
    skippedUnchanged: skippedCount,
    importedBooks: indexState.importedBooks,
    incremental,
    diagnostics: diagnosticsTotal
  });
  console.log(`[index] INPX diagnostics total: ${JSON.stringify(diagnosticsTotal)}`);
  appendIndexDiaryLine(`INPX диагностика итог: ${JSON.stringify(diagnosticsTotal)}`);

  try {
    const archiveCheck = checkInpxArchivesOnDisk(archiveRoot, inpEntries);
    if (archiveCheck.checked > 0 && archiveCheck.missing > 0) {
      diagnosticsTotal.missingArchiveSamples = archiveCheck.missing;
      const none = archiveCheck.missing === archiveCheck.checked;
      const text = none
        ? `INPX: ни один из ${archiveCheck.checked} проверенных архивов не найден в ${archiveRoot} — проверьте путь и монтирование диска (примеры: ${archiveCheck.missingNames.slice(0, 3).join(', ')})`
        : `INPX: ${archiveCheck.missing} из ${archiveCheck.checked} проверенных архивов отсутствуют в ${archiveRoot} (неполная коллекция — книги из них не скачать)`;
      console.warn(`[index] ${text}`);
      appendIndexDiaryLine(text);
      logSystemEvent(none ? 'warn' : 'info', 'index', 'INPX archives missing on disk', {
        sourceId,
        archiveRoot,
        total: archiveCheck.total,
        checked: archiveCheck.checked,
        missing: archiveCheck.missing,
        examples: archiveCheck.missingNames.slice(0, 5)
      });
    }
  } catch (err) {
    console.warn('[index] archive presence check failed:', err.message);
  }

  if (!incremental) {
    for (const entry of inpEntries) {
      if (!oversizedInpPaths.has(entry.path)) newSizes[entry.path] = inpEntryFingerprint(entry);
    }
  }

  setMeta(sizesKey, JSON.stringify(newSizes));

  if (sourceId) {
    const { refreshFlibustaSidecarForSource } = await import('./flibusta-sidecar.js');
    await refreshFlibustaSidecarForSource(sourceId, archiveRoot, {
      rebuildAuxiliary: !incremental,
      onProgress: (msg) => {
        indexState.currentArchive = msg;
      }
    });
  }

  indexState.currentArchive = '';
  if (incremental) {
    console.log(`Incremental index: processed ${entriesToProcess.length}, skipped ${skippedCount} unchanged archives, imported ${indexState.importedBooks} books`);
  }

  // Фоновое предизвлечение обложек/аннотаций для новых книг этого источника
  if (sourceId) {
    const { warmupBookDetailsCache } = await import('./folder-indexer.js');
    setImmediate(() => warmupBookDetailsCache(sourceId, { limit: 300 }));
  }

  repairBookJunctionLinks();

  // A favorite restored by name before indexing can be attached once its catalog row exists.
  resolvePendingFavorites();
  completedSuccessfully = true;
  return {
    imported: indexState.importedBooks,
    unchangedArchives: skippedCount,
    diagnostics: diagnosticsTotal
  };
  } finally {
    if (ftsBulkEntered && completedSuccessfully) {
      assignIndexStage('index.stage.ftsFull');
      indexState.phase = 'fts';
      indexState.phaseDone = 0;
      indexState.phaseTotal = 0;
      const ftsT0 = Date.now();
      console.log(
        '[index] FTS: полная пересборка полнотекстового индекса (books_fts) — при больших библиотеках может занять несколько минут…'
      );
      logSystemEvent('info', 'index', 'INPX FTS full rebuild started', { sourceId });
      try {
        await rebuildBooksFtsFromContent({
          onProgress: ({ done, total }) => {
            assignIndexStage('index.stage.ftsProgress', { done, total });
            indexState.phaseDone = done;
            indexState.phaseTotal = total;
          }
        });
        ensureBooksFtsTriggers();
        setMeta(BOOKS_FTS_DIRTY_META_KEY, '0');
        invalidateBooksFtsHealthCache();
        indexState.phase = '';
        indexState.phaseDone = 0;
        indexState.phaseTotal = 0;
        const ftsSec = ((Date.now() - ftsT0) / 1000).toFixed(1);
        console.log(`[index] FTS: готово за ${ftsSec} с`);
        logSystemEvent('info', 'index', 'INPX FTS full rebuild completed', { sourceId, seconds: Number(ftsSec) });
      } catch (err) {
        console.error('[index] FTS rebuild failed:', err.message);
        logSystemEvent('error', 'index', 'INPX FTS full rebuild failed', { sourceId, error: err.message });
        setMeta(BOOKS_FTS_DIRTY_META_KEY, '1');
        invalidateBooksFtsHealthCache();
      }
      clearIndexStageDisplay();
    } else if (ftsBulkEntered) {
      // Indexing was interrupted (cancelled / error). FTS is out of sync with books table.
      // We MUST rebuild FTS before restoring triggers, otherwise any DELETE/UPDATE on
      // books will fire FTS triggers against a stale FTS index → "database disk image is malformed".
      console.log('[index] FTS: rebuilding after interrupted indexing…');
      logSystemEvent('info', 'index', 'INPX FTS rebuild after interruption', { sourceId });
      try {
        await rebuildBooksFtsFromContent();
        console.log('[index] FTS: rebuild after interruption completed');
        ensureBooksFtsTriggers();
        setMeta(BOOKS_FTS_DIRTY_META_KEY, '0');
        invalidateBooksFtsHealthCache();
      } catch (ftsErr) {
        console.error('[index] FTS rebuild after interruption failed:', ftsErr.message);
        // Leave triggers dropped and dirty flag set — boot will rebuild
        setMeta(BOOKS_FTS_DIRTY_META_KEY, '1');
        invalidateBooksFtsHealthCache();
      }
    }
    if (ftsBulkEntered) {
      indexState.phase = 'indexes';
      indexState.phaseDone = 0;
      indexState.phaseTotal = 0;
      assignIndexStage('index.stage.dbRestore');
      await ensureBulkImportIndexesAsync({
        onProgress: ({ done, total, name, phase }) => {
          assignIndexStage('index.stage.dbIndexesLine', {
            done,
            total,
            labelKey: getBulkIndexLabelKey(name),
            phaseKey: phase === 'building' ? 'index.stage.dbPhaseBuilding' : 'index.stage.dbPhaseDone'
          });
          indexState.phaseDone = done;
          indexState.phaseTotal = total;
          writeClusterIndexProgress();
        }
      });
      indexState.phase = '';
      indexState.phaseDone = 0;
      indexState.phaseTotal = 0;
      assignIndexStage('index.stage.catalogShort');
      writeClusterIndexProgress();
    }
    if (fastSqliteEntered) {
      endFastSqliteImport();
    }
    try {
      db.exec('DROP TABLE IF EXISTS _prev_created_at');
    } catch { /* ignore */ }
    endExclusiveOperation('indexing');
  }
}

const SORT_NATURAL_DIR = {
  recent: 'DESC',
  title: 'ASC',
  author: 'ASC',
  series: 'ASC',
  rating: 'DESC',
  date: 'DESC',
  count: 'DESC',
  name: 'ASC'
};

function applyOrder(sql, order) {
  if (order !== 'asc' && order !== 'desc') return sql;
  const firstMatch = sql.match(/\b(ASC|DESC)\b/);
  const natural = firstMatch ? firstMatch[1] : 'ASC';
  if (natural === order.toUpperCase()) return sql;
  // Инвертируем первое вхождение ASC/DESC (основное поле сортировки)
  return sql.replace(/\bASC\b/, '#ASC#').replace(/\bDESC\b/, '#DESC#')
    .replace('#ASC#', 'DESC').replace('#DESC#', 'ASC');
}

function resolveSort(sort, order = '') {
  const sortMap = {
    recent: 'COALESCE(NULLIF(date, \'\'), imported_at) DESC, imported_at DESC, id DESC',
    title: 'title_sort ASC, title COLLATE NOCASE ASC, id DESC',
    author: 'author_sort ASC, title_sort ASC, id DESC',
    /* без CAST: series_index — числовой INTEGER-столбец, а CAST ломает idx_books_series_full (полная сортировка) */
    series: 'series_sort ASC, series_index ASC, title_sort ASC, id DESC',
    rating: 'lib_rate DESC, title_sort ASC, id DESC'
  };
  return applyOrder(sortMap[sort] || sortMap.title, order);
}

function resolveBookAliasSort(sort, alias = 'b', order = '') {
  const sortMap = {
    recent: `COALESCE(NULLIF(${alias}.date, ''), ${alias}.imported_at) DESC, ${alias}.imported_at DESC, ${alias}.id DESC`,
    title: `${alias}.title_sort ASC, ${alias}.title COLLATE NOCASE ASC, ${alias}.id DESC`,
    author: `${alias}.author_sort ASC, ${alias}.title_sort ASC, ${alias}.id DESC`,
    series: `${alias}.series_sort ASC, ${alias}.series_index ASC, ${alias}.title_sort ASC, ${alias}.id DESC`,
    rating: `${alias}.lib_rate DESC, ${alias}.title_sort ASC, ${alias}.id DESC`
  };
  return applyOrder(sortMap[sort] || sortMap.title, order);
}

// INPX «0» в номере серии означает «без номера» — не показываем «#0».
function normalizeSeriesNo(value) {
  const s = String(value ?? '').trim();
  return s === '' || /^0+(\.0+)?$/.test(s) ? '' : s;
}

function mapBookListRow(row) {
  const downloadFormats = getAvailableDownloadFormats(row).map((format) => ({
    format,
    label: FORMAT_LABELS[format] || format.toUpperCase()
  }));
  return {
    ...row,
    deleted: Number(row.deleted) ? 1 : 0,
    seriesNo: normalizeSeriesNo(row.seriesNo),
    genresList: splitFacetValues(row.genres),
    genresDisplayList: formatGenreList(row.genres),
    genresDisplayListEn: formatGenreListEn(row.genres),
    authorsList: splitAuthorValues(row.authors),
    downloadFormats
  };
}

/* Also the batch point for per-book extras every list needs: cover tones (additive `coverColor` /
   `coverLqip`, src/services/cover-tones.js) ride the same call. */
function attachSeriesListsToBooks(books) {
  if (!books || books.length === 0) return;
  attachCoverTones(books);
  const placeholders = books.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT bs.book_id AS bookId, sc.name, COALESCE(sc.display_name, sc.name) AS displayName, bs.series_no AS seriesNo
    FROM book_series bs
    JOIN series_catalog sc ON sc.id = bs.series_id
    WHERE bs.book_id IN (${placeholders})
    ORDER BY sc.sort_name ASC
  `).all(...books.map((b) => b.id));
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.bookId)) map.set(r.bookId, []);
    map.get(r.bookId).push({ name: r.name, displayName: r.displayName, seriesNo: normalizeSeriesNo(r.seriesNo) });
  }
  const sameSeries = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  for (const b of books) {
    b.seriesList = map.get(b.id) || [];
    // books.series и series_catalog могут расходиться регистром/пробелами — иначе серия дублируется в UI.
    if (b.series && !b.seriesList.some((s) => sameSeries(s.name, b.series) || sameSeries(s.displayName, b.series))) {
      b.seriesList.push({ name: b.series, displayName: b.series, seriesNo: normalizeSeriesNo(b.seriesNo) });
    }
    if (!b.series && b.seriesList.length > 0) {
      b.series = b.seriesList[0].name;
      b.seriesNo = b.seriesList[0].seriesNo;
    }
  }
}

/* Search, FTS, browse, did-you-mean & prewarm engine moved to src/inpx-search.js. */
const _searchStore = createInpxSearchStore({
  getBooksByIds,
  applyOrder,
  resolveSort,
  resolveBookAliasSort,
  mapBookListRow,
  attachSeriesListsToBooks,
  findAuthorNamesForBookSearch,
  findAuthorsBySurnameToken,
  resolveAuthorSeriesQuerySplits,
  langFilterIsBroad: (...args) => langFilterIsBroad(...args),
  listAuthors: (...args) => listAuthors(...args),
  listSeries: (...args) => listSeries(...args),
  listGenres: (...args) => listGenres(...args),
  listLanguages: (...args) => listLanguages(...args),
  getExcludedGenreSet: (...args) => getExcludedGenreSet(...args),
  getRuntimeQueryCacheGeneration,
  warmFollowingWindow: (...args) => warmFollowingWindow(...args)
});

const {
  buildCatalogSearchSql,
  buildBooksFtsMatchQuery,
  loadActiveBooksByIds,
  logSlowSearchSteps,
  enabledSourcesHaveMixedSidecarFlag
} = _searchStore;

export const {
  getDistinctLanguages,
  getDistinctFormats,
  searchBooks,
  searchBooksAsync,
  rebuildTitleTokenDictionary,
  findDidYouMeanSuggestions,
  listSearchGenresAsync,
  listSearchGenres,
  searchOverview,
  buildSearchRecoveryHints,
  warmBrowsePage,
  registerBrowsePrewarmHook,
  prewarmBrowseTotals,
  warmBrowseTotal,
  searchCatalog,
  searchCatalogAsync,
  invalidateBrowseTotalMemoForUser
} = _searchStore;

let _stmtGetBookById = null;

/** Заменяет replacement character (вставленный HTML-парсером вместо null byte)
    обратно на оригинальный null byte, чтобы поиск по ID работал корректно. */
export function normalizeBookId(id) {
  return String(id || '').replace(/\uFFFD/g, '\0');
}

export function getBookById(id) {
  const normalizedId = normalizeBookId(id);
  _stmtGetBookById ??= db.prepare(`
    SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.file_name AS fileName,
           b.archive_name AS archiveName, b.size, b.lib_id AS libId, b.ext, b.date, b.lang, b.keywords,
           b.lib_rate AS libRate, b.source_id AS sourceId, b.imported_at AS importedAt, b.deleted,
           COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta
    FROM active_books b
    LEFT JOIN sources s ON s.id = b.source_id
    WHERE b.id = ?
  `);
  const row = _stmtGetBookById.get(normalizedId);
  if (!row) return null;
  const sourceFlibusta = effectiveSourceFlibustaForBook(row);
  const book = mapBookListRow({ ...row, sourceFlibusta });
  attachSeriesListsToBooks([book]);
  return book;
}

/**
 * Batch lookup: returns a Map<id, book> for the given list of IDs.
 * Uses a single WHERE id IN (...) query instead of N separate queries.
 */
export function getBooksByIds(ids) {
  if (!ids || ids.length === 0) return new Map();
  // Bound both this IN clause and the subsequent series and cover lookups.
  const limit = 900;
  if (ids.length > limit) {
    const result = new Map();
    for (let i = 0; i < ids.length; i += limit) {
      for (const [id, book] of getBooksByIds(ids.slice(i, i + limit))) result.set(id, book);
    }
    return result;
  }
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.file_name AS fileName,
           b.archive_name AS archiveName, b.size, b.lib_id AS libId, b.ext, b.date, b.lang, b.keywords,
           b.lib_rate AS libRate, b.source_id AS sourceId, b.imported_at AS importedAt, b.deleted,
           COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta
    FROM active_books b
    LEFT JOIN sources s ON s.id = b.source_id
    WHERE b.id IN (${placeholders})
  `).all(...ids);
  const books = [];
  const result = new Map();
  for (const row of rows) {
    const sourceFlibusta = effectiveSourceFlibustaForBook(row);
    const book = mapBookListRow({ ...row, sourceFlibusta });
    books.push(book);
    result.set(row.id, book);
  }
  attachSeriesListsToBooks(books);
  return result;
}

/**
 * Обновление метаданных книги: title, authors, series, series_no,
 * genres, lang, date, keywords, lib_rate.
 * Пересчитывает sort/search поля, обновляет junction-таблицы и кеши.
 */
export function updateBookMetadata(bookId, { title, authors, series, seriesNo, genres = '', lang = '', date = '', keywords = '', libRate = '' }) {
  const existing = db.prepare('SELECT id FROM books WHERE id = ? AND deleted = 0').get(String(bookId));
  if (!existing) return false;

  const titleNorm = normalizeText(title || '');
  const authorsNorm = normalizeText(authors || '');
  const seriesNorm = normalizeText(series || '');
  const seriesNoNorm = String(seriesNo || '').trim();
  const genresNorm = normalizeText(genres || '');
  const langNorm = String(lang || '').trim().toLowerCase();
  const dateNorm = String(date || '').trim();
  const keywordsNorm = normalizeText(keywords || '');
  /*
   * Шкала рейтинга — 0..5 (см. CSS-классы .cover-rating-1..5, локаль
   * 'book.rating.invalid' и UX звёзд на обложке). Раньше клампилось до 10 —
   * это позволяло сохранить «6/7/8» через прямой POST, и обложка пыталась
   * нарисовать столько же звёздочек без CSS-класса.
   */
  const libRateNum = Math.max(0, Math.min(5, Math.round(Number(libRate) || 0)));

  const primaryAuthor = splitAuthorValues(authorsNorm)[0] || '';
  const titleSortVal = createSortKey(titleNorm);
  const authorSortVal = createSortKey(authorSortKey(primaryAuthor));
  const seriesSortVal = createSortKey(seriesNorm);
  const seriesIndexVal = normalizeSeriesIndex(seriesNoNorm);
  /* Mirror enrichBookRow's indexed search recipe: stems for titles/authors and raw+localized
     genre tokens. A plain sort key here made an edited book disappear from genre/stem search. */
  const titleSearchVal = appendStemmedSearchTokens(createSortKey(titleNorm));
  const authorsSearchVal = buildAuthorsSearchField(authorsNorm);
  const seriesSearchVal = createSortKey(seriesNorm);
  const genresSearchVal = splitFacetValues(genresNorm)
    .flatMap((item) => [item, formatGenreLabel(item)])
    .map((item) => createSortKey(item))
    .filter(Boolean)
    .filter((item, index, items) => items.indexOf(item) === index)
    .join(' | ');
  const keywordsSearchVal = createSortKey(keywordsNorm);

  const doUpdate = db.transaction(() => {
    const touchedAuthorRows = [];
    let touchedSeriesRow = null;
    // 1. Update books table
    db.prepare(`
      UPDATE books SET
        title = ?, authors = ?, series = ?, series_no = ?,
        genres = ?, lang = ?, date = ?, keywords = ?, lib_rate = ?,
        title_sort = ?, author_sort = ?, series_sort = ?, series_index = ?,
        title_search = ?, authors_search = ?, series_search = ?, genres_search = ?, keywords_search = ?
      WHERE id = ?
    `).run(
      titleNorm, authorsNorm, seriesNorm, seriesNoNorm,
      genresNorm, langNorm, dateNorm, keywordsNorm, libRateNum,
      titleSortVal, authorSortVal, seriesSortVal, seriesIndexVal,
      titleSearchVal, authorsSearchVal, seriesSearchVal, genresSearchVal, keywordsSearchVal,
      String(bookId)
    );

    /*
     * Ключ записей в authors/series_catalog/genres_catalog — это name.toLowerCase()
     * (как делает INPX-импорт, см. resolveAuthorId/resolveSeriesId/resolveGenreId).
     * Если здесь записать с оригинальным регистром — создастся ПАРАЛЛЕЛЬНАЯ
     * запись каталога, и книга после edit «исчезнет» со страницы автора/серии
     * (junction уйдёт к новой записи, а UI ходит к старой по lowercase-имени из URL).
     * Это и есть причина бага «после изменения рейтинга книга пропадает у автора».
     */

    // 2. Rebuild book_authors junction
    db.prepare('DELETE FROM book_authors WHERE book_id = ?').run(String(bookId));
    const authorTokens = splitAuthorValues(authorsNorm);
    const upsertAuthor = db.prepare(`
      INSERT INTO authors(name, display_name, sort_name, search_name)
      VALUES(?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        display_name = excluded.display_name,
        sort_name = excluded.sort_name,
        search_name = excluded.search_name
    `);
    const selectAuthorRow = db.prepare('SELECT id, name, display_name FROM authors WHERE name = ?');
    const linkBookAuthor = db.prepare('INSERT OR IGNORE INTO book_authors(book_id, author_id) VALUES(?, ?)');
    for (const token of authorTokens) {
      const key = token.toLowerCase();
      const displayName = authorDisplayName(token);
      const sortName = createSortKey(authorSortKey(token));
      const searchName = authorSearchName(token);
      upsertAuthor.run(key, displayName, sortName, searchName);
      const authorRow = selectAuthorRow.get(key);
      if (authorRow) {
        touchedAuthorRows.push(authorRow);
        linkBookAuthor.run(String(bookId), authorRow.id);
      }
    }

    // 3. Rebuild book_series junction
    db.prepare('DELETE FROM book_series WHERE book_id = ?').run(String(bookId));
    if (seriesNorm) {
      const seriesKey = seriesCatalogKey(seriesNorm);
      const displayName = seriesDisplayName(seriesNorm);
      const sortName = seriesSortName(seriesNorm);
      const searchName = seriesSearchName(seriesNorm);
      db.prepare(`
        INSERT INTO series_catalog(name, display_name, sort_name, search_name)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(name) DO NOTHING
      `).run(seriesKey, displayName, sortName, searchName);
      const seriesRow = db.prepare('SELECT id, name, display_name FROM series_catalog WHERE name = ?').get(seriesKey);
      if (seriesRow) {
        touchedSeriesRow = seriesRow;
        db.prepare('INSERT OR IGNORE INTO book_series(book_id, series_id, series_no) VALUES(?, ?, ?)').run(String(bookId), seriesRow.id, seriesNoNorm);
      }
    }

    // 4. Rebuild book_genres junction
    db.prepare('DELETE FROM book_genres WHERE book_id = ?').run(String(bookId));
    const genreTokens = splitFacetValues(genresNorm);
    const upsertGenre = db.prepare(`
      INSERT INTO genres_catalog(name, display_name, sort_name, search_name)
      VALUES(?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        display_name = excluded.display_name,
        sort_name = excluded.sort_name,
        search_name = excluded.search_name
    `);
    const selectGenreId = db.prepare('SELECT id FROM genres_catalog WHERE name = ?');
    const linkBookGenre = db.prepare('INSERT OR IGNORE INTO book_genres(book_id, genre_id) VALUES(?, ?)');
    for (const token of genreTokens) {
      const key = token.toLowerCase();
      const displayName = genreDisplayName(token);
      const sortName = genreSortName(token);
      const searchName = genreSearchName(token);
      upsertGenre.run(key, displayName, sortName, searchName);
      const genreRow = selectGenreId.get(key);
      if (genreRow) {
        linkBookGenre.run(String(bookId), genreRow.id);
      }
    }

    // 5. Invalidate book details cache
    db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(String(bookId));

    // 5. Update dedup projection
    const dedupKey = `${titleSortVal}|${authorSortVal}`;
    db.prepare(`
      INSERT INTO library_dedup_projection(dedup_key, book_id, title_sort, author_sort, series_sort, series_index, sort_date)
      VALUES(?, ?, ?, ?, ?, ?, (SELECT date FROM books WHERE id = ?))
      ON CONFLICT(dedup_key) DO UPDATE SET
        title_sort = excluded.title_sort,
        author_sort = excluded.author_sort,
        series_sort = excluded.series_sort,
        series_index = excluded.series_index,
        sort_date = excluded.sort_date
    `).run(dedupKey, String(bookId), titleSortVal, authorSortVal, seriesSortVal, seriesIndexVal, String(bookId));
    return { touchedAuthorRows, touchedSeriesRow };
  });

  const { touchedAuthorRows, touchedSeriesRow } = doUpdate();
  // A metadata edit may have just created the author / series row a pending favorite waits for.
  // Resolve only those touched catalog rows instead of scanning the whole catalog on every edit.
  resolvePendingFavoritesForAuthors(touchedAuthorRows);
  if (touchedSeriesRow) resolvePendingFavoritesForSeries([touchedSeriesRow]);
  /* Инвалидируем in-memory runtime-кеши (facetBooksCache, authorGroupedCache, etc.) —
     иначе админ после edit видит на странице автора/серии прежнюю выборку
     из кеша TTL=60s и думает, что edit ничего не изменил. clearPageDataCache()
     в route-обработчике сбрасывает только pageDataCache из services/cache.js,
     а runtime-кеши в этом модуле он не трогает. */
  clearRuntimeQueryCaches();
  invalidateAllRecommendations();
  refreshCatalogBookCounts().catch(err => console.error('[refreshCatalogBookCounts] after updateBookMetadata:', err));
  return true;
}

/* Duplicate detection & auto-clean live in src/inpx-duplicates.js */

export function getStats() {
  const cached = getLibraryStatsSnapshot();
  if (cached) return cached;
  return writeLibraryStatsSnapshot();
}

/* Catalog lists (authors/series/genres/languages) & typeahead suggestions moved to src/inpx-lists.js. */
const _listsStore = createInpxListsStore({
  applyOrder,
  buildCatalogSearchSql,
  findAuthorsMatchingInitialPattern,
  findAuthorsMatchingTokenSubset,
  paginateAuthorSearchMatches,
  resolveAuthorSeriesQuerySplits,
  collapsePreferredAuthorRows,
  buildBooksFtsMatchQuery,
  loadActiveBooksByIds,
  logSlowSearchSteps
});

const { langFilterIsBroad, languageBookTotal, getExcludedGenreSet } = _listsStore;
export const {
  listAuthors,
  listSeries,
  listGenresGrouped,
  listGenres,
  listGenresForLocale,
  listEntitiesByGenreAsync,
  listAuthorsByGenre,
  listSeriesByGenre,
  listEntitiesByLanguageAsync,
  listAuthorsByLanguage,
  listSeriesByLanguage,
  ensureLanguageTotals,
  listLanguages,
  getSuggestions
} = _listsStore;

/* Facet & author-grouped book queries moved to src/inpx-facets.js. */
const _facetsStore = createInpxFacetsStore({
  readTimedCache,
  writeTimedCache,
  applyOrder,
  resolveBookAliasSort,
  resolveSeriesCatalogName,
  resolveAuthorName,
  mapBookListRow,
  attachSeriesListsToBooks,
  BROWSE_FROM_PROJECTION,
  enabledSourcesHaveMixedSidecarFlag,
  languageBookTotal,
  searchCatalog,
  searchCatalogAsync,
  warmBrowseTotal
});

const { facetEntityBookCount } = _facetsStore;
export const {
  getBooksByFacetLight,
  getBooksByFacet,
  getFacetPageAsync,
  getBooksByFacetCoalesced,
  getAuthorBooksGrouped,
  getAuthorBooksGroupedCoalesced,
  getAuthorFlibustaSourceId,
  getAllBookIdsByFacet,
  getFacetSummary
} = _facetsStore;

/* Recent arrivals, sections & library views moved to src/inpx-library-views.js. */
const _libraryViewsStore = createInpxLibraryViewsStore({
  applyOrder,
  resolveBookAliasSort,
  mapBookListRow,
  attachSeriesListsToBooks,
  getExcludedGenreSet,
  getFollowingNewBooks: (...args) => getFollowingNewBooks(...args),
  withKosyncReadProgress: (...args) => withKosyncReadProgress(...args)
});

const { resolveRecentCatalogCutoff, attachCachedAnnotationsToBooks } = _libraryViewsStore;
export { attachCachedAnnotationsToBooks };
export const {
  getRecentArrivals,
  listRecentSectionGenres,
  listGenresForBookIds,
  getLibrarySections,
  hasContinueBooks,
  getLibraryView,
  clearRecentCutoffMemo
} = _libraryViewsStore;

/* «Новое у любимых» (favorite authors / series) moved to src/inpx-following.js. */
const _followingStore = createInpxFollowingStore({
  resolveRecentCatalogCutoff,
  mapBookListRow,
  attachSeriesListsToBooks,
  attachCachedAnnotationsToBooks
});

export const {
  followingCutoffDate,
  warmFollowingWindow,
  getFollowingNewBooks,
  getFollowingNewCount,
  markFollowingSeen,
  invalidateFollowingBadge
} = _followingStore;

/* Recent arrivals & library views moved to src/inpx-library-views.js. */

/* OPDS prefix/alpha-index/search/author/series queries moved to src/inpx-opds.js. */
const _opdsStore = createInpxOpdsStore({
  preferredAuthorRowSql,
  authorAliasMatchSql,
  attachSeriesListsToBooks,
  listAuthors,
  resolveSeriesCatalogName,
  facetEntityBookCount,
  getRuntimeQueryCacheGeneration
});

export const {
  opdsQuery,
  getAlphaIndex,
  warmOpdsTitleQuery,
  warmOpdsQuery,
  opdsSearchAuthors,
  getAuthorBooksOpds,
  getAuthorSeriesBooksOpds,
  countAuthorSeriesBooksOpds,
  countSeriesBooksOpds,
  getAuthorSeriesGroupsOpds,
  getAuthorStandaloneBooksOpds,
  seriesCatalogBookCount,
  authorAliasBookCount,
  getGenreGroupBookCountsAsync,
  getSeriesBooksOpds
} = _opdsStore;

import { createInpxPersonalStore } from './inpx-personal.js';

const _personalStore = createInpxPersonalStore({
  mapBookListRow,
  resolveAuthorName,
  resolveSeriesCatalogName,
  normalizeSeriesNo,
  getRuntimeQueryCacheGeneration,
  readTimedCache,
  writeTimedCache,
  FACET_SUMMARY_CACHE_TTL_MS,
  getSeriesCatalogDisplayName,
  getAllBookIdsByFacet,
  getBookById
});

const { withKosyncReadProgress } = _personalStore;

export const {
  recordReadingHistory,
  getReadingHistory,
  recordKosyncReading,
  toggleFavoriteAuthor,
  toggleFavoriteSeries,
  getFavoriteAuthors,
  getFavoriteSeries,
  getFavoriteAuthorsLight,
  getFavoriteSeriesLight,
  isFavoriteAuthor,
  setNotRecommendedAuthor,
  isNotRecommendedAuthor,
  getNotRecommendedAuthors,
  authorMatchKey,
  isFavoriteSeries,
  getBookmarksCount,
  getBookmarksPage,
  getBookmarks,
  isBookmarked,
  isBookRead,
  isSeriesFullyRead,
  getSeriesReadingProgress,
  toggleSeriesWantToRead,
  markSeriesReadUpTo,
  getSeriesInfo, getSeriesDescription, saveSeriesDescription,
  getSeriesReadCounts,
  removeReadBooksForSeries,
  toggleBookmark,
  getInProgressBookMap,
  getBookInProgressPercent,
  isWantToRead,
  toggleWantToRead,
  removeWantToRead,
  addBookmarksIfMissing,
  toggleReadBook,
  removeReadBookIfPresent,
  addReadBooksIfMissing,
  getReadBooksPage,
  getReadBooks,
  getReadBookIds
} = _personalStore;

/* Typeahead suggestions moved to src/inpx-lists.js. */
