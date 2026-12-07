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
  scheduleBootFtsRecoveryIfNeeded,
  catalogNameTokensReady,
  catalogLangCountsReady,
  CATALOG_LANG_KIND,
} from './db.js';
import { languageFilterClause, resolveContentLangFilter } from './user-content-langs.js';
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
/**
 * A healthy FTS miss is authoritative. Falling through to a multi-column LIKE
 * scan on 500k+ books blocks the Node event loop for several seconds. Keep the
 * legacy behaviour available only as an explicit emergency compatibility flag.
 */
const BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK = process.env.BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK === '1';
/**
 * Book LIKE fallback (`*contains`, dirty FTS) never scans the whole catalog in one
 * statement: `books` is read in rowid chunks until this budget is spent (a rare
 * needle on 700k books was a 21 s event-loop stall). Word-prefix hits still come
 * from FTS and the author index, so the budget only limits mid-word matches.
 */
function searchLikeScanBudgetMs() {
  const raw = process.env.SEARCH_LIKE_SCAN_BUDGET_MS;
  return raw == null || raw === '' ? 300 : Math.max(0, Number(raw) || 0);
}
const SEARCH_LIKE_SCAN_CHUNK = 20_000;
/**
 * Legacy empty-result recovery re-runs corrected book search plus author/series
 * scans synchronously. The search overview already supplies those section
 * totals, so keep that expensive duplicate work opt-in on large NAS catalogs.
 */
const SEARCH_SYNC_EMPTY_RECOVERY = process.env.SEARCH_SYNC_EMPTY_RECOVERY === '1';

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
  _browseTotalMemo.clear();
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
  _browseTotalMemo.clear();
  _browsePageMemo.clear();
  scheduleBrowsePrewarm();
  _opdsStore.clearCaches();
  _followingStore.clearCaches(); // stale window: served once more, rebuilt on the query worker
  _facetsStore.clearCaches();
  clearArchiveStemLookupCache();
  _duplicatesStore.clearCache();
  _distinctLangsCache = null;
  _distinctFormatsCache = null;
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
  runtimeQueryCacheGeneration += 1;
  _facetsStore.clearDuplicateCaches();
  _duplicatesStore.clearCache();
  _browseTotalMemo.clear();
  _listsStore.clearAuthorsTotalMemo();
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

function buildScopedBookId({ rawId, sourceId = null, archiveName = '', fileName = '', ext = '' }) {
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
  rebuildTitleTokenDictionary,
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
  if (isIndexLockStale(hb, getMeta('index_pid'))) {
    clearClusterIndexState();
    return false;
  }
  return true;
}

function startClusterIndexHeartbeat() {
  if (_indexHeartbeatTimer) {
    clearInterval(_indexHeartbeatTimer);
    _indexHeartbeatTimer = null;
  }
  _indexHeartbeatTimer = setInterval(() => {
    try {
      setMeta('index_heartbeat', new Date().toISOString());
      writeClusterIndexProgress();
    } catch {}
  }, INDEX_HEARTBEAT_INTERVAL_MS);
  if (typeof _indexHeartbeatTimer.unref === 'function') _indexHeartbeatTimer.unref();
}

