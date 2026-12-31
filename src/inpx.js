import { removeOrphanJunctions } from './db/junction-repair.js';
import { setTimeout as delay } from 'node:timers/promises';
import { workerMemoryMB } from './services/cache-registry.js';
import { indexUnderPressure, reportIndexPressure } from './services/index-pressure.js';
import { computeAdaptiveBatchSize } from './services/maintenance-gate.js';
import { underMemoryPressure } from './services/resource-pressure.js';
import { getWriteRetryStats } from './services/db-write-queue.js';
import { hasActiveRequests } from './services/perf-metrics.js';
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
  CATALOG_LANG_KIND
} from './db.js';
import { saveIndexDates, clearIndexDates } from './db/index-dates.js';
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
import { runBackground } from './services/background-process.js';
import { PAGE_CACHE_TTL_MS } from './constants.js';
import { getGenreGroups, formatGenreLabel, formatGenreList, formatGenreListEn, withGenreNameEn, genreLabelEn, capitalizeAuthorNamePart } from './genre-map.js';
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
  isProcessAlive,
  isIndexCancelledError,
  createInpxIndexControl
} from './inpx-index-control.js';
import {
  applyOrder,
  resolveSort,
  resolveBookAliasSort,
  normalizeSeriesNo,
  mapBookListRow,
  attachSeriesListsToBooks,
  normalizeBookId,
  createInpxBookHydrationStore
} from './inpx-book-hydration.js';
export { normalizeBookId };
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
    if (isIndexActive()) return; // the post-index hook warms after the pass
    prewarmBrowseTotals().catch(() => {});
  }, 4000);
  _prewarmTimer.unref?.();
}

