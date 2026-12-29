import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as dbMod from '../src/db.js';
import * as cryptoMod from '../src/db/crypto.js';
import * as ftsMod from '../src/db/fts-maintenance.js';
import * as projectionMod from '../src/db/active-projection.js';
import * as schemaIndexesMod from '../src/db/schema-indexes.js';
import { stopQueryWorker } from '../src/services/query-pool.js';
import { stopDbMaintenance } from '../src/services/db-maintenance.js';

const EXPECTED_DB_EXPORTS = [
  'CALIBRE_TAG_MODES',
  'CATALOG_LANG_KIND',
  'DB_MEMORY_LIMITS',
  'MAX_READING_TIME_BATCH_SEC',
  'OIDC_PROVIDER',
  'READER_ANNOTATION_COLORS',
  'SHELF_DESCRIPTION_MAX_LENGTH',
  'SHELF_NAME_MAX_LENGTH',
  'SOURCE_TYPES',
  'USER_ACTIVITY_PAGE_SIZE',
  'addBookToShelf',
  'addReaderAnnotation',
  'addReaderBookmark',
  'addScheduleLog',
  'addSource',
  'adjustCatalogCountsForBook',
  'allocateUniqueUsername',
  'analyzeBooksIndexesYielding',
  'analyzeDatabaseYielding',
  'applyDbMemorySettings',
  'assertAccountEmailAvailable',
  'assertEreaderEmailAvailable',
  'authorsAliasCountsReady',
  'backfillCatalogSearchNames',
  'beginExclusiveOperation',
  'beginFastSqliteImport',
  'blockUser',
  'booksIndexStatsMissing',
  'catalogLangCountsReady',
  'catalogNameTokensReady',
  'changePassword',
  'claimFtsRebuild',
  'compactWalExclusive',
  'completePasswordReset',
  'completeTelegramLink',
  'consumeAppPairingToken',
  'convertFolderSourceToCalibre',
  'countAdminUsers',
  'countIndexedDeletedBooks',
  'countSuppressedBooks',
  'countTelegramAnnounceChats',
  'createAppPairingToken',
  'createOidcUser',
  'createPasswordResetToken',
  'createShelf',
  'createTelegramLinkToken',
  'createUser',
  'db',
  'decryptValue',
  'deleteMeta',
  'deletePasswordResetToken',
  'deleteReaderAnnotation',
  'deleteReaderAnnotationsBulk',
  'deleteReaderBookmark',
  'deleteReadingHistoryEntry',
  'deleteShelf',
  'deleteSourceProgressive',
  'deleteUser',
  'detachSource',
  'discardUserActivityLog',
  'dropBooksFtsTriggers',
  'dropBooksTableIndexes',
  'dropBulkImportIndexes',
  'dryRunSettings',
  'editBookWithCatalogCounts',
  'encryptValue',
  'endExclusiveOperation',
  'endFastSqliteImport',
  'ensureActiveBooksProjection',
  'ensureBooksFtsTriggers',
  'ensureBooksTableIndexes',
  'ensureBulkImportIndexes',
  'ensureBulkImportIndexesAsync',
  'ensureSchemaIndexes',
  'ensureSearchTitleTokensTable',
  'finalizeMovedFolderRefsForSource',
  'flushUserActivityLog',
  'forceDetachSourceRowUnsafe',
  'getActiveBooksProjectionFingerprint',
  'getActiveOperation',
  'getAdminUserActivity',
  'getAllReaderAnnotations',
  'getAllReaderAnnotationsPage',
  'getAllReaderBookmarks',
  'getAllReaderBookmarksPage',
  'getBookAverageRating',
  'getBookRating',
  'getBookReadingTimeSeconds',
  'getBookReviewRecord',
  'getBookRowsForReviewPointerBuild',
  'getBookShelves',
  'getBooksFtsStatus',
  'getDbBreakdown',
  'getDbMemoryInfo',
  'getDistinctGenres',
  'getDistinctLanguages',
  'getEnabledSources',
  'getEreaderEmail',
  'getFlibustaAuthorPortrait',
  'getFlibustaAuthorShardRow',
  'getFullyReadSeriesNames',
  'getLibraryStatsSnapshot',
  'getMeta',
  'getOauthUser',
  'getOidcSettings',
  'getPublicBaseUrlSetting',
  'getReadBookIdSet',
  'getReadBooks',
  'getReadBooksCount',
  'getReaderAnnotationFacets',
  'getReaderAnnotations',
  'getReaderBookSyncMeta',
  'getReaderBookmarks',
  'getReaderSyncIndex',
  'getReadingGoal',
  'getReadingPosition',
  'getReadingTimeSummary',
  'getScheduleLog',
  'getSetting',
  'getSharedShelves',
  'getShelfBooks',
  'getShelfById',
  'getSmtpSettings',
  'getSourceById',
  'getSourceByPath',
  'getSources',
  'getSuppressedBookIds',
  'getSuppressedBookSubquery',
  'getSuppressedBooks',
  'getTelegramBotUsername',
  'getTelegramSettings',
  'getUserActivityLog',
  'getUserBrowseViewPrefs',
  'getUserByEmail',
  'getUserByEreaderEmail',
  'getUserByResetEmail',
  'getUserByTelegramId',
  'getUserByUsername',
  'getUserContentLangsRaw',
  'getUserDownloadFormat',
  'getUserDownloadedBooks',
  'getUserHideRead',
  'getUserHomeLayoutRaw',
  'getUserReaderActivitySyncMeta',
  'getUserReadingStats',
  'getUserSentBooks',
  'getUserShelves',
  'getUserStats',
  'getUserTelegramDigest',
  'getUserYearReview',
  'getVisibleShelfBooks',
  'getVisibleShelfBooksCount',
  'getVisibleShelfById',
  'guestSamplesOnly',
  'hasAdminUser',
  'hasMovedFolderBookRefs',
  'initDb',
  'invalidateBooksFtsHealthCache',
  'invalidateReadCache',
  'invalidateSettingsCache',
  'isActiveBooksProjectionFresh',
  'isBackgroundMaintenanceBusy',
  'isBookInActiveView',
  'isBookSuppressed',
  'isBooksFtsUsable',
  'isBootFtsRecoveryPending',
  'isDbBreakdownFresh',
  'isEreaderEmailAllowedForUser',
  'isFtsRebuildActive',
  'isGuestReadingEnabled',
  'isOidcRegistrationBlocked',
  'isPasswordResetConfigured',
  'isPasswordResetEnabled',
  'isTelegramBotAllowedForUser',
  'linkOauthUser',
  'listTelegramAnnounceChats',
  'listUsers',
  'markDbBreakdownUnsupported',
  'migrateInpxToSources',
  'migrateReadingPositionToV4',
  'moveUserDataToBooks',
  'normalizeCalibreTagsMode',
  'normalizePasswordResetEmail',
  'normalizeReadingHistoryTimestamp',
  'normalizeTelegramId',
  'oidcAdminClaimMatches',
  'onCatalogLangsChange',
  'onViewRebuild',
  'opdsTitlePrefixCountsReady',
  'promoteUserToAdmin',
  'queryReaderAnnotations',
  'reattachDetachedUserData',
  'reattachMovedFolderUserData',
  'rebuildActiveBooksView',
  'rebuildBooksFtsFromContent',
  'rebuildBooksFtsFromContentSync',
  'recommendDbMemory',
  'recordReadingTime',
  'recordUserActivity',
  'recordUserDownload',
  'recordUserLogin',
  'refreshCatalogBookCounts',
  'registerTelegramChat',
  'releaseReadingPositionSession',
  'removeBookFromShelf',
  'removeBookRating',
  'removeTelegramChat',
  'replaceBookReviewPointersForSource',
  'replaceFlibustaAuthorShardsForSource',
  'resetDbPreparedStatements',
  'resolveOrProvisionOidcUser',
  'resolveSqlitePragmas',
  'resolveTelegramApiBase',
  'resolveTelegramRuntimeConfig',
  'resolveTelegramTokenForAdmin',
  'revokeOtherPasswordResetTokens',
  'runIntegrityCheck',
  'runWithForeignKeysOff',
  'sanitizeOidcUsername',
  'saveDbMemorySettings',
  'scheduleActiveBooksProjection',
  'scheduleBootFtsRecoveryIfNeeded',
  'seriesCoverBookIdsReady',
  'setBookRating',
  'setEreaderEmail',
  'setMeta',
  'setOidcSettings',
  'setPasswordResetSettings',
  'setReaderAnnotationsColorBulk',
  'setReadingGoal',
  'setReadingPositionCas',
  'setReadingPositionIdleSteal',
  'setSetting',
  'setSettingsChangedNotifier',
  'setShelfOnHome',
  'setShelfShared',
  'setSmtpSettings',
  'setTelegramSettings',
  'setUserAccountEmail',
  'setUserActivityAsyncMode',
  'setUserBrowseViewPrefs',
  'setUserContentLangsRaw',
  'setUserDownloadFormat',
  'setUserEreaderEmail',
  'setUserEreaderEmailAllowed',
  'setUserHideRead',
  'setUserHomeLayoutRaw',
  'setUserTelegramBotAllowed',
  'setUserTelegramDigest',
  'setUserTelegramId',
  'stashMovedFolderBookRef',
  'stashUserDataRefsForSource',
  'storeDbBreakdownFromStatRows',
  'suppressBook',
  'syncTelegramChatsFromLinkedUsers',
  'touchUserReaderRevision',
  'tryIdleWalTruncate',
  'unblockUser',
  'unlinkTelegram',
  'unlinkTelegramByTelegramId',
  'unsuppressAll',
  'unsuppressBook',
  'updateReaderAnnotation',
  'updateReaderBookmarkTitle',
  'updateShelf',
  'updateSource',
  'updateSourceBookCount',
  'updateSourceFlibustaSidecar',
  'updateSourceIndexedAt',
  'updateUser',
  'upsertBookReviewPointer',
  'upsertFlibustaAuthorPortrait',
  'upsertReadingHistoryEntry',
  'upsertUser',
  'validatePasswordResetToken',
  'writeLibraryStatsSnapshot'
];