/** Атомарно захватить cluster-lock индексации (meta-таблица). */
function tryClaimClusterIndexLock() {
  const now = new Date().toISOString();
  const myPid = String(process.pid);
  const claimed = db.transaction(() => {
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
  })();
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
    writeClusterIndexProgress();
    setMeta('index_active', '');
    setMeta('index_pid', '');
    setMeta('index_heartbeat', '');
    setMeta('index_pause_requested', '');
    setMeta('index_cancel_requested', '');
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
  const indexedAt = getMeta('indexed_at');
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
  if (source.type === 'inpx') return path.dirname(source.path);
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
  if (!incremental) {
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
  const linkSeries = db.prepare('INSERT OR IGNORE INTO book_series(book_id, series_id, series_no) VALUES(?, ?, ?)');
  const linkGenre = db.prepare('INSERT OR IGNORE INTO book_genres(book_id, genre_id) VALUES(?, ?)');
  const unlinkAuthors = db.prepare('DELETE FROM book_authors WHERE book_id = ?');
  const unlinkSeries = db.prepare('DELETE FROM book_series WHERE book_id = ?');
  const unlinkGenres = db.prepare('DELETE FROM book_genres WHERE book_id = ?');
  const deleteBookDetailsCache = db.prepare('DELETE FROM book_details_cache WHERE book_id = ?');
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
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (
      @id, @title, @authors, @genres, @series, @seriesNo, @titleSort, @authorSort,
      @seriesSort, @seriesIndex, @titleSearch, @authorsSearch, @seriesSearch,
      @genresSearch, @keywordsSearch, @fileName, @archiveName, @size, @libId, @deleted,
      @ext, @date, @lang, @keywords, @libRate, @sourceId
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
      // Авторы/жанры при инкременте пересобираем при первом появлении book_id в .inp.
      // Серии не сбрасываем: несколько серий на одну книгу — через повторные строки INP
      // с тем же lib_id и разным SERIES (авторская + издательская и т.п.).
      if (incremental && firstInArchive) {
        unlinkAuthors.run(resolved.id);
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
    const content = iconv.decode(buffer, TEXT_ENCODING);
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

function matchesBookSearchField(book, field, query) {
  const fieldMap = {
    title: {
      raw: book.title,
      normalized: book.titleSearch || normalizeText(book.title),
      sortKey: book.titleSearch || createSortKey(book.title)
    },
    authors: {
      raw: book.authors,
      normalized: book.authorsSearch || normalizeText(book.authors),
      sortKey: book.authorsSearch || createSortKey(book.authors)
    },
    series: {
      raw: book.series,
      normalized: book.seriesSearch || normalizeText(book.series),
      sortKey: book.seriesSearch || createSortKey(book.series)
    },
    genres: {
      raw: book.genres,
      normalized: book.genresSearch || normalizeText(book.genres),
      sortKey: book.genresSearch || createSortKey(book.genres)
    },
    keywords: {
      raw: book.keywords,
      normalized: book.keywordsSearch || normalizeText(book.keywords),
      sortKey: book.keywordsSearch || createSortKey(book.keywords)
    }
  };

  if (field === 'all') {
    return Object.keys(fieldMap).some((key) => matchesBookSearchField(book, key, query));
  }

  const descriptor = fieldMap[field];
  if (!descriptor) {
    return false;
  }

  return matchesSearchValue(descriptor.raw, query, {
    normalizedValue: String(descriptor.normalized || '').toLowerCase(),
    sortKey: String(descriptor.sortKey || '')
  });
}

function buildBookSearchSql(field, query) {
  const parsed = parseSearchOperator(query);
  if (parsed.operator === 'empty' || parsed.operator === '~') {
    return null;
  }
  if (field === 'authors' && findAuthorNamesForBookSearch(parsed.value || query).length) {
    return null;
  }

  const needleNormalized = normalizeYo(normalizeText(parsed.value)).toLowerCase();
  const needleSortKey = createSortKey(parsed.value);
  const tokenSource = parsed.operator === '='
    ? [needleNormalized || needleSortKey]
    : createSortKey(parsed.value).split(/\s+/).filter(Boolean);
  const rawTokens = tokenSource.filter(Boolean);
  /* Drop stopwords / 1–2 letter tokens from multi-word LIKE AND (keeps phrase via full needle ranks). */
  const tokens = parsed.operator === '=' || rawTokens.length <= 1
    ? rawTokens
    : filterSearchContentTokens(rawTokens);
  if (!needleNormalized && !needleSortKey && !tokens.length) {
    return null;
  }

  const columnMap = {
    title: ['title_search'],
    authors: ['authors_search'],
    series: ['series_search'],
    genres: ['genres_search'],
    keywords: ['keywords_search'],
    all: ['title_search', 'authors_search', 'series_search', 'genres_search', 'keywords_search']
  };

  const columns = columnMap[field];
  if (!columns?.length) {
    return null;
  }

  const values = parsed.operator === '='
    ? [needleNormalized, needleSortKey].filter(Boolean)
    : tokens;
  if (!values.length) {
    return null;
  }

  const makeClause = (column, value) => {
    if (parsed.operator === '=') {
      return { sql: `LOWER(COALESCE(${column}, '')) = ?`, param: value };
    }

    /* No LOWER() around LIKE: built-in lower() folds only ASCII, exactly like LIKE itself,
       and doubled the cost of every scanned row. */
    if (parsed.operator === '*') {
      return { sql: `COALESCE(${column}, '') LIKE ?`, param: `%${value}%` };
    }

    /*
     * Default = prefix for a single token (index-friendly, matches OPDS help).
     * Multi-token queries must use contains: prefix-per-token cannot match
     * mid-title words ("Пешком над облаками" → "над%" never hits title_search),
     * and that breaks the FTS-empty → LIKE fallback path.
     */
    const param = tokens.length === 1 ? `${value}%` : `%${value}%`;
    return { sql: `COALESCE(${column}, '') LIKE ?`, param };
  };

  const tokenClauses = [];
  const params = [];
  for (const value of values) {
    const clauses = [];
    for (const column of columns) {
      const clause = makeClause(column, value);
      clauses.push(clause.sql);
      params.push(clause.param);
    }
    tokenClauses.push(clauses.map((clause) => `(${clause})`).join(' OR '));
  }

  return {
    where: tokenClauses.map((clause) => `(${clause})`).join(' AND '),
    params,
    tokens: values,
    columns
  };
}

/**
 * Candidate book ids for the LIKE fallback, without one statement over every book:
 * - `*` with a healthy FTS: word-prefix MATCH (`"tok"*`) finds the common case («*Tolkien»)
 *   through the index; the caller's LIKE re-check keeps the contains semantics;
 * - author matches through `authors` → `book_authors` (indexed);
 * - `books` in rowid chunks with the LIKE predicate until `SEARCH_LIKE_SCAN_BUDGET_MS`
 *   is spent or `cap` ids are found (mid-word matches; FTS-unusable fallback).
 * Callers must still apply the search / filter WHERE to these ids (deleted, languages…).
 * @returns {{ ids: string[], capped: boolean, partial: boolean }}
 */
function collectLikeFallbackBookIds({ sqlSearch, authorMatch, operator, cap = 10_001 }) {
  const ids = new Set();
  const addRows = (rows) => {
    for (const row of rows) {
      ids.add(row.id);
      if (ids.size >= cap) return false;
    }
    return true;
  };

  if (operator === '*' && sqlSearch?.tokens?.length && isBooksFtsUsable()) {
    const ftsColumns = sqlSearch.columns.length === 1 ? sqlSearch.columns[0] : '';
    const match = sqlSearch.tokens
      .map((token) => escapeFts5Token(token))
      .filter(Boolean)
      .map((token) => (ftsColumns ? `${ftsColumns}:"${token}"*` : `"${token}"*`))
      .join(' AND ');
    if (match) {
      try {
        addRows(db.prepare('SELECT id FROM books_fts WHERE books_fts MATCH ? LIMIT ?').all(match, cap));
      } catch {
        /* bad MATCH syntax — the scan below still runs */
      }
    }
  }
  if (ids.size < cap && authorMatch?.candidateSql) {
    addRows(db.prepare(`${authorMatch.candidateSql} LIMIT ?`).all(...authorMatch.params, cap - ids.size));
  }

  let partial = false;
  if (ids.size < cap && sqlSearch) {
    const maxRowid = Number(db.prepare('SELECT MAX(rowid) AS m FROM books').get()?.m) || 0;
    const scan = db.prepare(`
      SELECT id FROM books
      WHERE rowid > ? AND rowid <= ? AND (${sqlSearch.where})
      LIMIT ?
    `);
    const deadline = Date.now() + searchLikeScanBudgetMs();
    for (let from = 0; from < maxRowid; from += SEARCH_LIKE_SCAN_CHUNK) {
      if (Date.now() >= deadline) {
        partial = true;
        break;
      }
      const rows = scan.all(from, from + SEARCH_LIKE_SCAN_CHUNK, ...sqlSearch.params, cap - ids.size);
      if (!addRows(rows)) break;
    }
  }

  return { ids: [...ids], capped: ids.size >= cap, partial };
}

/* Catalog SQL filter builders live in src/inpx-filters.js */

const DISTINCT_CACHE_TTL = 60_000; // 60 seconds
const DISTINCT_LANGS_META = 'catalog_distinct_langs';
const DISTINCT_EXTS_META = 'catalog_distinct_exts';

function readDistinctMeta(key) {
  const raw = getMeta(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

let _stmtDistinctLangs = null;
let _distinctLangsCache = null;
let _distinctLangsCacheTime = 0;

export function getDistinctLanguages() {
  const now = Date.now();
  if (_distinctLangsCache && now - _distinctLangsCacheTime < DISTINCT_CACHE_TTL) {
    return _distinctLangsCache;
  }
  const persisted = readDistinctMeta(DISTINCT_LANGS_META);
  if (persisted) {
    _distinctLangsCache = persisted;
    _distinctLangsCacheTime = now;
    return persisted;
  }
  /* Без deleted = 0 планировщик берёт idx_books_lang. Фильтр по deleted
     заставлял читать всю таблицу books (~5–7 с на NAS при холодном кэше). */
  _stmtDistinctLangs ??= db.prepare(`SELECT DISTINCT lang FROM books WHERE lang != '' ORDER BY lang`);
  const langs = _stmtDistinctLangs.all().map((row) => row.lang);
  setMeta(DISTINCT_LANGS_META, JSON.stringify(langs));
  _distinctLangsCache = langs;
  _distinctLangsCacheTime = now;
  return langs;
}

let _stmtDistinctFormats = null;
let _distinctFormatsCache = null;
let _distinctFormatsCacheTime = 0;

export function getDistinctFormats() {
  const now = Date.now();
  if (_distinctFormatsCache && now - _distinctFormatsCacheTime < DISTINCT_CACHE_TTL) {
    return _distinctFormatsCache;
  }
  const persisted = readDistinctMeta(DISTINCT_EXTS_META);
  if (persisted) {
    _distinctFormatsCache = persisted;
    _distinctFormatsCacheTime = now;
    return persisted;
  }
  _stmtDistinctFormats ??= db.prepare(`SELECT DISTINCT ext FROM books WHERE ext != '' ORDER BY ext`);
  const exts = _stmtDistinctFormats.all().map((row) => row.ext);
  setMeta(DISTINCT_EXTS_META, JSON.stringify(exts));
  _distinctFormatsCache = exts;
  _distinctFormatsCacheTime = now;
  return exts;
}

function buildAuthorWhereForBooks(query) {
  const parsed = parseSearchOperator(query);
  const queryValue = parsed.value || query;
  const matchedNames = findAuthorNamesForBookSearch(queryValue);
  if (matchedNames.length) {
    return buildAuthorWhereFromMatchedNames(matchedNames);
  }

  const needleKey = createSortKey(queryValue);
  const tokens = needleKey.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;

  const params = [];
  let authorCond;
  const surnameExpr = `SUBSTR(COALESCE(a2.sort_name, ''), 1, INSTR(COALESCE(a2.sort_name, '') || ' ', ' ') - 1)`;
  if (tokens.length === 1) {
    authorCond = `${surnameExpr} = ?`;
    params.push(tokens[0]);
  } else {
    authorCond = tokens.map(() => `(' ' || COALESCE(a2.search_name, '') || ' ') LIKE ?`).join(' AND ');
    for (const t of tokens) params.push(`% ${t}%`);
  }
  const where = `EXISTS (
    SELECT 1 FROM book_authors ba2
    JOIN authors a2 ON a2.id = ba2.author_id
    WHERE ba2.book_id = active_books.id
      AND ${authorCond}
  )`;
  /* Book ids from the authors side (one pass over `authors`), for the bounded LIKE fallback. */
  const candidateSql = `SELECT ba2.book_id AS id FROM authors a2
    JOIN book_authors ba2 ON ba2.author_id = a2.id
    WHERE ${authorCond}`;

  const rankParams = [];
  const rankCases = [];
  if (tokens.length === 1) {
    rankCases.push(`WHEN ${surnameExpr} = ? THEN 1`);
    rankParams.push(tokens[0]);
    rankCases.push(`WHEN ${surnameExpr} LIKE ? THEN 2`);
    rankParams.push(`${tokens[0]}%`);
  } else {
    rankCases.push(`WHEN COALESCE(a2.sort_name, '') = ? THEN 1`);
    rankParams.push(needleKey);
    const reversed = [...tokens].reverse().join(' ');
    rankCases.push(`WHEN COALESCE(a2.sort_name, '') = ? THEN 1`);
    rankParams.push(reversed);
  }

  const authorRankSQL = `(SELECT MIN(CASE ${rankCases.join(' ')} ELSE 5 END) FROM book_authors ba2 JOIN authors a2 ON a2.id = ba2.author_id WHERE ba2.book_id = active_books.id)`;

  return { where, params, candidateSql, authorRankSQL, authorRankParams: rankParams };
}

function buildCatalogSearchSql(column, query, { startsWith = false } = {}) {
  const parsed = parseSearchOperator(query);
  if (parsed.operator === 'empty' || parsed.operator === '~') {
    return null;
  }

  const normalized = createSortKey(parsed.value);
  const values = parsed.operator === '='
    ? [normalized].filter(Boolean)
    : normalized.split(/\s+/).filter(Boolean);

  if (!values.length) {
    return null;
  }

  const tokenClauses = [];
  const params = [];
  for (const value of values) {
    if (parsed.operator === '=') {
      tokenClauses.push(`COALESCE(${column}, '') = ?`);
      params.push(value);
      continue;
    }

    if (parsed.operator === '*') {
      tokenClauses.push(`COALESCE(${column}, '') LIKE ?`);
      params.push(`%${value}%`);
      continue;
    }

    tokenClauses.push(`COALESCE(${column}, '') LIKE ?`);
    params.push(startsWith ? `${value}%` : `%${value}%`);
  }

  return {
    where: tokenClauses.map((clause) => `(${clause})`).join(startsWith ? ' AND ' : ' AND '),
    params
  };
}

/** Escape a token for FTS5 quoted phrase / prefix query. */
function escapeFts5Token(token = '') {
  return String(token || '').replace(/"/g, '').trim();
}

/** Query-time lookalike fix; preserves leading search operators. */
function prepareSearchQueryInput(query = '') {
  const parsed = parseSearchOperator(query);
  if (parsed.operator === 'empty') return String(query || '');
  const fixed = normalizeLookalikeSortKey(createSortKey(parsed.value || ''));
  if (!fixed) return String(query || '').trim();
  if (parsed.operator === 'prefix') return fixed;
  return `${parsed.operator}${fixed}`;
}

/**
 * Split "Author Title Words" into author names + title remainder when confident.
 * @returns {{ authorNames: string[], titleQuery: string, fullNeedle: string } | null}
 */
function resolveAuthorTitleSplit(query = '') {
  const parsed = parseSearchOperator(query);
  if (parsed.operator !== 'prefix') return null;
  const fullNeedle = normalizeLookalikeSortKey(createSortKey(parsed.value || query));
  const tokens = fullNeedle.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;

  for (let i = 1; i < tokens.length; i += 1) {
    const authorPart = tokens.slice(0, i).join(' ');
    const titleQuery = tokens.slice(i).join(' ');
    if (!titleQuery) continue;
    const titleContent = filterSearchContentTokens(titleQuery.split(/\s+/));
    /* Require a real title token — no extra FTS peek (was slow on every split attempt). */
    if (!titleContent.length || !titleContent.some((tok) => tok.length >= 4)) continue;
    const names = findAuthorNamesForBookSearch(authorPart);
    if (names.length > 0 && names.length <= 12) {
      return { authorNames: names, titleQuery, fullNeedle };
    }
  }

  const bySurname = findAuthorsBySurnameToken(tokens[0]);
  if (bySurname.length > 0 && bySurname.length <= 8) {
    const titleQuery = tokens.slice(1).join(' ');
    const titleContent = filterSearchContentTokens(titleQuery.split(/\s+/));
    /* Avoid splitting title-first queries («Девочка с которой…») via surname collisions. */
    const strongAuthor = bySurname.some((row) => Number(row.book_count) >= 2);
    if (strongAuthor && titleContent.some((tok) => tok.length >= 4)) {
      return {
        authorNames: bySurname.map((row) => row.name),
        titleQuery,
        fullNeedle
      };
    }
  }
  return null;
}

/**
 * Build books_fts MATCH string.
 * Default operator → one prefix per token (`stem*` when the stem is 4+ chars);
 * `=` → exact token; `*` → signal LIKE fallback.
 * Multi-token also ORs an exact phrase MATCH for ranking/recall.
 * @returns {{ mode: 'fts', match: string } | { mode: 'like' } | null}
 */
function buildBooksFtsMatchQuery(field, query) {
  const parsed = parseSearchOperator(query);
  if (parsed.operator === 'empty' || parsed.operator === '~') return null;
  if (parsed.operator === '*') return { mode: 'like' };

  const needleKey = normalizeLookalikeSortKey(createSortKey(parsed.value || query));
  const tokens = parsed.operator === '='
    ? [needleKey].filter(Boolean)
    : needleKey.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;

  const columnMap = {
    all: '',
    title: 'title_search',
    authors: 'authors_search',
    series: 'series_search',
    genres: 'genres_search',
    keywords: 'keywords_search'
  };
  if (!(field in columnMap)) return null;
  const col = columnMap[field];

  const prefixCol = (body) => (col ? `${col}:${body}` : body);
  const parts = [];

  if (parsed.operator === '=') {
    for (const token of tokens) {
      const safe = escapeFts5Token(token);
      if (!safe) continue;
      parts.push(prefixCol(`"${safe}"`));
    }
  } else {
    /* AND on content tokens only — «с»/«не» make FTS intersect huge posting lists. */
    const andTokens = tokens.length >= 2 ? filterSearchContentTokens(tokens) : tokens;
    const groups = expandSearchTokenVariants(andTokens);
    for (const variants of groups) {
      const bodies = [];
      for (const variant of variants) {
        const safe = escapeFts5Token(variant);
        if (!safe) continue;
        bodies.push(prefixCol(`"${safe}"*`));
      }
      if (!bodies.length) continue;
      parts.push(bodies.length === 1 ? bodies[0] : `(${bodies.join(' OR ')})`);
    }
  }

  if (!parts.length) return null;
  /* FTS5 requires explicit AND between parenthesized OR-groups; bare space fails. */
  let match = parts.join(' AND ');
  if (parsed.operator !== '=' && tokens.length >= 2) {
    /* Full phrase keeps stopwords so exact titles still MATCH. */
    const phraseSafe = tokens.map((tok) => escapeFts5Token(tok)).filter(Boolean).join(' ');
    if (phraseSafe) {
      match = `(${match}) OR ${prefixCol(`"${phraseSafe}"`)}`;
    }
  }
  return { mode: 'fts', match };
}

function appendBookFilterSql(whereParts, whereParams, genreFilter, extraFilters, { alias = 'active_books' } = {}) {
  if (genreFilter) {
    const sql = alias === 'active_books'
      ? genreFilter.where
      : genreFilter.where.replace(/active_books\./g, `${alias}.`);
    whereParts.push(sql);
    whereParams.push(...genreFilter.params);
  }
  for (const ef of extraFilters) {
    const sql = alias === 'active_books'
      ? ef.where
      : ef.where.replace(/active_books\./g, `${alias}.`);
    whereParts.push(sql);
    whereParams.push(...ef.params);
  }
}

/** Title ranking: exact / prefix / ordered-token contains (NEAR-like). */
function buildTitleBoostExpr(column, needleKey, contentTokens = []) {
  const col = String(column || 'title_search');
  if (!needleKey) return { sql: '0', params: [] };
  const ordered = buildOrderedTitleLikePattern(contentTokens);
  const parts = [
    `WHEN LOWER(COALESCE(${col}, '')) = ? THEN -2000`,
    `WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN -2000`,
    `WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN -1000`
  ];
  const params = [needleKey, `${needleKey} %`, `${needleKey}%`];
  if (ordered) {
    parts.splice(2, 0, `WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN -1500`);
    params.splice(2, 0, ordered);
  }
  return { sql: `CASE ${parts.join(' ')} ELSE 0 END`, params };
}

function finalizeSearchBookPage(items, pageSize) {
  const list = dedupeSearchBookItems(items || []);
  for (const item of list) delete item.bookDate;
  if (pageSize > 0 && list.length > pageSize) return list.slice(0, pageSize);
  return list;
}

/** FTS5 fast rank window. Deeper pages fall back to a full SQL sort. */
const FTS_RANK_WINDOW = 400;

const FTS_BOOK_PAGE_COLUMNS = `
  b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
  b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
  b.title_search AS titleSearch, b.title_sort AS titleSort, b.author_sort AS authorSort,
  b.date AS bookDate, b.imported_at AS importedAt
`;

let _stmtFtsRankWindow = null;

function ftsRankWindow(match, limit, offset = 0) {
  _stmtFtsRankWindow ??= db.prepare(`
    SELECT id, rank AS ftsRank
    FROM books_fts
    WHERE books_fts MATCH ?
    ORDER BY rank
    LIMIT ? OFFSET ?
  `);
  return _stmtFtsRankWindow.all(match, limit, offset);
}

function loadActiveBooksByIds(ids) {
  const out = [];
  const chunkSize = 400;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const slice = ids.slice(i, i + chunkSize);
    if (!slice.length) continue;
    const placeholders = slice.map(() => '?').join(',');
    out.push(...db.prepare(`
      SELECT ${FTS_BOOK_PAGE_COLUMNS}
      FROM active_books b
      WHERE b.id IN (${placeholders})
    `).all(...slice));
  }
  return out;
}

function titleHasOrderedTokens(title, contentTokens) {
  const parts = (Array.isArray(contentTokens) ? contentTokens : [])
    .map((tok) => String(tok || '').trim().toLowerCase())
    .filter((tok) => tok.length >= 3);
  if (parts.length < 2) return false;
  let from = 0;
  for (const tok of parts) {
    const idx = title.indexOf(tok, from);
    if (idx < 0) return false;
    from = idx + tok.length;
  }
  return true;
}

/** Same bands as buildTitleBoostExpr: exact -2000, ordered -1500, prefix -1000. */
function titleBoostRank(titleSearch, needleKey, contentTokens) {
  const title = String(titleSearch || '').toLowerCase();
  const needle = String(needleKey || '').toLowerCase();
  if (!needle) return 0;
  if (title === needle || title.startsWith(`${needle} `)) return -2000;
  if (titleHasOrderedTokens(title, contentTokens)) return -1500;
  if (title.startsWith(needle)) return -1000;
  return 0;
}

function compareSearchTie(a, b, sort, order) {
  const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  const text = (value) => String(value || '');
  let primary = 0;
  if (sort === 'recent') {
    const aKey = text(a.bookDate).trim() || text(a.importedAt);
    const bKey = text(b.bookDate).trim() || text(b.importedAt);
    primary = cmp(bKey, aKey);
    if (!primary) primary = cmp(text(b.importedAt), text(a.importedAt));
  } else if (sort === 'author') {
    primary = cmp(text(a.authorSort), text(b.authorSort));
  } else if (sort === 'rating') {
    primary = (Number(b.libRate) || 0) - (Number(a.libRate) || 0);
  } else {
    primary = cmp(text(a.titleSort), text(b.titleSort));
  }
  const natural = (sort === 'recent' || sort === 'rating') ? 'desc' : 'asc';
  if ((order === 'asc' || order === 'desc') && order !== natural && primary) primary = -primary;
  if (primary) return primary;
  if (sort === 'author' || sort === 'rating' || sort === 'recent') {
    const titleCmp = cmp(text(a.titleSort), text(b.titleSort));
    if (titleCmp) return titleCmp;
  } else {
    const titleCmp = cmp(text(a.title).toLowerCase(), text(b.title).toLowerCase());
    if (titleCmp) return titleCmp;
  }
  return cmp(text(b.id), text(a.id));
}

function stripSearchRankFields(row) {
  const copy = { ...row };
  delete copy.titleSearch;
  delete copy.titleSort;
  delete copy.authorSort;
  delete copy.bookDate;
  delete copy.importedAt;
  delete copy.ftsRank;
  return copy;
}

function sliceRankedFtsHits(rows, { needleKey, contentTokens, sort, order, pageSize, offset }) {
  const decorated = rows.map((row) => ({
    ...row,
    titleBoost: titleBoostRank(row.titleSearch, needleKey, contentTokens),
    ftsRank: Number.isFinite(Number(row.ftsRank)) ? Number(row.ftsRank) : 0
  }));
  decorated.sort((a, b) => {
    if (a.titleBoost !== b.titleBoost) return a.titleBoost - b.titleBoost;
    if (a.ftsRank !== b.ftsRank) return a.ftsRank - b.ftsRank;
    return compareSearchTie(a, b, sort, order);
  });
  const deduped = dedupeSearchBookItems(
    decorated.map((row) => {
      const item = mapBookListRow(stripSearchRankFields(row));
      if (row.bookDate) item.bookDate = row.bookDate;
      return item;
    })
  );
  for (const item of deduped) delete item.bookDate;
  return deduped.slice(offset, offset + pageSize);
}

function loadExactTitlePins(needleKey, filterParts, filterParams) {
  const needle = String(needleKey || '');
  if (!needle.includes(' ')) return [];
  const parts = ['(b.title_search = ? OR b.title_search LIKE ?)'];
  const params = [needle, `${needle} %`];
  if (filterParts?.length) {
    parts.push(...filterParts);
    params.push(...filterParams);
  }
  return db.prepare(`
    SELECT ${FTS_BOOK_PAGE_COLUMNS}
    FROM active_books b
    WHERE ${parts.join(' AND ')}
    LIMIT 64
  `).all(...params);
}

function mergeExactTitlePins(hits, needleKey, filterParts, filterParams) {
  const pins = loadExactTitlePins(needleKey, filterParts, filterParams);
  if (!pins.length) return hits;
  const seen = new Set(hits.map((row) => row.id));
  const merged = hits.slice();
  for (const pin of pins) {
    if (!pin?.id || seen.has(pin.id)) continue;
    seen.add(pin.id);
    merged.push({ ...pin, ftsRank: 0 });
  }
  return merged;
}

/**
 * Ranked book page for an FTS MATCH.
 * Fast path avoids sorting every hit. Returns null to keep the SQL ORDER BY.
 */
function queryFtsBookPage({
  match,
  whereSql,
  whereParams,
  needleKey,
  contentTokens,
  sort,
  order,
  pageSize,
  offset,
  authorNames = null,
  filterParts = [],
  filterParams = []
}) {
  if (!(pageSize > 0)) return [];
  const fast = tryFastFtsBookPage({
    match,
    needleKey,
    contentTokens,
    sort,
    order,
    pageSize,
    offset,
    authorNames,
    filterParts,
    filterParams
  });
  if (fast) return fast;
  return queryLegacyFtsPage({
    whereSql,
    whereParams,
    needleKey,
    contentTokens,
    sort,
    order,
    pageSize,
    offset
  });
}

function tryFastFtsBookPage({
  match,
  needleKey,
  contentTokens,
  sort,
  order,
  pageSize,
  offset,
  authorNames,
  filterParts,
  filterParams
}) {
  if (sort === 'series' || !match) return null;
  /* Author+title stays on SQL: an external-content FTS table does not honor
     `rowid = ? AND MATCH` (a miss still returns some other hit). */
  if (authorNames?.length || filterParts.length) return null;
  if (offset + pageSize > FTS_RANK_WINDOW) return null;

  /* Окно в 400 хитов, среди которых много deleted, раньше срывалось в ORDER BY bm25
     по всем совпадениям. Добираем следующие окна, пока не наберётся страница. */
  const rankById = new Map();
  const books = [];
  const seen = new Set();
  const batch = 400;
  const maxScan = 1600;
  let fetched = 0;
  while (fetched < maxScan && books.length < offset + pageSize) {
    const ranked = ftsRankWindow(match, batch, fetched);
    if (!ranked.length) break;
    const ids = [];
    for (const row of ranked) {
      rankById.set(row.id, Number(row.ftsRank));
      ids.push(row.id);
    }
    for (const book of loadActiveBooksByIds(ids)) {
      if (seen.has(book.id)) continue;
      seen.add(book.id);
      books.push(book);
    }
    fetched += ranked.length;
    if (ranked.length < batch) break;
  }
  let hits = books.map((row) => ({ ...row, ftsRank: rankById.get(row.id) }));
  hits = mergeExactTitlePins(hits, needleKey, filterParts, filterParams);
  if (!hits.length) return null;
  return sliceRankedFtsHits(hits, { needleKey, contentTokens, sort, order, pageSize, offset });
}

function queryLegacyFtsPage({
  whereSql,
  whereParams,
  needleKey,
  contentTokens,
  sort,
  order,
  pageSize,
  offset
}) {
  const boost = buildTitleBoostExpr('b.title_search', needleKey, contentTokens);
  const listOrderBy = resolveBookAliasSort(sort, 'b', order);
  const rankedOrderBy = sort === 'series'
    ? `${listOrderBy}, ${boost.sql} ASC, bm25(books_fts) ASC`
    : `${boost.sql} ASC, bm25(books_fts) ASC, ${listOrderBy}`;
  return finalizeSearchBookPage(db.prepare(`
    SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
           b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted, b.date AS bookDate
    FROM books_fts
    JOIN active_books b ON b.id = books_fts.id
    WHERE ${whereSql}
    ORDER BY ${rankedOrderBy}
    LIMIT ? OFFSET ?
  `).all(...whereParams, ...boost.params, pageSize, offset).map(mapBookListRow), pageSize);
}

function tryTypoCorrectedSearchBooks(args) {
  if (!args?.allowTypoRetry) return null;
  /* Never on typeahead — dictionary scan is costly on Flibusta. */
  if (args.totalMode === 'omit') return null;
  const q = String(args.query || '').trim();
  if (!q || q.length < 5) return null;
  const suggestions = findDidYouMeanSuggestions(q, 1);
  for (const suggestion of suggestions) {
    if (suggestion.type !== 'title' && suggestion.type !== 'author') continue;
    const corrected = applyDidYouMeanToQuery(q, suggestion);
    if (!corrected || corrected.toLowerCase() === q.toLowerCase()) continue;
    const retried = searchBooks({
      ...args,
      query: corrected,
      allowTypoRetry: false
    });
    if ((retried.total || 0) > 0 || (retried.items || []).length) {
      return { ...retried, correctedFrom: q, correctedQuery: corrected };
    }
  }
  return null;
}

/** Plain browse totals by view + filters (profile languages, letter, …): a COUNT over 600k rows is ~0.8 s per page. */
const _browseTotalMemo = new Map();
/** listAuthors без поиска: total по букве → { total, at } */

function enabledSourcesHaveMixedSidecarFlag() {
  const n = db.prepare(`
    SELECT COUNT(DISTINCT COALESCE(flibusta_sidecar, 0)) AS n FROM sources WHERE enabled = 1
  `).get()?.n;
  return Number(n) > 1;
}

export function searchBooks({
  query = '', page = 1, pageSize = 24, field = 'all', sort = 'title', order = '',
  genre = '', letter = '', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null,
  /** username: leave out books this user marked read */
  hideReadUser = '',
  /** 'and' = book must have all selected genres, 'or' (default) = at least one */
  genreMode = 'or',
  /** exact = full COUNT(*); capped = COUNT up to 10001 (hub); omit = skip COUNT (suggest) */
  totalMode = 'exact',
  /** Internal: prevent recursive typo-correction loops */
  allowTypoRetry = true
} = {}) {
  query = prepareSearchQueryInput(query);
  const offset = (page - 1) * pageSize;
  const orderBy = resolveSort(sort, order);
  const genreFilter = buildGenreFilterSql(genre, genreMode);
  const extraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser });
  const parsedQuery = parseSearchOperator(query);
  const letterNorm = String(letter || '').trim().toLowerCase();
  const countCap = 10_001;
  const mode = ['exact', 'capped', 'omit'].includes(totalMode) ? totalMode : 'exact';

  const resolveSqlTotal = (exactSql, exactParams, sampleSql, sampleParams) => {
    if (mode === 'omit') return { total: 0, capped: false, omitted: true };
    if (mode === 'capped') {
      const n = Number(db.prepare(`
        SELECT COUNT(*) AS count FROM (${sampleSql} LIMIT ?)
      `).get(...sampleParams, countCap).count) || 0;
      return { total: n, capped: n >= countCap, omitted: false };
    }
    const total = Number(db.prepare(exactSql).get(...exactParams).count) || 0;
    return { total, capped: false, omitted: false };
  };

  if (!query.trim()) {
    const projectionFresh = isActiveBooksProjectionFresh();
    const browseBooksView = projectionFresh ? 'catalog_active_books' : 'active_books';
    /* With the projection the view `catalog_active_books` (active_book_ids JOIN books) made SQLite scan the id list,
       look every book up and sort the whole catalog in a TEMP B-TREE for every page (~1 s, 2.8 s for `recent` on
       620k books — the «slow catalog q=""» / event-loop stalls). CROSS JOIN fixes the order: `books` is walked in
       the ORDER BY index order, each row probes the id list by primary key, and LIMIT stops the walk (0–50 ms). */
    const browseFrom = projectionFresh ? BROWSE_FROM_PROJECTION : 'active_books b';
    const { whereSql, params: gfParams } = browseWhere(genreFilter, letterNorm, extraFilters);
    /* Ключ по s.flibusta_sidecar живёт в присоединённой таблице — с ним индекс books бесполезен и
       каждая страница сортирует весь каталог (~1.2 с). Нужен он только если у включённых источников
       флаг различается; при одном источнике ORDER BY совпадает с idx_books_recent_sort. */
    const listOrderBy = browseListOrderBy(sort, order);

    /* Total is the same for every page of the same filters — count 600k rows once per TTL, not per page. */
    const tBrowse = Date.now();
    const memoKey = mode === 'exact' ? `${browseBooksView}|${whereSql}|${JSON.stringify(gfParams)}` : '';
    const memoHit = memoKey ? _browseTotalMemo.get(memoKey) : null;
    /* Small genres: read from the genre's book list (same rows; the memo key above stays on the default WHERE). */
    const driven = genreFilter ? genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, offset) : null;
    const pageFrom = driven ? driven.from : browseFrom;
    const pageWhere = driven ? driven.whereSql : whereSql;
    const pageParams = driven ? driven.params : gfParams;
    // the COUNT is a full pass either way, so it takes the genre's list up to the bigger (deep-page) limit
    const drivenCount = genreFilter ? genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, GENRE_DRIVEN_DEEP_OFFSET) : null;
    const countFrom = drivenCount ? drivenCount.from : browseFrom;
    const countWhere = drivenCount ? drivenCount.whereSql : whereSql;
    const countParams = drivenCount ? drivenCount.params : gfParams;
    const countSql = !whereSql && projectionFresh
      ? 'SELECT COUNT(*) AS count FROM active_book_ids'
      : `SELECT COUNT(*) AS count FROM ${countFrom} LEFT JOIN sources s ON s.id = b.source_id ${countWhere}`;
    /* An expired total is served as is and recounted on the query worker: catalog changes wipe the memo anyway, so an
       old entry is only a little stale (read marks of «скрыть прочитанное»), while a sync recount cost 0.2–0.4 s. */
    const memoStale = Boolean(memoHit) && (Date.now() - memoHit.at) >= PAGE_CACHE_TTL_MS;
    if (memoStale && !_browseTotalInflight.has(memoKey)) {
      const job = queryAsync(countSql, countParams, { mode: 'get' })
        .then((row) => { _browseTotalMemo.set(memoKey, { total: Number(row?.count) || 0, at: Date.now() }); })
        .catch(() => {})
        .finally(() => _browseTotalInflight.delete(memoKey));
      _browseTotalInflight.set(memoKey, job);
    }
    const { total } = memoHit
      ? memoHit
      : resolveSqlTotal(
        countSql,
        countParams,
        `SELECT 1 FROM ${countFrom} LEFT JOIN sources s ON s.id = b.source_id ${countWhere}`,
        countParams
      );
    if (memoKey && !memoHit) {
      if (_browseTotalMemo.size >= 64) _browseTotalMemo.delete(_browseTotalMemo.keys().next().value);
      _browseTotalMemo.set(memoKey, { total, at: Date.now() });
    }

    const tBrowseItems = Date.now();
    const pageQuery = browsePageQuery({ pageFrom, pageWhere, pageParams, listOrderBy, lang, langs, pageSize, offset });
    // a page prepared on the query worker (`warmBrowsePage`) is taken once, otherwise it is read here
    const items = (takeBrowsePageMemo(pageQuery.key) || db.prepare(pageQuery.sql).all(...pageQuery.params))
      .map(mapBookListRow);

    attachSeriesListsToBooks(items);
    const tBrowseEnd = Date.now();
    if (tBrowseEnd - tBrowse >= SLOW_SEARCH_LOG_MS) {
      logSlowSearchSteps('browse', `${browseBooksView}${memoHit ? ' memo' : ''}${whereSql ? ' ' + whereSql.replace(/\s+/g, ' ').slice(0, 120) : ''}`,
        [['total', tBrowseItems - tBrowse], ['items', tBrowseEnd - tBrowseItems]]);
    }
    return { total: mode === 'omit' ? items.length : total, items };
  }

  if (!['all', 'title', 'authors', 'series', 'genres', 'keywords'].includes(field)) {
    return { total: 0, items: [] };
  }

  if (parsedQuery.operator === '~') {
    // Regex can't be pushed to SQLite, so we scan a limited window of rows
    // and filter in JS. 5000 is an intentional trade-off between coverage
    // and memory pressure — raising it increases peak RSS linearly.
    const REGEX_SCAN_LIMIT = 5000;
    const filterParts = [];
    const filterParams = [];
    appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters);
    const items = db.prepare(`
      SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang,
             lib_rate AS libRate, archive_name AS archiveName, keywords,
             title_search AS titleSearch,
             authors_search AS authorsSearch,
             series_search AS seriesSearch,
             genres_search AS genresSearch,
             keywords_search AS keywordsSearch
      FROM active_books
      ${filterParts.length ? `WHERE ${filterParts.join(' AND ')}` : ''}
      ORDER BY ${orderBy}
      LIMIT ${REGEX_SCAN_LIMIT}
    `).all(...filterParams)
      .map(mapBookListRow)
      .filter((book) => matchesBookSearchField(book, field, query));

    attachSeriesListsToBooks(items);
    return { total: items.length, items: items.slice(offset, offset + pageSize) };
  }

  const authorMatch = (field === 'all' || field === 'authors') ? buildAuthorWhereForBooks(query) : null;

  /* ── Author + title split: "Садовников Пешком над облаками" ── */
  if (field === 'all' && isBooksFtsUsable()) {
    const split = resolveAuthorTitleSplit(query);
    if (split?.authorNames?.length && split.titleQuery) {
      const titlePlan = buildBooksFtsMatchQuery('title', split.titleQuery);
      const authorWhere = buildAuthorWhereFromMatchedNames(split.authorNames);
      if (titlePlan?.mode === 'fts' && titlePlan.match && authorWhere) {
        const filterParts = [];
        const filterParams = [];
        appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });
        const authorSql = authorWhere.where.replace(/active_books\./g, 'b.');
        const whereSql = ['books_fts MATCH ?', `(${authorSql})`, ...filterParts].join(' AND ');
        const whereParams = [titlePlan.match, ...authorWhere.params, ...filterParams];
        const titleNeedle = createSortKey(split.titleQuery);
        let ftsHit = false;
        let total = 0;
        let capped = false;
        if (mode === 'omit') {
          ftsHit = Boolean(db.prepare(`
            SELECT 1 FROM books_fts
            JOIN active_books b ON b.id = books_fts.id
            WHERE ${whereSql}
            LIMIT 1
          `).get(...whereParams));
        } else {
          const counted = resolveSqlTotal(
            `SELECT COUNT(*) AS count FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql}`,
            whereParams,
            `SELECT 1 FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql}`,
            whereParams
          );
          total = counted.total;
          capped = counted.capped;
          ftsHit = total > 0;
        }
        if (ftsHit) {
          const contentTokens = filterSearchContentTokens(String(titleNeedle || '').split(/\s+/));
          const items = queryFtsBookPage({
            match: titlePlan.match,
            whereSql,
            whereParams,
            needleKey: titleNeedle,
            contentTokens,
            sort,
            order,
            pageSize,
            offset,
            authorNames: split.authorNames,
            filterParts,
            filterParams
          });
          attachSeriesListsToBooks(items);
          const outTotal = mode === 'omit' ? items.length : total;
          return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
        }
      }
    }
  }

  const ftsPlan = buildBooksFtsMatchQuery(field, query);
  const useFts = Boolean(ftsPlan?.mode === 'fts' && ftsPlan.match && isBooksFtsUsable());

  /* ── Hot path: FTS5 MATCH + bm25 (FTS must drive the plan — never scan all books) ── */
  if (useFts) {
    const needleKey = normalizeLookalikeSortKey(createSortKey(parsedQuery.value || query));
    const filterParts = [];
    const filterParams = [];
    appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });

    /* authors_search is already in books_fts; do not OR a full-table author EXISTS here. */
    const whereSql = ['books_fts MATCH ?', ...filterParts].join(' AND ');
    const whereParams = [ftsPlan.match, ...filterParams];

    // Peek / count without forcing a full MATCH materialization when possible.
    let ftsHit = true;
    let total = 0;
    let capped = false;
    if (mode === 'omit') {
      ftsHit = Boolean(db.prepare(`
        SELECT 1
        FROM books_fts
        JOIN active_books b ON b.id = books_fts.id
        WHERE ${whereSql}
        LIMIT 1
      `).get(...whereParams));
    } else {
      /* Тот же фильтр, что у выдачи: скрытые языки/жанры и удалённые не входят в «Найдено». */
      const counted = resolveSqlTotal(
        `SELECT COUNT(*) AS count
         FROM books_fts
         JOIN active_books b ON b.id = books_fts.id
         WHERE ${whereSql}`,
        whereParams,
        `SELECT 1
         FROM books_fts
         JOIN active_books b ON b.id = books_fts.id
         WHERE ${whereSql}`,
        whereParams
      );
      total = counted.total;
      capped = counted.capped;
      ftsHit = total > 0;
    }

    if (ftsHit) {
      const contentTokens = filterSearchContentTokens(String(needleKey || '').split(/\s+/));
      /* Exact/phrase/ordered title beat bm25 so multi-word titles land on page 1. */
      const items = queryFtsBookPage({
        match: ftsPlan.match,
        whereSql,
        whereParams,
        needleKey,
        contentTokens,
        sort,
        order,
        pageSize,
        offset,
        filterParts,
        filterParams
      });

      attachSeriesListsToBooks(items);
      const outTotal = mode === 'omit' ? items.length : total;
      return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
    }

    /*
     * isBooksFtsUsable() already checks the dirty flag and probes external-content
     * desynchronisation. Treat a zero MATCH from a healthy index as a real miss:
     * the old LIKE fallback scanned every searchable column and stalled the
     * event loop for seconds on NAS-sized catalogs. `*query` still selects the
     * explicit contains/LIKE path, and an unusable FTS still falls through below.
     */
    if (!BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK) {
      return { total: 0, items: [] };
    }
  }

  /* ── Fallback: LIKE (FTS dirty/unavailable, explicit `*`, or legacy flag) ── */
  const sqlSearch = buildBookSearchSql(field, query);
  if (sqlSearch || authorMatch) {
    const needleKey = createSortKey(parsedQuery.value || query);
    const needleTokens = needleKey.split(/\s+/).filter(Boolean);

    const mainWhereParts = [];
    const mainWhereParams = [];
    if (sqlSearch) {
      mainWhereParts.push(sqlSearch.where);
      mainWhereParams.push(...sqlSearch.params);
    }
    if (authorMatch) {
      mainWhereParts.push(authorMatch.where);
      mainWhereParams.push(...authorMatch.params);
    }
    const searchWhere = mainWhereParts.map((p) => `(${p})`).join(' OR ');

    /* Bounded candidates instead of COUNT + ORDER BY over every active book: a rare `*needle`
       (Android retried a miss as «*Tolkien») scanned 700k rows twice and stalled the loop 21 s. */
    const candidates = collectLikeFallbackBookIds({
      sqlSearch, authorMatch, operator: parsedQuery.operator, cap: countCap
    });
    const partialFlag = candidates.partial ? { partial: true } : {};
    if (!candidates.ids.length) return { total: 0, items: [], ...partialFlag };

    const fullWhereParts = ['active_books.id IN (SELECT value FROM json_each(?))', searchWhere];
    const fullWhereParams = [JSON.stringify(candidates.ids), ...mainWhereParams];
    appendBookFilterSql(fullWhereParts, fullWhereParams, genreFilter, extraFilters);
    const combinedWhere = fullWhereParts.map((p) => `(${p})`).join(' AND ');

    const counted = resolveSqlTotal(
      `SELECT COUNT(*) AS count FROM active_books WHERE ${combinedWhere}`,
      fullWhereParams,
      `SELECT 1 FROM active_books WHERE ${combinedWhere}`,
      fullWhereParams
    );
    const total = counted.total;
    const capped = counted.capped || candidates.capped;

    const titleRankParts = [];
    const titleRankParams = [];
    if (sqlSearch && needleKey) {
      const col = field === 'all' ? 'title_search' : ({ title: 'title_search', authors: 'authors_search', series: 'series_search' }[field] || null);
      if (col) {
        titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) = ? THEN 0`);
        titleRankParams.push(needleKey);
        titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN 0`);
        titleRankParams.push(`${needleKey} %`);
        if (needleTokens.length > 1) {
          const reversedKey = [...needleTokens].reverse().join(' ');
          titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) = ? THEN 0`);
          titleRankParams.push(reversedKey);
          titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN 0`);
          titleRankParams.push(`${reversedKey} %`);
          const ordered = buildOrderedTitleLikePattern(filterSearchContentTokens(needleTokens));
          if (ordered) {
            titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN 1`);
            titleRankParams.push(ordered);
          }
        }
        titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN 3`);
        titleRankParams.push(`${needleKey}%`);
      }
    }

    let rankSQL;
    const allRankParams = [];
    if (titleRankParts.length && authorMatch) {
      rankSQL = `CASE ${titleRankParts.join(' ')} ELSE COALESCE(${authorMatch.authorRankSQL}, 20) END`;
      allRankParams.push(...titleRankParams, ...authorMatch.authorRankParams);
    } else if (titleRankParts.length) {
      rankSQL = `CASE ${titleRankParts.join(' ')} ELSE 4 END`;
      allRankParams.push(...titleRankParams);
    } else if (authorMatch) {
      rankSQL = authorMatch.authorRankSQL;
      allRankParams.push(...authorMatch.authorRankParams);
    } else {
      rankSQL = '0';
    }

    /* Title/author rank first (same priority as FTS titleBoost over bm25). */
    const rankedOrderBy = sort === 'series'
      ? `${orderBy}, ${rankSQL} ASC`
      : `${rankSQL} ASC, ${orderBy}`;
    const items = pageSize > 0
      ? finalizeSearchBookPage(db.prepare(`
      SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang,
             lib_rate AS libRate, archive_name AS archiveName, date AS bookDate
      FROM active_books
      WHERE ${combinedWhere}
      ORDER BY ${rankedOrderBy}
      LIMIT ? OFFSET ?
    `).all(...fullWhereParams, ...allRankParams, pageSize, offset).map(mapBookListRow), pageSize)
      : [];

    attachSeriesListsToBooks(items);
    const outTotal = mode === 'omit' ? items.length : total;
    return capped ? { total: outTotal, items, capped: true, ...partialFlag } : { total: outTotal, items, ...partialFlag };
  }

  return { total: 0, items: [] };
}