/* ── Reset cached prepared statements when active_books VIEW is rebuilt ── */
function resetInpxPreparedStatements() {
  _bookHydrationStore.resetPreparedStatements();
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

function clearRuntimeQueryCaches({ archives = true, edit } = {}) {
  runtimeQueryCacheGeneration += 1;
  _searchStore.clearRuntimeCaches(edit);
  _listsStore.clearAuthorsTotalMemo();
  scheduleBrowsePrewarm();
  _opdsStore.clearCaches();
  _libraryViewsStore.clearRecentCutoffMemo();
  _followingStore.clearCaches();
  _facetsStore.clearCaches();
  if (archives) clearArchiveStemLookupCache();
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
  // Suppression changes visibility but never moves archive files.
  clearRuntimeQueryCaches({ archives: false });
}

/**
 * Удаляет junction-строки для отсутствующих книг (hard-deleted).
 * Серии намеренно не схлопываются: одна книга может быть в нескольких сериях
 * (авторская + издательская и т.д.) через повторные строки INP с тем же lib_id.
 */
export function repairBookJunctionLinks() {
  return reportJunctionRepair(removeOrphanJunctions(db));
}

export async function repairBookJunctionLinksAsync() {
  if (db.memory || db.inTransaction) return repairBookJunctionLinks();
  const { runDbMaintenance } = await import('./services/db-maintenance.js');
  const { removedOrphans } = await runDbMaintenance('repairJunctions');
  return reportJunctionRepair(removedOrphans);
}

function reportJunctionRepair(removedOrphans) {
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

// Both indexers call this after the final scoped ID has been resolved, before linking facets.
export function prepareMetadataOverrides() {
  const lookup = db.prepare('SELECT fields FROM book_metadata_overrides WHERE book_id = ?').pluck();
  return row => {
    const saved = lookup.get(row.id);
    if (!saved) return;
    const fields = JSON.parse(saved);
    Object.assign(row, enrichBookRow({ ...row, ...fields }), {
      date: fields.date,
      seriesSearch: fields.manualSeries.map(item => createSortKey(item.name)).join(' | ')
    });
  };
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

const _indexControl = createInpxIndexControl({ indexState });
const {
  assignIndexStage,
  assignIndexArchiveRaw,
  clearIndexStageDisplay,
  persistIndexNewBooksCount,
  emitIndexCompleted,
  resetIndexControlState,
  beginIndexControlState,
  isClusterIndexActive,
  tryClaimClusterIndexLock,
  clearClusterIndexState,
  writeClusterIndexProgress,
  readClusterIndexProgress,
  throwIfIndexCancelled,
  waitIfIndexPaused,
  checkIndexControlPoint
} = _indexControl;

export const {
  bumpIndexNewBooks,
  onIndexComplete,
  requestIndexPause,
  requestIndexResume,
  requestIndexStop
} = _indexControl;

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

export function isIndexActive() {
  return indexState.active || isClusterIndexActive();
}

export function getIndexStatus({ refreshFts = true } = {}) {
  // A single-source pass records its timestamp on the source, not in global
  // index metadata. Preserve that readiness across process restarts.
  const indexedAt = getMeta('indexed_at') || db.prepare(
    'SELECT MAX(last_indexed_at) AS stamp FROM sources WHERE enabled = 1'
  ).get().stamp;
  let ftsStatus = null;
  try {
    ftsStatus = getBooksFtsStatus({ recover: false, refresh: refreshFts });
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

function indexDescriptor(sourceId, incremental) {
  const sources = getEnabledSources().filter(src => sourceId === null || src.id === Number(sourceId))
    .map(({ id, type, path, createdAt }) => ({ id, type, path, createdAt }));
  return sources.length ? { sourceId, incremental, sources } : null;
}

// Retry the original scan once. Never infer intent from a stale heartbeat alone.
export async function resumeInterruptedIndex(expected, retries = 120) {
  try {
    expected ??= getMeta('index_resume');
    if (!expected || indexState.active) return false;
    const { sourceId, incremental, sources, force, nonce } = JSON.parse(expected);
    if (!nonce || typeof force !== 'boolean' || typeof incremental !== 'boolean'
        || (sourceId !== null && !Number.isSafeInteger(sourceId))) return false;
    const matches = () => getMeta('index_resume') === expected
      && getMeta('index_cancel_requested') !== '1' && getMeta('index_pause_requested') !== '1'
      && JSON.stringify(indexDescriptor(sourceId, incremental)?.sources) === JSON.stringify(sources);
    if (!sources?.length || !matches()) return false;
    for (const source of sources) {
      const stat = await fs.promises.stat(source.path);
      if (stat.isDirectory()) {
        const dir = await fs.promises.opendir(source.path);
        try { if (!await dir.read()) return false; } finally { await dir.close(); }
      } else if (!stat.isFile() || !stat.size) return false;
    }
    if (indexState.active || !matches()) return false;
    if (!isClusterIndexActive() && !isFtsRebuildActive() && (sourceId === null
      ? startBackgroundIndexing(force, incremental, expected)
      : startSourceIndexing(sourceId, force, expected))) return true;
  } catch (error) {
    if (!String(error.code).startsWith('SQLITE_BUSY')) {
      console.warn('[index] automatic recovery skipped:', error.message);
      return false;
    }
  }
  if (retries > 0) setTimeout(() => void resumeInterruptedIndex(expected, retries - 1), 5000).unref();
  return false;
}

export function startBackgroundIndexing(force = false, incremental = true, resume = '') {
  if (indexState.active) {
    console.warn('[index] reindex skipped: already running (wait for completion or restart server)');
    logSystemEvent('warn', 'index', 'global reindex skipped: already running', {});
    return false;
  }
  if (!tryClaimClusterIndexLock(force, indexDescriptor(null, incremental), resume)) {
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

  const useIncremental = !force && incremental;
  const enabledList = getEnabledSources();
  logSystemEvent('info', 'index', 'global index started', {
    force,
    incremental: useIncremental,
    enabledSources: enabledList.length,
    sourceNames: enabledList.map((s) => s.name).slice(0, 24)
  });
  dispatchIndexScan(null, force, useIncremental)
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

export function startSourceIndexing(sourceId, force = false, resume = '') {
  if (indexState.active) {
    console.warn('[index] source reindex skipped: global indexer already running');
    logSystemEvent('warn', 'index', 'source reindex skipped: global indexer already running', { sourceId });
    return false;
  }
  if (!tryClaimClusterIndexLock(force, indexDescriptor(Number(sourceId), true), resume)) {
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

  const srcRow = getSourceById(sourceId);
  logSystemEvent('info', 'index', 'single source index started', {
    sourceId,
    force,
    name: srcRow?.name || '',
    type: srcRow?.type || ''
  });
  dispatchIndexScan(sourceId, force, true)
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

// The HTTP owner retains the SQLite lease, heartbeat and completion listeners.
async function dispatchIndexScan(sourceId, force, incremental) {
  const job = { sourceId, force, incremental, startedAt: indexState.startedAt, dbPath: config.dbPath };
  try {
    return await runBackground(new URL('./services/index-process.js', import.meta.url), job,
      progress => Object.assign(indexState, progress),
      child => reportIndexPressure(child, () =>
        hasActiveRequests() || getWriteRetryStats().waiting || underMemoryPressure()));
  } finally {
    // Even an interrupted scan may have committed batches.
    clearRuntimeQueryCaches();
  }
}

export async function executeIndexScan({ sourceId, force, incremental, startedAt, dbPath }, report) {
  if (dbPath !== config.dbPath) throw Error('Index database mismatch');
  beginIndexControlState(sourceId == null ? 'all' : 'source', sourceId);
  Object.assign(indexState, { active: true, startedAt });
  function progress() {
    const { processedArchives, totalArchives, importedBooks, uniqueBooks, newBooksCount,
      currentArchive, currentStage, paused, phase, phaseDone, phaseTotal } = indexState;
    report({ processedArchives, totalArchives, importedBooks, uniqueBooks, newBooksCount,
      currentArchive, currentStage, paused, phase, phaseDone, phaseTotal });
  }
  const timer = setInterval(progress, 500);
  try {
    return sourceId == null ? await indexAllSources(force, incremental) : await indexSingleSource(sourceId, force);
  } finally {
    clearInterval(timer);
    progress();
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
  if (!result.unchanged) updateSourceBookCount(source.id);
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
  const unchanged = Boolean(incremental && !entriesToProcess.length &&
    inpEntries.length === Object.keys(previousSizes).length);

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
  const durableDates = !incremental && sourceId != null && sourceId !== '';
  const previousFullBookIds = !incremental
    ? Array.from(durableDates
        ? db.prepare('SELECT id FROM books WHERE source_id = ?').iterate(sourceId)
        : db.prepare('SELECT id FROM books').iterate(), (row) => row.id)
    : [];
  if (!incremental) {
    if (sourceId != null && sourceId !== '') {
      saveIndexDates(sourceId);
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
  const lookupBook = db.prepare('SELECT archive_name, file_name, ext FROM books WHERE id = ?');
  const archiveRoot = sourceId ? getSourceRoot(sourceId) : getLibraryRoot();
  const unchangedArchives = new Set();
  if (skippedCount && entriesToProcess.length) {
    const changed = new Set(entriesToProcess);
    for (const entry of inpEntries) {
      if (!changed.has(entry)) unchangedArchives.add(resolveArchiveNameForInp(archiveRoot, entry.path));
    }
  }
  const applyEdits = prepareMetadataOverrides();
  const diagnosticsTotal = createIndexDiagnostics();
  const seenUniqueBookIds = new Set();
  // UPSERT preserves created_at on conflict. Only full replacement needs a date snapshot.
  const insert = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (
      @id, @title, @authors, @genres, @series, @seriesNo, @titleSort, @authorSort,
      @seriesSort, @seriesIndex, @titleSearch || COALESCE((SELECT search_suffix FROM book_works WHERE book_id = @id), ''), @authorsSearch, @seriesSearch,
      @genresSearch, @keywordsSearch, @fileName, @archiveName, @size, @libId, @deleted,
      @ext, @date, @lang, @keywords, @libRate, @sourceId,
      COALESCE((SELECT created_at FROM ${durableDates
        ? 'index_previous_dates WHERE source_id = @sourceId AND'
        : '_prev_created_at WHERE'} id = @id), CURRENT_TIMESTAMP)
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

  const lowMemory = workerMemoryMB <= 1024;
  let checkpointAt = 100_000;
  const importChunkSize = lowMemory ? 320 : 500;
  let chunkTarget = importChunkSize;
  const maxCachedNames = lowMemory ? 16000 : 100000;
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
    if (authorIdCache.size >= maxCachedNames) authorIdCache.clear();
    authorIdCache.set(name, id);
    return id;
  }

  function resolveSeriesId(name) {
    let id = seriesIdCache.get(name);
    if (id !== undefined) return id;
    const key = seriesCatalogKey(name);
    insertSeries.run(key, seriesDisplayName(name), seriesSortName(name), seriesSearchName(name));
    id = selectSeries.get(key)?.id || null;
    if (seriesIdCache.size >= maxCachedNames) seriesIdCache.clear();
    seriesIdCache.set(name, id);
    return id;
  }

  function resolveGenreId(name) {
    let id = genreIdCache.get(name);
    if (id !== undefined) return id;
    const key = name.toLowerCase();
    insertGenre.run(key, genreDisplayName(name), genreSortName(name), genreSearchName(name));
    id = selectGenre.get(key)?.id || null;
    if (genreIdCache.size >= maxCachedNames) genreIdCache.clear();
    genreIdCache.set(name, id);
    return id;
  }

  const archiveSeenIds = new Set();

  function resolveInpxRowBookId(row, diagnostics) {
    const legacyId = sourceId != null && sourceId !== ''
      ? `${Number(sourceId)}:${String(row.libId || row.fileName || '').trim()}`
      : row.id;
    // The first row is already in this transaction. Look it up only for duplicates
    // or incremental updates instead of retaining a signature per book in JS.
    const seen = seenUniqueBookIds.has(legacyId);
    const owner = (incremental || seen) && lookupBook.get(legacyId);
    const different = owner && (owner.archive_name !== row.archiveName ||
      owner.file_name !== row.fileName || owner.ext?.toLowerCase() !== row.ext.toLowerCase());
    const usesScopedId = legacyIdCollisions.has(legacyId) ||
      (different && (seen || unchangedArchives.has(owner.archive_name)));
    if (usesScopedId) legacyIdCollisions.add(legacyId);
    else row.id = legacyId; // parseLine already constructed the scoped id.
    if (usesScopedId) diagnostics.collisionScopedRows += 1;
    else diagnostics.legacyRows += 1;
    if (suppressedIds.has(row.id) || suppressedIds.has(legacyId)) {
      diagnostics.suppressedRows += 1;
      return null;
    }
    return { row, existing: incremental && Boolean(usesScopedId ? lookupBook.get(row.id) : owner) };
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
      const result = resolveInpxRowBookId(row, diagnostics);
      if (!result) continue;
      const { row: resolved, existing } = result;
      resolved.sourceId = sourceId;
      resolved.deleted = isDeleted ? 1 : 0;
      if (existing) {
        deleteBookDetailsCache.run(resolved.id);
        incrementalRereadBookIds.add(resolved.id);
      }
      applyEdits(resolved);
      insert.run(resolved);
      if (incremental && !isDeleted && !existing) bumpIndexNewBooks();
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

      for (const item of resolved.manualSeries || [{ name: resolved.series, number: resolved.seriesNo }]) {
        if (!item.name) continue;
        const seriesId = resolveSeriesId(item.name);
        if (seriesId) linkSeries.run(resolved.id, seriesId, item.number || '');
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
    const minChunkTarget = Math.min(64, importChunkSize);
    chunkTarget = (hasActiveRequests() || indexUnderPressure()) ? minChunkTarget : importChunkSize;
    let batch = [];
    let warnedLongLine = false;
    const flush = () => {
      if (!batch.length) return 0;
      const nextChunk = chunkSeq + 1;
      const shouldDiaryLogChunk = nextChunk === 1 || (nextChunk % DIARY_CHUNK_LOG_EVERY === 0);
      if (shouldDiaryLogChunk) {
        appendIndexDiaryLine(
          `INPX чанк ${nextChunk} → ${archiveName}: вставка ${batch.length} строк, ~строка файла ${lineCount}, в БД до чанка ~${indexState.importedBooks} книг`
        );
      }
      const t0 = Date.now();
      try {
        processChunk.immediate(batch, archiveName, archiveDiagnostics);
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
      return ms;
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
      if (batch.length >= chunkTarget) {
        const lastTxMs = flush();
        if (chunkSeq % UI_LINE_PROGRESS_EVERY === 0) {
          indexState.currentArchive = `${archiveName} … импорт ~${lineCount} строк (чанк ${chunkSeq}, архив ${ei + 1}/${entriesToProcess.length})`;
        }
        if (chunkSeq % 120 === 0) {
          console.log(`[index] INPX: ${archiveName} … ~${lineCount} строк (чанк импорта ${chunkSeq})`);
        }
        const underPressure = hasActiveRequests() || indexUnderPressure();
        if (underPressure) await delay(5);
        else await yieldEventLoop();
        await checkIndexControlPoint();
        if (ftsBulkMode && indexState.importedBooks >= checkpointAt) {
          checkpointAt = indexState.importedBooks + 100_000;
          const { runDbMaintenance } = await import('./services/db-maintenance.js');
          await runDbMaintenance('passive').catch(err => console.warn('[index] WAL checkpoint:', err.message));
        }
        chunkTarget = computeAdaptiveBatchSize(chunkTarget, lastTxMs, {
          min: minChunkTarget,
          max: importChunkSize,
          targetTxMs: 30,
          underPressure
        });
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

  seenUniqueBookIds.clear();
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
  if (sourceId && entriesToProcess.length) {
    const { warmupBookDetailsCache } = await import('./folder-indexer.js');
    setImmediate(() => warmupBookDetailsCache(sourceId, { limit: 300 }));
  }

  if (!unchanged) await repairBookJunctionLinksAsync();

  // A favorite restored by name before indexing can be attached once its catalog row exists.
  resolvePendingFavorites();
  if (durableDates) clearIndexDates(sourceId);
  completedSuccessfully = true;
  return {
    imported: indexState.importedBooks,
    unchanged,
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
    if (fastSqliteEntered) {
      endFastSqliteImport();
    }
    try {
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
    } finally {
      try {
        db.exec('DROP TABLE IF EXISTS _prev_created_at');
      } catch { /* ignore */ }
      endExclusiveOperation('indexing');
      if (config.totalMemMb <= 1024) db.pragma('shrink_memory');
    }
  }
}

/* Book row sort, hydration & metadata edit moved to src/inpx-book-hydration.js. */
const _bookHydrationStore = createInpxBookHydrationStore({
  effectiveSourceFlibustaForBook,
  normalizeSeriesIndex,
  buildAuthorsSearchField,
  editionContribution: id => _searchStore.editionContribution(id),
  clearRuntimeQueryCaches
});

export function getBookWorkTitles(bookId) {
  const row = db.prepare('SELECT titles FROM book_works WHERE book_id = ?').get(bookId);
  return row ? JSON.parse(row.titles) : [];
}

export const {
  getBookById,
  getBooksByIds,
  updateBookMetadata
} = _bookHydrationStore;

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

registerBrowsePrewarmHook(() => getGenreGroupBookCountsAsync(getGenreGroups()), 'opds-genres');
registerBrowsePrewarmHook(_libraryViewsStore.warmRecentLanguages, 'recent-languages');
registerBrowsePrewarmHook(() => getRecentArrivals({ groupEditions: true, pageSize: 1 }, { background: true }), 'recent-works');
registerBrowsePrewarmHook(() => getRecentGenres(), 'recent-genres');

export async function getRecentGenres(filters = {}) {
  const { getCachedPageDataAsync } = await import('./services/cache.js');
  const { lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null } = filters;
  const key = JSON.stringify([lang, langs?.length ? langs : null, format, year, minRate, hasSeries]);
  return getCachedPageDataAsync('library:recent:genres:' + key, () => listRecentSectionGenres(filters));
}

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