before(() => {
  dbMod.initDb();
});

after(() => {
  stopQueryWorker();
  stopDbMaintenance();
});

test('src/db.js preserves 100% of expected public exports with no missing symbols', () => {
  const actual = Object.keys(dbMod).sort();
  const missing = EXPECTED_DB_EXPORTS.filter((name) => !(name in dbMod));
  assert.deepEqual(missing, [], `Missing exports from src/db.js: ${missing.join(', ')}`);
  assert.deepEqual(actual, EXPECTED_DB_EXPORTS);
});

test('decomposed src/db/* modules export expected factories/helpers without circular init issues', () => {
  assert.equal(typeof cryptoMod.encryptValue, 'function');
  assert.equal(typeof cryptoMod.decryptValue, 'function');
  assert.equal(dbMod.encryptValue, cryptoMod.encryptValue);
  assert.equal(dbMod.decryptValue, cryptoMod.decryptValue);

  assert.equal(typeof ftsMod.createFtsMaintenanceStore, 'function');
  assert.equal(typeof projectionMod.createActiveProjectionStore, 'function');
  assert.equal(typeof projectionMod.updateProjectedBookSql, 'function');
  assert.equal(typeof schemaIndexesMod.createSchemaIndexesStore, 'function');
});

test('crypto module round-trips secrets and handles edge cases', () => {
  assert.equal(dbMod.encryptValue(''), '');
  assert.equal(dbMod.decryptValue(''), '');
  assert.equal(dbMod.decryptValue('plain-text'), 'plain-text');

  const enc = dbMod.encryptValue('bot-secret-token-123');
  assert.notEqual(enc, 'bot-secret-token-123');
  assert.equal(enc.split(':').length, 3);
  assert.equal(dbMod.decryptValue(enc), 'bot-secret-token-123');
  assert.equal(dbMod.decryptValue('00:00:00'), '');
});