/** Levenshtein distance for short catalog tokens (did-you-mean). */
function levenshteinDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const row = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j += 1) row[j] = j;
  for (let i = 1; i <= s.length; i += 1) {
    let prev = i - 1;
    row[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cur = row[j];
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + cost);
      prev = cur;
    }
  }
  return row[t.length];
}

const TITLE_TOKEN_DICT_LIMIT = 50_000;
const TITLE_TOKEN_META_KEY = 'search_title_tokens_built';
let _titleTokenBuildScheduled = false;

/**
 * Compact frequency dictionary of title tokens for did-you-mean (not full trigram).
 * @param {{ force?: boolean }} [opts]
 */
export function rebuildTitleTokenDictionary({ force = false } = {}) {
  ensureSearchTitleTokensTable();
  if (!force && getMeta(TITLE_TOKEN_META_KEY) === '1') {
    const n = Number(db.prepare('SELECT COUNT(*) AS c FROM search_title_tokens').get()?.c) || 0;
    if (n > 0) return { ok: true, tokens: n, skipped: true };
  }

  const freqs = new Map();
  const rows = db.prepare(`
    SELECT title_search AS titleSearch
    FROM books
    WHERE deleted = 0 AND COALESCE(title_search, '') != ''
  `).iterate();
  for (const row of rows) {
    for (const tok of String(row.titleSearch || '').split(/\s+/)) {
      if (tok.length < 4) continue;
      freqs.set(tok, (freqs.get(tok) || 0) + 1);
    }
    if (freqs.size > TITLE_TOKEN_DICT_LIMIT * 4) break;
  }

  const top = [...freqs.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TITLE_TOKEN_DICT_LIMIT);

  const clear = db.prepare('DELETE FROM search_title_tokens');
  const ins = db.prepare('INSERT INTO search_title_tokens(token, freq) VALUES (?, ?)');
  db.transaction(() => {
    clear.run();
    for (const [token, freq] of top) {
      ins.run(token, freq);
    }
  })();
  setMeta(TITLE_TOKEN_META_KEY, '1');
  return { ok: true, tokens: top.length, skipped: false };
}

