/**
 * Book recommendation engine.
 * Builds personalized recommendations based on favorites, history, and bookmarks.
 */
import {
  getBooksByFacet,
  getBooksByFacetLight,
  getReadingHistory,
  getFavoriteAuthorsLight,
  getFavoriteSeriesLight,
  getBookmarks,
  getReadBooks,
  splitAuthorValues,
  parseGenreList,
  parseGenreMode,
  parseHasSeries,
  listGenresForBookIds,
  getNotRecommendedAuthors,
  authorMatchKey
} from '../inpx.js';
import { db, getReadBookIdSet, getUserDownloadedBooks, getUserSentBooks, onViewRebuild, getMeta, setMeta } from '../db.js';
import { t } from '../i18n.js';

const RECS_CACHE_TTL_MS = 10 * 60_000;
/* After the TTL a pool is still served for this long while a fresh one is built in the background: an OPDS client
   cannot refresh itself like the site's «подбираем…» page, so a cold pool meant an empty feed. */
const RECS_STALE_MS = 6 * 60 * 60_000;
const RECS_CACHE_MAX = 100;
const RECS_CACHE_EVICT = 10;
const recommendedViewCache = new Map();

/*
 * Глобальный кеш для лёгких фасетных выборок (жанры, серии, авторы).
 * Общий между пользователями — один и тот же жанр запрашивается один раз.
 */
const FACET_CACHE_TTL_MS = 5 * 60_000;
const facetBooksCache = new Map();
function readFacetCache(key) {
  const entry = facetBooksCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > FACET_CACHE_TTL_MS) { facetBooksCache.delete(key); return null; }
  return entry.value;
}
function writeFacetCache(key, value) {
  facetBooksCache.set(key, { value, ts: Date.now() });
  if (facetBooksCache.size > 500) {
    let evicted = 0;
    for (const k of facetBooksCache.keys()) {
      facetBooksCache.delete(k);
      if (++evicted >= 50) break;
    }
  }
}

/*
 * Фиксированные pageSize для каждого типа фасетного запроса.
 * Единый размер гарантирует попадание в мемо: один и тот же жанр/серия,
 * встретившийся у прочитанных, в истории и в закладках, запрашивается ровно один раз.
 */
const SERIES_PAGE = 8;
const GENRE_PAGE = 8;

function pickFirstAuthor(authors = '') {
  return splitAuthorValues(authors)[0] || '';
}

const STOP_GENRE_PATTERNS = ['самиздат', 'сетевая литература', 'network_literature', 'сетевое', 'библиотека', 'антология', 'сборник', 'другое'];

function isStopGenre(g) {
  const s = String(g || '').trim().toLowerCase();
  if (!s) return true;
  for (const p of STOP_GENRE_PATTERNS) {
    if (s.includes(p)) return true;
  }
  return false;
}

function firstGenreValue(value = '') {
  return String(value).split(/[:,;]/).map((s) => s.trim()).filter((g) => !isStopGenre(g)).find(Boolean) || '';
}

function extractGenres(value = '', maxPerBook = 3) {
  return String(value).split(/[:,;]/)
    .map((s) => s.trim())
    .filter((g) => g && !isStopGenre(g))
    .slice(0, maxPerBook);
}

