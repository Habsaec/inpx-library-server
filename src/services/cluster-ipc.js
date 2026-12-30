/**
 * Cluster worker IPC broadcast helpers and message handler.
 * Extracted from src/server.js to keep server bootstrap concise and testable.
 */
import cluster from 'node:cluster';

/**
 * Send an IPC broadcast message from a cluster worker to the primary process.
 * Returns true if the message was queued, false in single-process or disconnected state.
 */
export function broadcastWorkerMessage(type, payload = null, {
  isWorker = cluster.isWorker,
  targetProcess = process
} = {}) {
  if (!isWorker || !targetProcess?.connected || typeof targetProcess.send !== 'function') {
    return false;
  }
  const message = payload && typeof payload === 'object' ? { ...payload, type } : { type };
  targetProcess.send(message, () => {});
  return true;
}

/**
 * Broadcast a targeted `book-edited` invalidation message to cluster peers.
 * Unlike `settings-changed`, this only clears caches affected by a single book edit
 * without restarting the scan scheduler or evicting unrelated users' personal read caches.
 */
export function broadcastBookEdited({ bookId = '', file = '' } = {}, options) {
  return broadcastWorkerMessage('book-edited', {
    bookId: bookId ? String(bookId) : '',
    file: file ? String(file) : ''
  }, options);
}

/**
 * Coalesce multiple setSetting() writes within the same event-loop tick into one
 * `settings-changed` IPC broadcast to peer workers.
 */
export function createSettingsBroadcastScheduler({
  send = broadcastWorkerMessage,
  isWorker = cluster.isWorker,
  targetProcess = process
} = {}) {
  let scheduled = false;
  return function scheduleSettingsChangedBroadcast() {
    if (!isWorker || !targetProcess?.connected || scheduled) return false;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      send('settings-changed');
    });
    return true;
  };
}

/**
 * Build the cluster worker IPC message handler for cache, settings, auth,
 * indexing, restore, appearance, and shutdown notifications.
 */