function ensureTitleTokenDictionaryLazy() {
  try {
    ensureSearchTitleTokensTable();
    const n = Number(db.prepare('SELECT COUNT(*) AS c FROM search_title_tokens').get()?.c) || 0;
    if (n > 0) return;
  } catch {
    /* ignore */
  }
  if (_titleTokenBuildScheduled) return;
  _titleTokenBuildScheduled = true;
  setImmediate(() => {
    try {
      rebuildTitleTokenDictionary({ force: true });
    } catch (err) {
      console.warn('[search] title token dictionary build failed:', err.message);
    } finally {
      _titleTokenBuildScheduled = false;
    }
  });
}

/**
 * Lightweight typo suggestions from authors/series catalogs + title token dictionary.
 * @returns {{ type: 'author'|'series'|'title', label: string, query: string, name: string }[]}
 */
export function findDidYouMeanSuggestions(query = '', limit = 3) {
  const tokens = normalizeLookalikeSortKey(createSortKey(query)).split(/\s+/).filter((tok) => tok.length >= 4);
  if (!tokens.length) return [];

  ensureTitleTokenDictionaryLazy();

  const scored = [];
  const seen = new Set();

  for (const token of tokens) {
    const maxDist = token.length >= 6 ? 2 : 1;
    const prefixLen = Math.max(2, token.length - maxDist);
    const prefix = token.slice(0, prefixLen);
    const prefixEnd = prefix + String.fromCharCode(0xffff); // a range, not LIKE: LIKE on COALESCE(...) cannot use the name index

    const authors = db.prepare(`
      SELECT name, COALESCE(display_name, name) AS displayName, sort_name, book_count
      FROM authors
      WHERE book_count > 0 AND search_name >= ? AND search_name < ?
      ORDER BY book_count DESC
      LIMIT 48
    `).all(prefix, prefixEnd);

    for (const row of authors) {
      for (const part of createSortKey(row.sort_name || '').split(/\s+/).filter(Boolean)) {
        const dist = levenshteinDistance(token, part);
        if (dist <= 0 || dist > maxDist) continue;
        const key = `author:${row.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        scored.push({
          type: 'author',
          label: row.displayName,
          query: row.displayName,
          name: row.name,
          dist,
          bookCount: row.book_count || 0
        });
      }
    }

    const seriesRows = db.prepare(`
      SELECT name, COALESCE(display_name, name) AS displayName, sort_name, book_count
      FROM series_catalog
      WHERE book_count > 0 AND search_name >= ? AND search_name < ?
      ORDER BY book_count DESC
      LIMIT 48
    `).all(prefix, prefixEnd);

    for (const row of seriesRows) {
      for (const part of createSortKey(row.sort_name || row.name || '').split(/\s+/).filter(Boolean)) {
        const dist = levenshteinDistance(token, part);
        if (dist <= 0 || dist > maxDist) continue;
        const key = `series:${row.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        scored.push({
          type: 'series',
          label: row.displayName,
          query: row.displayName,
          name: row.name,
          dist,
          bookCount: row.book_count || 0
        });
      }
    }

    try {
      const titleRows = db.prepare(`
        SELECT token, freq
        FROM search_title_tokens
        WHERE token >= ? AND token < ?
        ORDER BY freq DESC
        LIMIT 48
      `).all(prefix, prefixEnd);
      for (const row of titleRows) {
        const part = String(row.token || '');
        /* Стем-префикс введённого слова («плам» для «пламя») — не исправление опечатки. */
        if (token.startsWith(part)) continue;
        const dist = levenshteinDistance(token, part);
        if (dist <= 0 || dist > maxDist) continue;
        const key = `title:${part}`;
        if (seen.has(key)) continue;
        seen.add(key);
        scored.push({
          type: 'title',
          label: part,
          query: part,
          name: part,
          dist,
          bookCount: row.freq || 0
        });
      }
    } catch {
      /* table may be missing on first call */
    }
  }

  scored.sort((a, b) => {
    if (a.dist !== b.dist) return a.dist - b.dist;
    return (b.bookCount || 0) - (a.bookCount || 0);
  });

  return scored.slice(0, limit).map(({ type, label, query: q, name }) => ({ type, label, query: q, name }));
}

/**
 * Genres present among books matching q + filters (genre filter excluded — faceted UX).
 * Used by Android/web filter sheet to offer only relevant genres.
 */
const searchGenresMapRows = (rows) => withGenreNameEn((rows || []).map((row) => ({
  name: row.name,
  displayName: row.displayName || row.name,
  bookCount: Math.max(0, Math.floor(Number(row.bookCount) || 0))
})));

const searchGenresFinalize = (items) => ({
  scoped: true,
  items: [...(items || [])].sort((a, b) => {
    const la = String(a?.displayName || a?.name || '').trim();
    const lb = String(b?.displayName || b?.name || '').trim();
    return la.localeCompare(lb, 'ru', { sensitivity: 'base' });
  })
});

/**
 * Same answer as `listSearchGenres`, but the heavy case — genres among all books matching filters other than
 * language (format / year / rating / series flag: a GROUP BY over every matching book × genre, 2–3 s) — runs on
 * the query worker instead of the event loop.
 */
export async function listSearchGenresAsync(opts = {}) {
  const { query = '', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, limit = 100 } = opts;
  if (String(query || '').trim()) return listSearchGenres(opts);
  const extraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries });
  if (!extraFilters.length) return { items: [], scoped: false };
  const langOnly = !format && !(Number(year) > 0) && !(Number(minRate) >= 1) && hasSeries == null;
  if (langOnly && catalogLangCountsReady()) return listSearchGenres(opts);
  const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
  const whereParts = [];
  const params = [];
  for (const ef of extraFilters) {
    whereParts.push(ef.where.replace(/active_books\./g, 'b.'));
    params.push(...ef.params);
  }
  const sql = `
    SELECT g.name AS name, COALESCE(g.display_name, g.name) AS displayName, COUNT(DISTINCT bg.book_id) AS bookCount
    FROM active_books b
    JOIN book_genres bg ON bg.book_id = b.id
    JOIN genres_catalog g ON g.id = bg.genre_id
    WHERE ${whereParts.join(' AND ')}
    GROUP BY g.id
    ORDER BY bookCount DESC, displayName ASC
    LIMIT ?`;
  const rows = await queryAsync(sql, [...params, lim], { fallback: () => db.prepare(sql).all(...params, lim) });
  return searchGenresFinalize(searchGenresMapRows(rows));
}

