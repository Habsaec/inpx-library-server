/**
 * JSON API профиля пользователя (мобильные клиенты).
 */
import { readingDay } from '../db/reading-time.js';
import { requireApiAuth } from '../middleware/auth.js';
import {
  getUserStats, getReadingTimeSummary, getAllReaderBookmarks, getAllReaderAnnotations, getUserByUsername,
  getUserHideRead, setUserHideRead, getUserDownloadFormat, setUserDownloadFormat,
  getUserTelegramDigest, setUserTelegramDigest
} from '../db.js';
import { getReadingHistory } from '../inpx.js';
import { formatAuthorLabel } from '../genre-map.js';
import { invalidateUserPageCaches } from '../services/cache.js';
import { getUserHomeLayout, setUserHomeLayout } from '../home-layout.js';
import { getConfiguredDownloadFormats, isDownloadFormatEnabled } from '../download-formats.js';
import { runWriteWithRetry } from '../services/db-write-queue.js';
import { asyncHandler } from '../utils/async-handler.js';

/** Per-account switches shared by the web UI and the Android app. */
export function readUserPreferences(username) {
  return {
    hideRead: getUserHideRead(username),
    downloadFormat: getUserDownloadFormat(username),
    telegramDigest: getUserTelegramDigest(username),
    homeLayout: getUserHomeLayout(username),
    // Additive: formats the server offers for FB2 books right now (admin-disabled ones and
    // conversions without fb2cng left out) — the app warns when its «Формат скачивания» is not among them.
    availableDownloadFormats: getConfiguredDownloadFormats().filter(isDownloadFormatEnabled)
  };
}

/**
 * @param {import('express').Application} app
 */
export function registerProfileApiRoutes(app) {
  app.get('/api/profile', requireApiAuth, (req, res) => {
    const username = req.user.username;
    res.json({
      user: {
        username,
        role: req.user.role || 'user',
        email: getUserByUsername(username)?.email || '',
        ...readUserPreferences(username)
      },
      userStats: {
        ...getUserStats(username),
        readingTime: getReadingTimeSummary(username, { today: readingDay(req) })
      },
      recentBooks: getReadingHistory(username, 10).map((item) => ({
        ...item,
        authorsDisplay: formatAuthorLabel(item.authors)
      })),
      readerBookmarks: getAllReaderBookmarks(username, 20),
      readerAnnotations: getAllReaderAnnotations(username, 20)
    });
  });

  /* { hideRead, downloadFormat, telegramDigest, homeLayout } — POST takes any subset. */
  app.get('/api/preferences', requireApiAuth, (req, res) => {
    res.json(readUserPreferences(req.user.username));
  });

  app.post('/api/preferences', requireApiAuth, asyncHandler(async (req, res) => {
    const username = req.user.username;
    const body = req.body || {};
    if (body.hideRead !== undefined) {
      await runWriteWithRetry(() => setUserHideRead(username, body.hideRead === true || body.hideRead === 1 || body.hideRead === '1' || body.hideRead === 'true'));
      invalidateUserPageCaches(username);
    }
    if (body.downloadFormat !== undefined) {
      await runWriteWithRetry(() => setUserDownloadFormat(username, body.downloadFormat));
    }
    if (body.homeLayout !== undefined) {
      await runWriteWithRetry(() => setUserHomeLayout(username, body.homeLayout));
    }
    if (body.telegramDigest !== undefined) {
      await runWriteWithRetry(() => setUserTelegramDigest(username, body.telegramDigest === true || body.telegramDigest === 1 || body.telegramDigest === '1' || body.telegramDigest === 'true'));
    }
    res.json(readUserPreferences(username));
  }));
}