function dedupeBooks(items, excludeIds) {
  const seen = new Set();
  const excluded = excludeIds instanceof Set || excludeIds instanceof Map ? excludeIds : new Set(excludeIds ?? []);
  return items.filter((item) => {
    if (!item?.id || excluded.has(item.id) || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function writeTimedCache(store, key, value) {
  store.set(key, { value, expiresAt: Date.now() + RECS_CACHE_TTL_MS });
  if (store.size > RECS_CACHE_MAX) {
    /* Удаляем пачку самых старых записей (в порядке вставки) */
    let evicted = 0;
    for (const k of store.keys()) {
      store.delete(k);
      if (++evicted >= RECS_CACHE_EVICT) break;
    }
  }
}

/**
 * Извлечь доминирующие жанры из набора книг.
 * Считает частоту каждого жанра; возвращает только те, что встречаются
 * минимум у minCount книг, отсортированные по убыванию частоты.
 * Если таких нет — возвращает топ-1 по частоте (fallback).
 */
function collectGenres(books, maxGenres = 6, minCount = 2) {
  const freq = new Map();
  for (const book of books) {
    for (const g of extractGenres(book.genres, 3)) {
      freq.set(g, (freq.get(g) || 0) + 1);
    }
  }
  const sorted = [...freq.entries()].sort((a, b) => b[1] - a[1]);
  const dominant = sorted.filter(([, count]) => count >= minCount);
  /* Если ни один жанр не набрал minCount — берём самый частый как fallback */
  const result = dominant.length ? dominant : sorted.slice(0, 1);
  return result.slice(0, maxGenres).map(([genre]) => genre);
}

/** Бонус за рейтинг: книги с высоким libRate получают доп. вес */
function ratingBonus(item) {
  const rate = Number(item?.libRate) || 0;
  if (rate >= 5) return 4;
  if (rate >= 4) return 2;
  if (rate >= 3) return 1;
  return 0;
}

/* ── Core recommendation builder ── */

/** Отдать event loop другим запросам между порциями вычислений */
function yieldTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Асинхронная версия buildRecommendations: между каждым SQL-запросом
 * отдаёт event loop через setImmediate, не блокируя сервер.
 * Глобальный кеш фасетов + дедупликация уникальных жанров/серий
 * сокращают количество SQL с ~100 до ~20.
 */
async function buildRecommendationsAsync(username, limit = 48) {
  /* Для вкуса нужны и прочитанные — не фильтруем read_books. */
  const history = getReadingHistory(username, 24, { excludeRead: false });
  const favoriteAuthors = getFavoriteAuthorsLight(username, 12);
  const favoriteSeries = getFavoriteSeriesLight(username, 12);
  await yieldTick();

  const bookmarkItems = getBookmarks(username, 'date', 50);
  const readBooks = getReadBooks(username, 'date', 50);
  const readBookIds = getReadBookIdSet(username);
  const downloadedBooks = getUserDownloadedBooks(username, 50);
  const sentBooks = getUserSentBooks(username, 50);
  /* Both are «owned» books: they feed the taste and must not be recommended back. */
  const savedBooks = [...new Map([...downloadedBooks, ...sentBooks].map((b) => [b.id, b])).values()];
  await yieldTick();

  const excludeIds = new Set([
    ...readBookIds,
    ...history.map((h) => h.id),
    ...bookmarkItems.map((b) => b.id),
    ...savedBooks.map((d) => d.id)
  ]);
  /* «Не рекомендовать»: a book with any such author never enters the pool, nor is the author a signal. */
  const blockedAuthorKeys = new Set(getNotRecommendedAuthors(username).map((a) => authorMatchKey(a.name)).filter(Boolean));
  const isBlockedAuthor = (name) => blockedAuthorKeys.size > 0 && blockedAuthorKeys.has(authorMatchKey(name));
  const hasBlockedAuthor = (authors) => blockedAuthorKeys.size > 0 && splitAuthorValues(authors).some(isBlockedAuthor);
  const favoriteAuthorNames = new Set(favoriteAuthors.map((a) => a.name));
  const favoriteSeriesNames = new Set(favoriteSeries.map((s) => s.name));

  const scored = new Map();

  const getFacetBooks = (facet, value, pageSize, sort) => {
    const key = `${facet}|${value}|${pageSize}|${sort}`;
    const cached = readFacetCache(key);
    if (cached) return cached;
    const items = getBooksByFacetLight(facet, value, pageSize, sort);
    writeFacetCache(key, items);
    return items;
  };

  const addItems = (items, weight) => {
    for (const item of items) {
      if (!item?.id || excludeIds.has(item.id)) continue;
      if ((Number(item?.libRate) || 0) < 3) continue;
      if (hasBlockedAuthor(item.authors)) continue;
      let bonus = ratingBonus(item);
      if (favoriteAuthorNames.has(pickFirstAuthor(item.authors))) bonus += 3;
      if (item.series && favoriteSeriesNames.has(item.series)) bonus += 2;
      const existing = scored.get(item.id);
      if (existing) { existing.score += weight + bonus; continue; }
      scored.set(item.id, { item, score: weight + bonus });
    }
  };

  /*
   * Жанровые сигналы из уже загруженных данных (0 SQL).
   * Fallback на избранных авторов/серии, если read/history/bookmarks пусты.
   */
  let signalGenres = collectGenres([
    ...readBooks.slice(0, 10),
    ...history.slice(0, 8),
    ...bookmarkItems.slice(0, 8),
    ...savedBooks.slice(0, 8)
  ], 12, 2);

  /* Если пользователь не оставлял следов — берём жанры из книг избранных авторов/серий */
  if (signalGenres.length === 0) {
    for (const author of favoriteAuthors.slice(0, 5)) {
      const authorBooks = getFacetBooks('authors', author.name, 3, 'rating');
      signalGenres.push(...collectGenres(authorBooks, 4, 2));
      await yieldTick();
    }
    for (const series of favoriteSeries.slice(0, 5)) {
      const seriesBooks = getFacetBooks('series', series.name, 3, 'recent');
      signalGenres.push(...collectGenres(seriesBooks, 4, 2));
      await yieldTick();
    }
    signalGenres = [...new Set(signalGenres)].slice(0, 12);
  }

  const signalGenreSet = new Set(signalGenres);

  for (const genre of signalGenres) {
    addItems(getFacetBooks('genres', genre, GENRE_PAGE, 'rating'), 7);
    await yieldTick();
  }
  await yieldTick();

  /* Книги избранных авторов — сильный персональный сигнал */
  for (const author of favoriteAuthors.slice(0, 8)) {
    if (isBlockedAuthor(author.name)) continue;
    addItems(getFacetBooks('authors', author.name, 4, 'rating'), 9);
    await yieldTick();
  }

  /* Книги избранных серий */
  for (const series of favoriteSeries.slice(0, 8)) {
    addItems(getFacetBooks('series', series.name, SERIES_PAGE, 'recent'), 5);
    await yieldTick();
  }
  await yieldTick();

  /* Прочитанные книги — уникальные серии/жанры/авторы (жанры только вне signalGenres) */
  const readSeriesSet = new Set();
  const readGenreSet = new Set();
  const readAuthorSet = new Set();
  for (const item of readBooks.slice(0, 15)) {
    if (item.series) readSeriesSet.add(item.series);
    const firstAuthor = pickFirstAuthor(item.authors);
    if (firstAuthor && !favoriteAuthorNames.has(firstAuthor) && !isBlockedAuthor(firstAuthor))readAuthorSet.add(firstAuthor);
    for (const g of extractGenres(item.genres, 2)) {
      if (!signalGenreSet.has(g)) readGenreSet.add(g);
    }
  }
  for (const series of readSeriesSet) {
    addItems(getFacetBooks('series', series, SERIES_PAGE, 'recent'), 8);
    await yieldTick();
  }
  for (const author of readAuthorSet) {
    addItems(getFacetBooks('authors', author, 4, 'rating'), 6);
    await yieldTick();
  }
  for (const genre of readGenreSet) {
    addItems(getFacetBooks('genres', genre, GENRE_PAGE, 'rating'), 5);
    await yieldTick();
  }
  await yieldTick();

  /* История — уникальные серии/жанры/авторы (жанры только вне signalGenres) */
  const histSeriesSet = new Set();
  const histGenreSet = new Set();
  const histAuthorSet = new Set();
  for (const item of history.slice(0, 12)) {
    if (item.series) histSeriesSet.add(item.series);
    const firstAuthor = pickFirstAuthor(item.authors);
    if (firstAuthor && !favoriteAuthorNames.has(firstAuthor) && !isBlockedAuthor(firstAuthor))histAuthorSet.add(firstAuthor);
    for (const g of extractGenres(item.genres, 2)) {
      if (!signalGenreSet.has(g)) histGenreSet.add(g);
    }
  }
  for (const series of histSeriesSet) {
    addItems(getFacetBooks('series', series, SERIES_PAGE, 'recent'), 6);
    await yieldTick();
  }
  for (const author of histAuthorSet) {
    addItems(getFacetBooks('authors', author, 4, 'rating'), 4);
    await yieldTick();
  }
  for (const genre of histGenreSet) {
    addItems(getFacetBooks('genres', genre, GENRE_PAGE, 'rating'), 3);
    await yieldTick();
  }
  await yieldTick();

  /* Закладки — уникальные серии/жанры/авторы (жанры только вне signalGenres) */
  const bmSeriesSet = new Set();
  const bmGenreSet = new Set();
  const bmAuthorSet = new Set();
  for (const item of bookmarkItems.slice(0, 12)) {
    if (item.series) bmSeriesSet.add(item.series);
    const firstAuthor = pickFirstAuthor(item.authors);
    if (firstAuthor && !favoriteAuthorNames.has(firstAuthor) && !isBlockedAuthor(firstAuthor))bmAuthorSet.add(firstAuthor);
    for (const g of extractGenres(item.genres, 2)) {
      if (!signalGenreSet.has(g)) bmGenreSet.add(g);
    }
  }
  for (const series of bmSeriesSet) {
    addItems(getFacetBooks('series', series, SERIES_PAGE, 'recent'), 4);
    await yieldTick();
  }
  for (const author of bmAuthorSet) {
    addItems(getFacetBooks('authors', author, 4, 'rating'), 3);
    await yieldTick();
  }
  for (const genre of bmGenreSet) {
    addItems(getFacetBooks('genres', genre, GENRE_PAGE, 'rating'), 2);
    await yieldTick();
  }

  /* Скачанные/отправленные книги — для тех, кто читает во внешней читалке */
  const dlSeriesSet = new Set();
  const dlAuthorSet = new Set();
  const dlGenreSet = new Set();
  for (const item of savedBooks.slice(0, 16)) {
    if (item.series && !bmSeriesSet.has(item.series) && !readSeriesSet.has(item.series)) dlSeriesSet.add(item.series);
    const firstAuthor = pickFirstAuthor(item.authors);
    if (firstAuthor && !favoriteAuthorNames.has(firstAuthor) && !bmAuthorSet.has(firstAuthor) && !isBlockedAuthor(firstAuthor)) dlAuthorSet.add(firstAuthor);
    for (const g of extractGenres(item.genres, 2)) {
      if (!signalGenreSet.has(g) && !bmGenreSet.has(g)) dlGenreSet.add(g);
    }
  }
  for (const series of dlSeriesSet) {
    addItems(getFacetBooks('series', series, SERIES_PAGE, 'recent'), 4);
    await yieldTick();
  }
  for (const author of dlAuthorSet) {
    addItems(getFacetBooks('authors', author, 4, 'rating'), 3);
    await yieldTick();
  }
  for (const genre of dlGenreSet) {
    addItems(getFacetBooks('genres', genre, GENRE_PAGE, 'rating'), 2);
    await yieldTick();
  }

  const weighted = [...scored.values()]
    .sort((a, b) => b.score - a.score);

  /* Перемешиваем книги с одинаковым скором для разнообразия при каждом обновлении кеша */
  let wi = 0;
  while (wi < weighted.length) {
    let wj = wi;
    while (wj < weighted.length && weighted[wj].score === weighted[wi].score) wj++;
    for (let wk = wj - 1; wk > wi; wk--) {
      const wm = wi + Math.floor(Math.random() * (wk - wi + 1));
      [weighted[wk], weighted[wm]] = [weighted[wm], weighted[wk]];
    }
    wi = wj;
  }

  return dedupeBooks(weighted.map((e) => e.item).slice(0, limit), excludeIds);
}

let _globalGen = 0;
const _userGen = new Map();

export function invalidateRecommendationsCache(username) {
  const key = String(username || '').trim();
  if (key) {
    recommendedViewCache.delete(key);
    _userGen.set(key, (_userGen.get(key) || 0) + 1);
    _buildPromises.delete(key);
  }
}

export function invalidateAllRecommendations() {
  _globalGen += 1;
  recommendedViewCache.clear();
  /* The pool is built from these shared facet picks; without dropping them a rebuilt pool
     still contains books of a source just disabled/deleted. */
  facetBooksCache.clear();
  _buildPromises.clear();
  scheduleRecommendationPrewarm(30_000);
}

/* Сбрасываем кеши при rebuild view — active_books меняется, фасетные данные устаревают */
onViewRebuild(() => {
  _globalGen += 1;
  recommendedViewCache.clear();
  facetBooksCache.clear();
  _buildPromises.clear();
  scheduleRecommendationPrewarm(30_000);
});

/* Множество username, для которых сейчас идёт фоновое вычисление */
const _computingSet = new Set();

/* username → promise of the pool being built (single-flight per user). */
const _buildPromises = new Map();

function scheduleRecommendationBuild(username) {
  const pending = _buildPromises.get(username);
  if (pending) return pending;
  const startGlobal = _globalGen;
  const startUser = _userGen.get(username) || 0;
  _computingSet.add(username);
  const job = buildRecommendationsAsync(username, 72)
    .then((recommended) => {
      if (_globalGen === startGlobal && (_userGen.get(username) || 0) === startUser) {
        writeTimedCache(recommendedViewCache, username, recommended);
      }
      return recommended;
    })
    .catch((err) => { console.error('[recommendations] build failed for', username, err.message); return null; })
    .finally(() => {
      _computingSet.delete(username);
      if (_buildPromises.get(username) === job) _buildPromises.delete(username);
    });
  _buildPromises.set(username, job);
  return job;
}

/** The user's pool: fresh, or stale (≤ RECS_STALE_MS past its TTL — then a rebuild is scheduled), or null. */
function readRecommendedPool(username) {
  const item = recommendedViewCache.get(username);
  if (!item) return null;
  const now = Date.now();
  if (now <= item.expiresAt) return item.value;
  if (now - item.expiresAt <= RECS_STALE_MS) {
    scheduleRecommendationBuild(username);
    return item.value;
  }
  recommendedViewCache.delete(username);
  return null;
}

/* ── Prebuilt pools ────────────────────────────────────────────────────────────────────────────────
   Users who opened recommendations in the last week (meta `recs_prewarm_users`, ≤ 50, written at most every
   10 min) get their pool built 2 min after boot and 30 s after a catalog change, one user at a time, so the
   site and OPDS usually open them at once. Each process (cluster worker) keeps its own pool. */
const PREWARM_META_KEY = 'recs_prewarm_users';
const PREWARM_MAX_USERS = 50;
const PREWARM_ACTIVE_MS = 7 * 24 * 60 * 60_000;
let _prewarmUsers = null;
let _prewarmSavedAt = 0;
let _prewarmTimer = null;
let _prewarmRunning = false;

function loadPrewarmUsers() {
  if (_prewarmUsers) return _prewarmUsers;
  _prewarmUsers = new Map();
  try {
    const raw = JSON.parse(getMeta(PREWARM_META_KEY) || '{}');
    for (const [name, at] of Object.entries(raw || {})) {
      if (typeof name === 'string' && Number(at) > 0) _prewarmUsers.set(name, Number(at));
    }
  } catch { /* corrupt meta → start empty */ }
  return _prewarmUsers;
}

function noteRecommendationUser(username) {
  const users = loadPrewarmUsers();
  const isNew = !users.has(username);
  users.set(username, Date.now());
  if (!isNew && Date.now() - _prewarmSavedAt < 10 * 60_000) return;
  const cutoff = Date.now() - PREWARM_ACTIVE_MS;
  const kept = [...users.entries()].filter(([, at]) => at >= cutoff).sort((a, b) => b[1] - a[1]).slice(0, PREWARM_MAX_USERS);
  _prewarmUsers = new Map(kept);
  _prewarmSavedAt = Date.now();
  try { setMeta(PREWARM_META_KEY, JSON.stringify(Object.fromEntries(kept))); } catch { /* read-only / busy: memory still works */ }
}

/** Build the pools of the recent users in the background (debounced; sequential). */
export function scheduleRecommendationPrewarm(delayMs = 30_000) {
  if (_prewarmTimer) clearTimeout(_prewarmTimer);
  _prewarmTimer = setTimeout(async () => {
    _prewarmTimer = null;
    if (_prewarmRunning) return;
    _prewarmRunning = true;
    try {
      const cutoff = Date.now() - PREWARM_ACTIVE_MS;
      const names = [...loadPrewarmUsers().entries()].filter(([, at]) => at >= cutoff).sort((a, b) => b[1] - a[1]).map(([n]) => n);
      for (const name of names) {
        const item = recommendedViewCache.get(name);
        if (item && Date.now() <= item.expiresAt) continue;
        await scheduleRecommendationBuild(name);
      }
    } finally {
      _prewarmRunning = false;
    }
  }, Math.max(0, delayMs));
  _prewarmTimer.unref?.();
}

/**
 * Like getRecommendedLibraryView, but a cold pool is awaited (≤ waitMs) instead of answered empty — for clients
 * that cannot refresh a «подбираем…» page (OPDS). A stale pool is served at once (and refreshed in the background).
 */
export async function getRecommendedLibraryViewAsync(opts = {}, { waitMs = 20_000 } = {}) {
  const username = String(opts.username || '').trim();
  if (!username) return { total: 0, items: [], computing: false };
  if (!readRecommendedPool(username)) {
    noteRecommendationUser(username);
    let timer = null;
    await Promise.race([
      scheduleRecommendationBuild(username),
      new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, waitMs)); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
  }
  return getRecommendedLibraryView(opts);
}

/** Additive catalog filters over an in-memory recommendation pool. */
function filterRecommendedPool(books, { genre = '', genreMode = 'or', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null } = {}) {
  if (!Array.isArray(books) || books.length === 0) return [];
  const genres = parseGenreList(genre);
  const language = String(lang || '').trim().toLowerCase();
  const langSet = Array.isArray(langs)
    ? new Set(langs.map((code) => String(code || '').trim().toLowerCase()).filter((code) => /^[a-z]{2,8}$/.test(code)))
    : new Set();
  const fmt = String(format || '').trim().toLowerCase();
  const rate = Math.floor(Number(minRate) || 0);
  const seriesFlag = hasSeries === 0 || hasSeries === 1 ? hasSeries : parseHasSeries(hasSeries);
  const y = Number(year) || 0;
  const hasYear = y >= 1800 && y <= 2100;

  let list = books;
  if (Array.isArray(langs) && langs.length && !langSet.size) {
    return [];
  }
  if (language) {
    list = list.filter((b) => String(b?.lang || '').toLowerCase() === language);
  } else if (langSet.size) {
    list = list.filter((b) => langSet.has(String(b?.lang || '').toLowerCase()));
  }
  if (rate >= 1) {
    list = list.filter((b) => (Number(b?.libRate) || 0) >= rate);
  }
  if (fmt) {
    list = list.filter((b) => String(b?.ext || '').toLowerCase() === fmt);
  }
  if (seriesFlag === 1 || seriesFlag === 0) {
    list = list.filter((b) => {
      const has = Boolean(
        (Array.isArray(b?.seriesList) && b.seriesList.length > 0) ||
        String(b?.series || '').trim()
      );
      return seriesFlag === 1 ? has : !has;
    });
  }
  if (genres.length && list.length) {
    const idPh = list.map(() => '?').join(',');
    const genrePh = genres.map(() => '?').join(',');
    const ids = list.map((b) => b.id);
    const mode = parseGenreMode(genreMode);
    const rows = mode === 'and' && genres.length > 1
      ? db.prepare(`
          SELECT bg.book_id AS id
          FROM book_genres bg
          JOIN genres_catalog g ON g.id = bg.genre_id
          WHERE bg.book_id IN (${idPh})
            AND g.name IN (${genrePh})
          GROUP BY bg.book_id
          HAVING COUNT(DISTINCT g.name) = ?
        `).all(...ids, ...genres, genres.length)
      : db.prepare(`
          SELECT DISTINCT bg.book_id AS id
          FROM book_genres bg
          JOIN genres_catalog g ON g.id = bg.genre_id
          WHERE bg.book_id IN (${idPh})
            AND g.name IN (${genrePh})
        `).all(...ids, ...genres);
    const ok = new Set(rows.map((r) => r.id));
    list = list.filter((b) => ok.has(b.id));
  }
  if (hasYear && list.length) {
    const placeholders = list.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id FROM active_books
      WHERE id IN (${placeholders})
        AND CAST(SUBSTR(date, 1, 4) AS INTEGER) = ?
    `).all(...list.map((b) => b.id), y);
    const ok = new Set(rows.map((r) => r.id));
    list = list.filter((b) => ok.has(b.id));
  }
  return list;
}

function localeCompareRecommended(a, b) {
  return String(a ?? '').localeCompare(String(b ?? ''), 'ru', { sensitivity: 'base' });
}

function seriesNumber(value) {
  const n = Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

function sortRecommendedBooks(books, sort = 'relevance', order = '') {
  const mode = String(sort || 'relevance');
  const direction = order === 'asc' ? 'asc' : order === 'desc' ? 'desc' : '';
  const list = [...books];
  if (mode === 'relevance') {
    // relevance keeps recommendation score order from the builder; only an explicit asc reverses it
    return direction === 'asc' ? list.reverse() : list;
  }
  const textKey = mode === 'title' ? (book) => book?.title
    : mode === 'author' ? (book) => book?.authors
      : mode === 'series' ? (book) => book?.series : null;
  if (textKey) {
    list.sort((a, b) => {
      let d = localeCompareRecommended(textKey(a), textKey(b));
      if (!d && mode === 'series') d = seriesNumber(a?.seriesNo) - seriesNumber(b?.seriesNo);
      if (!d) d = localeCompareRecommended(a?.title, b?.title);
      if (!d) d = localeCompareRecommended(a?.id, b?.id);
      return direction === 'desc' ? -d : d;
    });
    return list;
  }
  if (mode === 'rating' || mode === 'recent') {
    list.sort((a, b) => {
      let d;
      if (mode === 'rating') {
        d = (Number(b?.libRate) || 0) - (Number(a?.libRate) || 0);
      } else {
        d = String(b?.date || b?.importedAt || '').localeCompare(String(a?.date || a?.importedAt || ''));
        if (!d) d = String(b?.importedAt || '').localeCompare(String(a?.importedAt || ''));
      }
      if (!d) d = localeCompareRecommended(a?.title, b?.title);
      if (!d) d = localeCompareRecommended(a?.id, b?.id);
      return direction === 'asc' ? -d : d;
    });
    return list;
  }
  return list;
}
export function getRecommendedLibraryView({
  username = '',
  page = 1,
  pageSize = 24,
  genre = '',
  genreMode = 'or',
  lang = '',
  langs = null,
  format = '',
  year = 0,
  minRate = 0,
  hasSeries = null,
  sort = 'relevance',
  order = ''
} = {}) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) return { total: 0, items: [], computing: false };
  noteRecommendationUser(normalizedUsername);
  const recommended = readRecommendedPool(normalizedUsername);
  if (!recommended) {
    scheduleRecommendationBuild(normalizedUsername);
    return { total: 0, items: [], computing: true };
  }
  const filtered = filterRecommendedPool(recommended, { genre, genreMode, lang, langs, format, year, minRate, hasSeries });
  const sorted = sortRecommendedBooks(filtered, sort, order);
  const offset = (page - 1) * pageSize;
  return { total: sorted.length, items: sorted.slice(offset, offset + pageSize), computing: false };
}

export function listRecommendedSectionGenres({
  username = '',
  lang = '',
  langs = null,
  format = '',
  year = 0,
  minRate = 0,
  hasSeries = null
} = {}) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) return [];
  const recommended = readRecommendedPool(normalizedUsername);
  if (!recommended) return [];
  const filtered = filterRecommendedPool(recommended, { lang, langs, format, year, minRate, hasSeries });
  return listGenresForBookIds(filtered.map((book) => book.id));
}

export function getHomeRecommendations({ username = '' }) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) return [];
  const view = getRecommendedLibraryView({ username: normalizedUsername, page: 1, pageSize: 8 });
  return view.items;
}

export function buildSimilarBooks(book) {
  const MAX = 8;
  const seriesName = book.seriesList?.[0]?.name || book.series || '';
  if (seriesName) {
    const seriesItems = dedupeBooks(
      getBooksByFacetLight('series', seriesName, MAX + 1, 'recent'),
      [book.id]
    ).slice(0, MAX);
    if (seriesItems.length) {
      return {
        title: t('book.otherInSeries'),
        items: seriesItems,
        emptyTitle: t('book.otherInSeriesEmptyTitle'),
        emptyText: t('book.otherInSeriesEmptyText'),
      };
    }
    /* Singleton / empty series → fall through to author (e.g. only this book in series). */
  }
  const author = pickFirstAuthor(book.authors);
  if (author) {
    const items = getBooksByFacetLight('authors', author, MAX + 1, 'recent');
    return {
      title: t('book.otherByAuthor'),
      items: dedupeBooks(items, [book.id]).slice(0, MAX),
      emptyTitle: t('book.otherByAuthorEmptyTitle'),
      emptyText: t('book.otherByAuthorEmptyText'),
    };
  }
  const genre = firstGenreValue(book.genres);
  if (genre) {
    const items = getBooksByFacetLight('genres', genre, MAX + 1, 'rating');
    return { title: t('book.similar'), items: dedupeBooks(items, [book.id]).slice(0, MAX) };
  }
  return { title: t('book.similar'), items: [] };
}

export function buildFacetSummaryBooks(facet, value) {
  if (facet === 'authors') return getBooksByFacet({ facet: 'authors', value, page: 1, pageSize: 6, sort: 'title' }).items;
  if (facet === 'series') return getBooksByFacet({ facet: 'series', value, page: 1, pageSize: 6, sort: 'series' }).items;
  return [];
}