export function listSearchGenres({
  query = '',
  lang = '',
  langs = null,
  format = '',
  year = 0,
  minRate = 0,
  hasSeries = null,
  limit = 100
} = {}) {
  const q = String(query || '').trim();
  const extraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries });
  const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
  if (!q && !extraFilters.length) {
    return { items: [], scoped: false };
  }

  const mapRows = searchGenresMapRows;

  const runGrouped = (fromSql, params) => mapRows(db.prepare(`
    SELECT g.name AS name,
           COALESCE(g.display_name, g.name) AS displayName,
           COUNT(DISTINCT bg.book_id) AS bookCount
    ${fromSql}
    GROUP BY g.id
    ORDER BY bookCount DESC, displayName ASC
    LIMIT ?
  `).all(...params, lim));

  const finalize = searchGenresFinalize;

  if (!q) {
    /* Language-only scope (the profile's content languages — every catalog page of such a user): per-language
       genre counters, not a GROUP BY over every visible book × its genres (~3 s on 620k books). */
    const langOnly = !format && !(Number(year) > 0) && !(Number(minRate) >= 1) && hasSeries == null;
    const langClause = langOnly && catalogLangCountsReady() ? languageFilterClause('c.lang', lang, langs) : null;
    const counts = langClause ? {
      sql: `(SELECT c.id AS id, SUM(c.book_count) AS bookCount FROM catalog_lang_counts c
        WHERE c.kind = ${Number(CATALOG_LANG_KIND.genres)} AND ${langClause.where}
        GROUP BY c.id HAVING SUM(c.book_count) > 0)`,
      params: langClause.params
    } : null;
    if (counts) {
      return finalize(mapRows(db.prepare(`
        SELECT g.name AS name, COALESCE(g.display_name, g.name) AS displayName, c.bookCount AS bookCount
        FROM ${counts.sql} c
        JOIN genres_catalog g ON g.id = c.id
        ORDER BY c.bookCount DESC, displayName ASC
        LIMIT ?
      `).all(...counts.params, lim)));
    }
    const whereParts = [];
    const whereParams = [];
    for (const ef of extraFilters) {
      whereParts.push(ef.where.replace(/active_books\./g, 'b.'));
      whereParams.push(...ef.params);
    }
    const whereSql = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';
    return finalize(runGrouped(`
        FROM active_books b
        JOIN book_genres bg ON bg.book_id = b.id
        JOIN genres_catalog g ON g.id = bg.genre_id
        ${whereSql}
      `, whereParams));
  }

  const field = 'all';
  const parsedQuery = parseSearchOperator(q);
  if (parsedQuery.operator === '~') {
    // Rare path: sample books then collect genres in JS.
    const filterParts = [];
    const filterParams = [];
    appendBookFilterSql(filterParts, filterParams, null, extraFilters);
    const books = db.prepare(`
      SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang,
             lib_rate AS libRate, archive_name AS archiveName, keywords,
             title_search AS titleSearch, authors_search AS authorsSearch,
             series_search AS seriesSearch, genres_search AS genresSearch,
             keywords_search AS keywordsSearch
      FROM active_books
      ${filterParts.length ? `WHERE ${filterParts.join(' AND ')}` : ''}
      LIMIT 5000
    `).all(...filterParams)
      .map(mapBookListRow)
      .filter((book) => matchesBookSearchField(book, field, q));
    const ids = books.map((b) => b.id).filter(Boolean);
    if (!ids.length) return finalize([]);
    const placeholders = ids.map(() => '?').join(',');
    return finalize(runGrouped(`
        FROM active_books b
        JOIN book_genres bg ON bg.book_id = b.id
        JOIN genres_catalog g ON g.id = bg.genre_id
        WHERE b.id IN (${placeholders})
      `, ids));
  }

  const authorMatch = buildAuthorWhereForBooks(q);
  const ftsPlan = buildBooksFtsMatchQuery(field, q);
  const useFts = Boolean(ftsPlan?.mode === 'fts' && ftsPlan.match && isBooksFtsUsable());

  /* Cap matched books before GROUP BY — full MATCH/LIKE + genre join on Flibusta is slow. */
  const GENRE_MATCH_CAP = 2000;

  if (useFts) {
    const filterParts = [];
    const filterParams = [];
    appendBookFilterSql(filterParts, filterParams, null, extraFilters, { alias: 'b' });
    const whereSql = ['books_fts MATCH ?', ...filterParts].join(' AND ');
    const whereParams = [ftsPlan.match, ...filterParams];
    const peek = db.prepare(`
      SELECT 1
      FROM books_fts
      JOIN active_books b ON b.id = books_fts.id
      WHERE ${whereSql}
      LIMIT 1
    `).get(...whereParams);
    if (peek) {
      return finalize(runGrouped(`
          FROM (
            SELECT b.id AS id
            FROM books_fts
            JOIN active_books b ON b.id = books_fts.id
            WHERE ${whereSql}
            LIMIT ${GENRE_MATCH_CAP}
          ) matched
          JOIN book_genres bg ON bg.book_id = matched.id
          JOIN genres_catalog g ON g.id = bg.genre_id
        `, whereParams));
    }
  }

  const sqlSearch = buildBookSearchSql(field, q);
  if (!sqlSearch && !authorMatch) return finalize([]);

  const mainWhereParts = [];
  const mainWhereParams = [];
  if (sqlSearch) {
    mainWhereParts.push(sqlSearch.where);
    mainWhereParams.push(...sqlSearch.params);
  }
  if (authorMatch) {
    mainWhereParts.push(authorMatch.where);
    mainWhereParams.push(...authorMatch.params);
  }
  const searchWhere = mainWhereParts.map((p) => `(${p})`).join(' OR ');
  /* Same bounded candidates as searchBooks: an FTS miss must not LIKE-scan every book. */
  const candidates = collectLikeFallbackBookIds({
    sqlSearch, authorMatch, operator: parseSearchOperator(q).operator, cap: GENRE_MATCH_CAP
  });
  if (!candidates.ids.length) return finalize([]);
  const fullWhereParts = ['active_books.id IN (SELECT value FROM json_each(?))', searchWhere];
  const fullWhereParams = [JSON.stringify(candidates.ids), ...mainWhereParams];
  appendBookFilterSql(fullWhereParts, fullWhereParams, null, extraFilters);
  const combinedWhere = fullWhereParts.map((p) => `(${p})`).join(' AND ');

  return finalize(runGrouped(`
      FROM (
        SELECT id FROM active_books WHERE ${combinedWhere}
        LIMIT ${GENRE_MATCH_CAP}
      ) matched
      JOIN book_genres bg ON bg.book_id = matched.id
      JOIN genres_catalog g ON g.id = bg.genre_id
    `, fullWhereParams));
}