export function createClusterIpcMessageHandler(deps) {
  const {
    handleShutdownSignal,
    invalidateSessionUserCache,
    invalidateDeviceMetaKey,
    invalidateReadCache,
    invalidateUserPageCaches,
    invalidateRecommendationsCache,
    invalidateIndexedCatalog,
    invalidateCoverDependentCaches,
    scheduleCollectionsMatch,
    cacheRegistry,
    invalidateSettingsCache,
    reloadRuntimeSettingsFromDb,
    getSetting,
    setSiteName,
    setAllowAnonymousDownload,
    setDefaultLocale,
    invalidateAllRecommendations,
    markLibraryDedupProjectionStale,
    clearArchiveReadCaches,
    clearWarmSearchBooksPages,
    restartScanScheduler,
    invalidateUiCustomizationCache,
    clearPageDataCache,
    invalidateBookDetails,
    invalidateArchiveReadCache,
    clearKosyncXmlCache,
    invalidateCoverThumbCaches,
    clearCardHtmlCache
  } = deps;

  return function handleClusterIpcMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'shutdown') {
      handleShutdownSignal(message.signal || 'SIGTERM');
      return;
    }
    if (message.type === 'auth-invalidated') {
      if (message.username) invalidateSessionUserCache(message.username);
      if (typeof message.key === 'string') invalidateDeviceMetaKey(message.key);
      return;
    }
    if (message.type === 'user-read-changed') {
      const username = String(message.username || '').trim();
      if (username) {
        invalidateReadCache(username);
        invalidateUserPageCaches(username);
        invalidateRecommendationsCache(username);
      }
      return;
    }
    if (message.type === 'catalog-indexed') {
      invalidateIndexedCatalog();
      /* A follower's index pass also changes book ids; the leader must rematch collections. */
      scheduleCollectionsMatch();
      return;
    }
    if (message.type === 'collections-rematch') {
      scheduleCollectionsMatch({ immediate: Boolean(message.immediate) });
      return;
    }
    if (message.type === 'cache-invalidate') {
      if (message.username) {
        cacheRegistry.invalidateUser(message.username, { tags: message.tags });
      } else if (message.tags) {
        cacheRegistry.invalidateByTags(message.tags);
      }
      return;
    }
    if (message.type === 'cover-tools-installed' || message.type === 'cover-cache-invalidated') {
      invalidateCoverDependentCaches();
      return;
    }
    if (message.type === 'settings-changed') {
      invalidateSettingsCache();
      /* Process-global delivery settings do not call getSetting() per request, so a peer
         must reload them from the just-changed DB values before handling the next download. */
      reloadRuntimeSettingsFromDb();
      setAllowAnonymousDownload(getSetting('allow_anonymous_download') === '1');
      invalidateAllRecommendations();
      invalidateReadCache();
      markLibraryDedupProjectionStale();
      clearArchiveReadCaches();
      clearWarmSearchBooksPages();
      restartScanScheduler();
      cacheRegistry.invalidateByTag('settings');
      return;
    }
    if (message.type === 'portable-restore') {
      /* The restoring worker rebuilt the shared view/projection and wrote settings; peers must
         reload process globals and drop username/read/paging caches too (not just getSetting). */
      invalidateSettingsCache();
      reloadRuntimeSettingsFromDb();
      setSiteName(getSetting('site_name'));
      setAllowAnonymousDownload(getSetting('allow_anonymous_download') === '1');
      setDefaultLocale(getSetting('default_locale'));
      invalidateUiCustomizationCache();
      cacheRegistry.invalidateByTag('auth');
      invalidateReadCache();
      invalidateAllRecommendations();
      invalidateIndexedCatalog();
      restartScanScheduler();
      return;
    }
    if (message.type === 'book-edited') {
      markLibraryDedupProjectionStale?.();
      const bookId = typeof message.bookId === 'string' ? message.bookId : '';
      const file = typeof message.file === 'string' ? message.file : '';
      if (bookId) {
        if (typeof invalidateBookDetails === 'function') {
          invalidateBookDetails(bookId);
        } else {
          import('../routes/library/book-media.js').then((m) => m.invalidateBookDetails?.(bookId)).catch(() => {});
        }
        if (typeof invalidateCoverThumbCaches === 'function') {
          invalidateCoverThumbCaches(bookId);
        } else {
          import('./cover.js').then((m) => m.invalidateCoverThumbCaches?.(bookId)).catch(() => {});
        }
      }
      if (file) {
        if (typeof invalidateArchiveReadCache === 'function') {
          invalidateArchiveReadCache(file);
        } else {
          import('../archives.js').then((m) => m.invalidateArchiveReadCache?.(file)).catch(() => {});
        }
      }
      if (typeof clearKosyncXmlCache === 'function') {
        clearKosyncXmlCache(file || undefined);
      } else {
        import('./kosync-position-bridge.js').then((m) => m.clearKosyncXmlCache?.(file || undefined)).catch(() => {});
      }
      clearPageDataCache?.();
      if (typeof clearCardHtmlCache === 'function') {
        clearCardHtmlCache();
      } else {
        import('../templates/shared.js').then((m) => m.clearCardHtmlCache?.()).catch(() => {});
      }
      return;
    }
    if (message.type === 'appearance-changed') {
      invalidateSettingsCache();
      invalidateUiCustomizationCache();
      clearPageDataCache();
    }
  };
}

/**
 * Attach the cluster IPC listener when running inside a cluster worker.
 * Returns a detach function (no-op in single-process mode).
 */
export function installClusterIpcListener(deps, {
  isWorker = cluster.isWorker,
  targetProcess = process
} = {}) {
  if (!isWorker || typeof targetProcess?.on !== 'function') {
    return () => {};
  }
  const handler = createClusterIpcMessageHandler(deps);
  targetProcess.on('message', handler);
  return () => {
    if (typeof targetProcess.off === 'function') {
      targetProcess.off('message', handler);
    } else if (typeof targetProcess.removeListener === 'function') {
      targetProcess.removeListener('message', handler);
    }
  };
}