test('schema-indexes module handles exclusive lock, fast import refcount, WAL skip, and integrity check', () => {
  assert.equal(dbMod.getActiveOperation(), null);
  dbMod.beginExclusiveOperation('indexing');
  assert.equal(dbMod.getActiveOperation(), 'indexing');
  assert.throws(() => dbMod.beginExclusiveOperation('deleting'), /indexing is already in progress/);
  dbMod.endExclusiveOperation('indexing');
  assert.equal(dbMod.getActiveOperation(), null);

  const beforeSync = dbMod.db.pragma('synchronous', { simple: true });
  const beforeBusy = dbMod.db.pragma('busy_timeout', { simple: true });
  dbMod.beginFastSqliteImport();
  dbMod.beginFastSqliteImport();
  assert.equal(dbMod.db.pragma('busy_timeout', { simple: true }), 120000);
  dbMod.endFastSqliteImport();
  assert.equal(dbMod.db.pragma('busy_timeout', { simple: true }), 120000);
  dbMod.endFastSqliteImport();
  assert.equal(dbMod.db.pragma('synchronous', { simple: true }), beforeSync);
  assert.equal(dbMod.db.pragma('busy_timeout', { simple: true }), beforeBusy);

  assert.equal(dbMod.tryIdleWalTruncate().skipped, true);
  assert.equal(dbMod.compactWalExclusive().skipped, true);
  assert.equal(dbMod.runIntegrityCheck().ok, true);
});

test('fts-maintenance module manages triggers, status, lock claims, and sync rebuild', () => {
  dbMod.ensureBooksFtsTriggers();
  dbMod.db.prepare(`
    INSERT OR REPLACE INTO books(id, title, title_search, authors_search, deleted)
    VALUES('decomp-fts-1', 'Decomposition Test', 'decomposition test', 'author name', 0)
  `).run();

  const status = dbMod.getBooksFtsStatus({ force: true });
  assert.equal(status.status, 'ok');
  assert.equal(dbMod.isBooksFtsUsable(), true);

  const lock = dbMod.claimFtsRebuild({ indexing: true });
  assert.ok(lock);
  assert.equal(dbMod.isFtsRebuildActive(), true);
  assert.equal(dbMod.claimFtsRebuild({ indexing: true }), null);
  lock.release();
  assert.equal(dbMod.isFtsRebuildActive(), false);

  dbMod.rebuildBooksFtsFromContentSync();
  const hit = dbMod.db.prepare(`SELECT id FROM books_fts WHERE books_fts MATCH 'decomposition'`).get();
  assert.equal(hit?.id, 'decomp-fts-1');
});

test('active-projection module tracks fingerprint, freshness, and view rebuild callbacks', async () => {
  let resetCount = 0;
  dbMod.onViewRebuild(() => { resetCount += 1; });

  assert.ok(dbMod.getActiveBooksProjectionFingerprint().startsWith('v1\n'));
  const fresh = await dbMod.ensureActiveBooksProjection();
  assert.equal(fresh, true);
  assert.equal(dbMod.isActiveBooksProjectionFresh(), true);

  await dbMod.rebuildActiveBooksView();
  assert.ok(resetCount >= 1);
  assert.equal(dbMod.isActiveBooksProjectionFresh(), true);
});