/**
 * Totals for books / authors / series (`GET /api/search`, web search chips).
 * Book totals use capped COUNT (≤10001) — full FTS COUNT on popular queries is too slow.
 * `routeField` is always null (web Enter opens books; no smart redirect).
 * Pass `booksTotal` when the books page was already loaded to skip a second COUNT.
 */
/** Лог только медленных поисковых вызовов: по строке видно, какой шаг тормозит на конкретной машине. */
const SLOW_SEARCH_LOG_MS = Number(process.env.SLOW_SEARCH_LOG_MS) || 300;
function logSlowSearchSteps(label, query, steps) {
  const total = steps.reduce((sum, [, ms]) => sum + ms, 0);
  if (total < SLOW_SEARCH_LOG_MS) return;
  const detail = steps.map(([name, ms]) => `${name}=${ms}ms`).join(' ');
  console.warn(`[perf] slow ${label} q="${String(query).slice(0, 60)}" total=${total}ms ${detail}`);
}

export function searchOverview({
  query = '',
  booksTotal: booksTotalIn = null,
  booksCapped: booksCappedIn = null
} = {}) {
  const q = String(query || '').trim();
  if (!q) {
    return {
      query: '',
      books: { total: 0 },
      authors: { total: 0 },
      series: { total: 0 },
      preferredField: null,
      routeField: null
    };
  }
  let bookTotal;
  let booksCapped;
  const booksPrecomputed = booksTotalIn != null && Number.isFinite(Number(booksTotalIn));
  const tOverview = Date.now();
  if (booksPrecomputed) {
    bookTotal = Math.max(0, Math.floor(Number(booksTotalIn) || 0));
    booksCapped = Boolean(booksCappedIn);
  } else {
    /* Counts only — do not materialize/rank a books page here. */
    const books = searchBooks({
      query: q,
      page: 1,
      pageSize: 0,
      field: 'all',
      sort: 'title',
      totalMode: 'capped',
      allowTypoRetry: false
    });
    bookTotal = Math.max(0, Math.floor(Number(books.total) || 0));
    booksCapped = Boolean(books.capped);
  }
  const tBooks = Date.now();
  const authors = listAuthors({ query: q, page: 1, pageSize: 1, sort: 'count' });
  const tAuthors = Date.now();
  const series = listSeries({ query: q, page: 1, pageSize: 3, sort: 'count', nameOnly: true });
  logSlowSearchSteps('overview', q, [['books', tBooks - tOverview], ['authors', tAuthors - tBooks], ['series', Date.now() - tAuthors]]);
  const authorsTotal = Math.max(0, Math.floor(Number(authors.total) || 0));
  const seriesTotal = Math.max(0, Math.floor(Number(series.total) || 0));
  const preferredField = detectPreferredSearchField({
    query: q,
    booksTotal: bookTotal,
    authorsTotal,
    seriesTotal,
    seriesSamples: series.items || []
  });
  /* Прогрев первой страницы нужен только для /api/search (клиент потом откроет каталог).
     Когда книги уже посчитаны вызывающим (/catalog), это был бы повтор той же выдачи
     и второй блокирующий проход по FTS сразу после ответа. */
  if (!booksPrecomputed) {
    const warmQuery = q;
    setImmediate(() => {
      try {
        const page = searchBooks({
          query: warmQuery,
          page: 1,
          pageSize: 24,
          field: 'all',
          sort: 'title',
          totalMode: 'capped',
          allowTypoRetry: false
        });
        rememberWarmSearchBooksPage(warmQuery, 'title', { ...page, field: 'books' });
      } catch {
        /* warmup best-effort */
      }
    });
  }
  return {
    query: q,
    books: {
      total: booksCapped ? Math.min(bookTotal, 10_000) : bookTotal,
      capped: booksCapped
    },
    authors: { total: authorsTotal },
    series: { total: seriesTotal },
    preferredField,
    routeField: null
  };
}

/**
 * Cross-mode recovery when the active search mode returned nothing.
 * Additive: callers may ignore searchHints.
 */
export function buildSearchRecoveryHints({ query = '', field = 'books', langs = null } = {}) {
  const q = String(query || '').trim();
  const hints = { alternateModes: [], didYouMean: [], tip: null };
  if (!q) return hints;

  const normalizedField = ['books', 'authors', 'series'].includes(field) ? field : 'books';

  if (normalizedField !== 'authors') {
    const authors = listAuthors({ query: q, page: 1, pageSize: 3, sort: 'count', langs });
    if (authors.total > 0) {
      hints.alternateModes.push({
        field: 'authors',
        total: authors.total,
        samples: authors.items.slice(0, 3).map((row) => ({
          name: row.name,
          displayName: row.displayName || row.name,
          bookCount: row.bookCount
        }))
      });
      if (normalizedField === 'books') {
        hints.tip = 'try_authors';
      }
    }
  }

  if (normalizedField !== 'series') {
    const series = listSeries({ query: q, page: 1, pageSize: 3, sort: 'count', langs });
    if (series.total > 0) {
      hints.alternateModes.push({
        field: 'series',
        total: series.total,
        samples: series.items.slice(0, 3).map((row) => ({
          name: row.name,
          displayName: row.displayName || row.name,
          bookCount: row.bookCount
        }))
      });
      if (normalizedField === 'books' && !hints.tip) {
        hints.tip = 'try_series';
      }
    }
  }

  if (normalizedField !== 'books') {
    const books = searchBooks({ query: q, page: 1, pageSize: 3, field: 'all', sort: 'title', langs });
    if (books.total > 0) {
      hints.alternateModes.push({
        field: 'books',
        total: books.total,
        samples: books.items.slice(0, 3).map((row) => ({
          id: row.id,
          title: row.title,
          authors: row.authors
        }))
      });
      if (!hints.tip) hints.tip = 'try_books';
    }
  }

  hints.didYouMean = findDidYouMeanSuggestions(q, 3);
  return hints;
}

/** WHERE + params of plain catalog browse (no text query) — shared by `searchCatalog` and `warmBrowseTotal`. */
function browseWhere(genreFilter, letterNorm, extraFilters) {
  const whereParts = [];
  const params = [];
  if (genreFilter) { whereParts.push(genreFilter.where.replace(/active_books\./g, 'b.')); params.push(...genreFilter.params); }
  if (letterNorm) { whereParts.push('b.title_sort LIKE ?'); params.push(`${letterNorm}%`); }
  for (const ef of extraFilters) { whereParts.push(ef.where.replace(/active_books\./g, 'b.')); params.push(...ef.params); }
  return { whereSql: whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '', params };
}

const BROWSE_FROM_PROJECTION = 'books b CROSS JOIN active_book_ids visible ON visible.book_id = b.id';

/** Up to this many books in the selected genres a browse page is read from the genre's own book list. */
const GENRE_DRIVEN_BROWSE_MAX = 8000;
/** Deep pages (the default plan walks the sort index past every earlier hit): worth sorting a bigger genre. */
const GENRE_DRIVEN_DEEP_MAX = 100_000;
const GENRE_DRIVEN_DEEP_OFFSET = 240;
/** Extra filters that leave few books of a genre (language and «скрыть прочитанное» usually keep most of them). */
const GENRE_DRIVEN_NARROWING_RE = /lib_rate|active_books\.date|active_books\.ext|book_series/;

/**
 * Browse by genre, small genres: the default plan walks the whole sort index and tests every book for the genre —
 * fine for a big genre (24 hits come fast), 0.5–2 s for page 50 of a genre with a few thousand books and for any page
 * of a rare one, the COUNT always a full pass. Starting from the genre's rows in book_genres and sorting only those
 * books is 2–70 ms. Returns { from, whereSql, params } (same rows as the default plan) or null — use the default.
 */
function genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, offset = 0) {
  /* A second narrowing filter (rating, year, format, «в серии») makes hits rare: the default plan then walks most of
     the sort index before it has 24 of them — a pinned smart shelf «sf_action + оценка 5 + в серии» (24.5k books in
     the genre) took 7 s warm and 100 s on a cold disk, blocking the event loop at every start. Reading the genre's
     own list is 0.2 s, so such a page takes it up to the bigger limit as well. */
  const narrowed = extraFilters.some((ef) => GENRE_DRIVEN_NARROWING_RE.test(ef.where));
  const max = offset >= GENRE_DRIVEN_DEEP_OFFSET || narrowed ? GENRE_DRIVEN_DEEP_MAX : GENRE_DRIVEN_BROWSE_MAX;
  const genres = parseGenreList(genre);
  if (!genres.length) return null;
  let rows;
  try {
    rows = db.prepare(`SELECT name, book_count AS n FROM genres_catalog WHERE name IN (${genres.map(() => '?').join(',')})`).all(...genres);
  } catch {
    return null;
  }
  if (!rows.length) return null;
  const and = genreMode === 'and';
  let driver;
  if (and) {
    if (rows.length < genres.length) return null;
    const rarest = rows.reduce((a, b) => (Number(b.n) < Number(a.n) ? b : a));
    if (!(Number(rarest.n) > 0) || Number(rarest.n) > max) return null;
    driver = [rarest.name];
  } else {
    const sum = rows.reduce((acc, row) => acc + (Number(row.n) || 0), 0);
    if (!(sum > 0) || sum > max) return null;
    driver = rows.map((row) => row.name);
  }
  // DISTINCT also for one genre: it keeps the subquery from being flattened (flattened, the planner scanned the id list first — 10× slower)
  const ids = `(SELECT DISTINCT bg.book_id AS id FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id WHERE g.name IN (${driver.map(() => '?').join(',')}))`;
  const from = projectionFresh
    ? `${ids} gx CROSS JOIN books b ON b.id = gx.id JOIN active_book_ids visible ON visible.book_id = b.id`
    : `${ids} gx CROSS JOIN active_books b ON b.id = gx.id`;
  // AND: the other genres stay as EXISTS tests on the driver's books
  const rest = and ? buildGenreFilterSql(genres.filter((name) => name !== driver[0]).join(','), 'and') : null;
  const { whereSql, params } = browseWhere(rest, letterNorm, extraFilters);
  return { from, whereSql, params: [...driver, ...params] };
}
const _browseTotalInflight = new Map();

/** ORDER BY of a plain browse page (see the sidecar note in `searchBooks`). */
function browseListOrderBy(sort, order) {
  return sort === 'recent' && enabledSourcesHaveMixedSidecarFlag()
    ? applyOrder('COALESCE(s.flibusta_sidecar, 0) DESC, COALESCE(NULLIF(b.date, \'\'), b.imported_at) DESC, b.imported_at DESC, b.id DESC', order)
    : resolveBookAliasSort(sort, 'b', order);
}

/** SQL + params of one plain browse page; `key` names the result in `_browsePageMemo`. */
function browsePageQuery({ pageFrom, pageWhere, pageParams, listOrderBy, lang, langs, pageSize, offset }) {
  const sql = `
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
      FROM ${pageFrom}
      LEFT JOIN sources s ON s.id = b.source_id
      ${langFilterIsBroad(lang, langs) ? pageWhere.replace(/\bb\.lang\b/g, '+b.lang') : pageWhere}
      ORDER BY ${listOrderBy}
      LIMIT ? OFFSET ?
    `;
  const params = [...pageParams, pageSize, offset];
  return { sql, params, key: `${runtimeQueryCacheGeneration}|${sql}|${JSON.stringify(params)}` };
}

/* Rows of browse pages read on the query worker, taken once by the next `searchBooks` of the same page. A pinned smart
   shelf «sf_action + оценка 5 + в серии» reads up to 100 000 rows of the genre's list: 0.4 s warm, but after a restart on
   a cold disk the home page froze the whole server for 55 s. */
const BROWSE_PAGE_MEMO_TTL_MS = 2 * 60_000;
const _browsePageMemo = new Map(); // key -> { rows, at }
const _browsePageInflight = new Map();

function takeBrowsePageMemo(key) {
  const hit = _browsePageMemo.get(key);
  if (!hit) return null;
  _browsePageMemo.delete(key);
  return Date.now() - hit.at < BROWSE_PAGE_MEMO_TTL_MS ? hit.rows : null;
}

/**
 * Reads a plain browse page (no text query) on the query worker, so the next `searchCatalog` of that page takes the rows
 * from the memo instead of reading them on the event loop. Only worth it for slow pages (genre + narrowing filter);
 * call `warmBrowseTotal` too. Never throws.
 */
export async function warmBrowsePage({
  query = '', genre = '', genreMode = 'or', letter = '', lang = '', langs = null,
  format = '', year = 0, minRate = 0, hasSeries = null, hideReadUser = '',
  sort = 'title', order = '', page = 1, pageSize = 24
} = {}) {
  try {
    if (String(prepareSearchQueryInput(query) || '').trim()) return;
    const projectionFresh = isActiveBooksProjectionFresh();
    const letterNorm = String(letter || '').trim().toLowerCase();
    const extraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser });
    const genreFilter = buildGenreFilterSql(genre, genreMode);
    const offset = (Math.max(1, Math.floor(Number(page) || 1)) - 1) * pageSize;
    const { whereSql, params } = browseWhere(genreFilter, letterNorm, extraFilters);
    const driven = genreFilter ? genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, offset) : null;
    const pageQuery = browsePageQuery({
      pageFrom: driven ? driven.from : (projectionFresh ? BROWSE_FROM_PROJECTION : 'active_books b'),
      pageWhere: driven ? driven.whereSql : whereSql,
      pageParams: driven ? driven.params : params,
      listOrderBy: browseListOrderBy(sort, order),
      lang, langs, pageSize, offset
    });
    const hit = _browsePageMemo.get(pageQuery.key);
    if (hit && Date.now() - hit.at < BROWSE_PAGE_MEMO_TTL_MS) return;
    let job = _browsePageInflight.get(pageQuery.key);
    if (!job) {
      job = queryAsync(pageQuery.sql, pageQuery.params, { mode: 'all' })
        .then((rows) => {
          if (!Array.isArray(rows)) return;
          if (_browsePageMemo.size >= 32) _browsePageMemo.delete(_browsePageMemo.keys().next().value);
          _browsePageMemo.set(pageQuery.key, { rows, at: Date.now() });
        })
        .catch(() => {})
        .finally(() => _browsePageInflight.delete(pageQuery.key));
      _browsePageInflight.set(pageQuery.key, job);
    }
    await job;
  } catch { /* the sync path in searchCatalog still works */ }
}

/**
 * Makes the (exact) total of a plain browse page ready in the memo WITHOUT blocking the event loop: the COUNT
 * runs on the query worker, `searchCatalog` then finds it. A first view of a filter combination (format,
 * series flag, year, rating, language, genre …) used to freeze the whole server for 0.5–1.2 s (4 s with the
 * genre options). Call it before `searchCatalog` in async handlers; it never throws.
 */
/**
 * Pre-computes the catalog total of every distinct profile-language filter on the query worker (boot, after an index
 * pass): the first catalog page of such a user then needs no 0.9 s count.
 */
const _prewarmHooks = [];
/** Other modules (smart shelves) add their own warm-ups, run with `prewarmBrowseTotals`. */
export function registerBrowsePrewarmHook(fn) { _prewarmHooks.push(fn); }

export async function prewarmBrowseTotals() {
  try {
    const seen = new Set();
    for (const row of db.prepare("SELECT username FROM users WHERE content_langs IS NOT NULL AND TRIM(content_langs) != '' LIMIT 50").all()) {
      const filter = resolveContentLangFilter(row.username, '');
      const key = JSON.stringify(filter);
      if (seen.has(key) || (!filter.lang && !(filter.langs && filter.langs.length))) continue;
      seen.add(key);
      await warmBrowseTotal({ lang: filter.lang, langs: filter.langs });
    }
    await warmFollowingWindow();
    for (const hook of _prewarmHooks) { try { await hook(); } catch { /* best effort */ } }
  } catch { /* best effort */ }
}

export async function warmBrowseTotal({
  query = '', genre = '', genreMode = 'or', letter = '', lang = '', langs = null,
  format = '', year = 0, minRate = 0, hasSeries = null, hideReadUser = ''
} = {}) {
  try {
    if (String(prepareSearchQueryInput(query) || '').trim()) return;
    const projectionFresh = isActiveBooksProjectionFresh();
    const view = projectionFresh ? 'catalog_active_books' : 'active_books';
    const from = projectionFresh ? BROWSE_FROM_PROJECTION : 'active_books b';
    const { whereSql, params } = browseWhere(
      buildGenreFilterSql(genre, genreMode),
      String(letter || '').trim().toLowerCase(),
      buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser })
    );
    if (!whereSql && projectionFresh) return; // COUNT(*) FROM active_book_ids: cheap
    const key = `${view}|${whereSql}|${JSON.stringify(params)}`;
    const hit = _browseTotalMemo.get(key);
    if (hit && Date.now() - hit.at < PAGE_CACHE_TTL_MS) return;
    let job = _browseTotalInflight.get(key);
    if (!job) {
      // a COUNT is a full pass either way: the genre's own list wins up to the bigger limit
      const driven = genreDrivenBrowse(genre, genreMode, projectionFresh, String(letter || '').trim().toLowerCase(),
        buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser }), GENRE_DRIVEN_DEEP_OFFSET);
      const sql = `SELECT COUNT(*) AS count FROM ${driven ? driven.from : from} LEFT JOIN sources s ON s.id = b.source_id ${driven ? driven.whereSql : whereSql}`;
      job = queryAsync(sql, driven ? driven.params : params, { mode: 'get' })
        .then((row) => {
          if (_browseTotalMemo.size >= 64) _browseTotalMemo.delete(_browseTotalMemo.keys().next().value);
          _browseTotalMemo.set(key, { total: Number(row?.count) || 0, at: Date.now() });
        })
        .catch(() => {})
        .finally(() => _browseTotalInflight.delete(key));
      _browseTotalInflight.set(key, job);
    }
    await job;
  } catch { /* the sync path in searchCatalog still works */ }
}

export function searchCatalog({
  query = '', page = 1, pageSize = 24, field = 'books', sort = 'title', order = '',
  genre = '', letter = '', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null,
  genreMode = 'or',
  nameOnly = false,
  /** books: default capped COUNT for free-text (same as search hub) — exact COUNT on Flibusta is too slow */
  totalMode = '',
  hideReadUser = ''
}) {
  const bookFields = new Set(['books', 'title', 'book-authors', 'book-series', 'genres', 'keywords']);
  const normalizedField = ['books', 'authors', 'series', 'title', 'book-authors', 'book-series', 'genres', 'keywords'].includes(field) ? field : 'books';
  const hasGenre = parseGenreList(genre).length > 0;
  const seriesFlag = parseHasSeries(hasSeries);
  const hasMinRate = Math.floor(Number(minRate) || 0) >= 1;
  const tCatalog = Date.now();
  let result;
  if (normalizedField === 'authors') {
    result = { ...listAuthors({ page, pageSize, query, sort: sort === 'name' ? 'name' : 'count', order, letter, langs }), field: normalizedField };
  } else if (normalizedField === 'series') {
    /* nameOnly прокидывается дальше — для OPDS (искал по сериям, не по авторам)
       это критично для производительности на больших библиотеках. */
    result = { ...listSeries({ page, pageSize, query, sort: sort === 'name' ? 'name' : 'count', order, letter, nameOnly, langs }), field: normalizedField };
  } else {
    const bookFieldMap = {
      books: 'all',
      title: 'title',
      'book-authors': 'authors',
      'book-series': 'series',
      genres: 'genres',
      keywords: 'keywords'
    };
    const bookTotalMode = ['exact', 'capped', 'omit'].includes(totalMode)
      ? totalMode
      : (String(query || '').trim() ? 'capped' : 'exact');
    const bookField = bookFields.has(normalizedField) ? bookFieldMap[normalizedField] : 'all';
    const langList = Array.isArray(langs) ? langs : [];
    const warmed = (!langList.length && !hideReadUser && normalizedField === 'books' && bookField === 'all'
      && (!order || order === 'asc') && bookTotalMode !== 'exact')
      ? takeWarmSearchBooksPage(query, {
        sort, page, pageSize, genre, letter, lang, format, year, minRate, hasSeries: seriesFlag
      })
      : null;
    const bookArgs = {
      query,
      page,
      pageSize,
      field: bookField,
      sort,
      order,
      genre,
      genreMode,
      letter,
      lang,
      langs: langList,
      format,
      year,
      minRate,
      hasSeries: seriesFlag,
      hideReadUser,
      totalMode: bookTotalMode,
      allowTypoRetry: false
    };
    result = {
      ...(warmed || searchBooks(bookArgs)),
      field: normalizedField
    };
    /* Typo retry only after a true miss — not on every searchBooks call. */
    if (
      SEARCH_SYNC_EMPTY_RECOVERY
      && !warmed
      && result.total === 0
      && String(query || '').trim()
    ) {
      const corrected = tryTypoCorrectedSearchBooks({ ...bookArgs, allowTypoRetry: true });
      if (corrected) result = { ...corrected, field: normalizedField };
    }
  }

  const q = String(query || '').trim();
  const tMain = Date.now();
  const hintField = normalizedField === 'authors' || normalizedField === 'series' ? normalizedField : 'books';
  if (q && result.total === 0) {
    result.searchHints = hintField === 'books' && !SEARCH_SYNC_EMPTY_RECOVERY
      ? {
          alternateModes: [],
          didYouMean: findDidYouMeanSuggestions(q, 3),
          tip: null,
          deferred: true
        }
      : buildSearchRecoveryHints({ query: q, field: hintField, langs });
  } else if (
    q
    && hintField === 'books'
    && isWeakBookSearchResult({ total: result.total, items: result.items, query: q })
  ) {
    /* Cheap path: skip alternate-mode rescans; only one did-you-mean suggestion. */
    result.searchHints = {
      alternateModes: [],
      didYouMean: findDidYouMeanSuggestions(q, 1),
      tip: null,
      weak: true
    };
  }

  logSlowSearchSteps('catalog', q, [['main', tMain - tCatalog], ['hints', Date.now() - tMain]]);
  return result;
}

let _stmtGetBookById = null;

/** Заменяет replacement character (вставленный HTML-парсером вместо null byte)
    обратно на оригинальный null byte, чтобы поиск по ID работал корректно. */
function normalizeBookId(id) {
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
  const titleSearchVal = createSortKey(titleNorm);
  const authorsSearchVal = splitAuthorValues(authorsNorm)
    .map((item) => createSortKey(formatSingleAuthorName(item) || item))
    .filter(Boolean).join(' | ');
  const seriesSearchVal = createSortKey(seriesNorm);
  const genresSearchVal = createSortKey(genresNorm);
  const keywordsSearchVal = createSortKey(keywordsNorm);

  const doUpdate = db.transaction(() => {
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
    const selectAuthorId = db.prepare('SELECT id FROM authors WHERE name = ?');
    const linkBookAuthor = db.prepare('INSERT OR IGNORE INTO book_authors(book_id, author_id) VALUES(?, ?)');
    for (const token of authorTokens) {
      const key = token.toLowerCase();
      const displayName = authorDisplayName(token);
      const sortName = createSortKey(authorSortKey(token));
      const searchName = authorSearchName(token);
      upsertAuthor.run(key, displayName, sortName, searchName);
      const authorRow = selectAuthorId.get(key);
      if (authorRow) {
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
      const seriesRow = db.prepare('SELECT id FROM series_catalog WHERE name = ?').get(seriesKey);
      if (seriesRow) {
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
  });

  doUpdate();
  /* Инвалидируем in-memory runtime-кеши (facetBooksCache, authorGroupedCache, etc.) —
     иначе админ после edit видит на странице автора/серии прежнюю выборку
     из кеша TTL=60s и думает, что edit ничего не изменил. clearPageDataCache()
     в route-обработчике сбрасывает только pageDataCache из services/cache.js,
     а runtime-кеши в этом модуле он не трогает. */
  clearRuntimeQueryCaches();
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
  warmBrowseTotal
});

const { facetEntityBookCount } = _facetsStore;
export const {
  getBooksByFacetLight,
  getBooksByFacet,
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
export const {
  getRecentArrivals,
  listRecentSectionGenres,
  listGenresForBookIds,
  getLibrarySections,
  hasContinueBooks,
  getLibraryView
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
  opdsSearchAuthors,
  getAuthorBooksOpds,
  getAuthorSeriesBooksOpds,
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
  getSeriesInfo,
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
