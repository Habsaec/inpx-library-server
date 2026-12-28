/**
 * Умные полки: сохранённый фильтр каталога (те же параметры, что у /catalog и /api/catalog).
 * Книги не хранятся — подбираются при открытии полки, поэтому полка «сама» пополняется после индексации.
 */
import { db } from './db.js';
import { getRuntimeQueryCacheGeneration, parseGenreList, parseGenreMode, parseHasSeries, searchCatalog, warmBrowseTotal, warmBrowsePage, registerBrowsePrewarmHook } from './inpx.js';
import { effectiveContentLangs } from './user-content-langs.js';

const SORTS = ['recent', 'title', 'author', 'series', 'rating'];
const NAME_MAX = 100;
const PREVIEW_COUNT = 8;
/* Первая страница полки — поиск по каталогу (~0.5–1.5 с синхронно на полку в большой библиотеке),
   а Android опрашивает список полок каждые 8 с и главную при каждом открытии. Ключ — запрос полки,
   размер и языки (не пользователь), плюс поколение runtime-кешей каталога, чтобы переиндексация
   сбрасывала кеш. */
const FIRST_PAGE_TTL_MS = 5 * 60_000;
const FIRST_PAGE_CACHE_MAX = 200;
const firstPageCache = new Map();

/** `getSmartShelfBooks` для первой страницы через кеш; вызывающий не должен менять результат. */
function firstPageKey(query, pageSize, langs) {
  const langKey = Array.isArray(langs) ? langs.join(',') : '';
  return `${getRuntimeQueryCacheGeneration()}|${pageSize}|${langKey}|${query}`;
}

export function getSmartShelfFirstPage(shelf, { pageSize = 24, langs = null } = {}) {
  const key = firstPageKey(shelf.query, pageSize, langs);
  const hit = firstPageCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const value = getSmartShelfBooks(shelf, { page: 1, pageSize, langs });
  firstPageCache.delete(key);
  firstPageCache.set(key, { value, expiresAt: Date.now() + FIRST_PAGE_TTL_MS });
  if (firstPageCache.size > FIRST_PAGE_CACHE_MAX) firstPageCache.delete(firstPageCache.keys().next().value);
  return value;
}

function getSmartShelfPreview(shelf, langs = null) {
  try {
    const { items, total } = getSmartShelfFirstPage(shelf, { pageSize: PREVIEW_COUNT, langs });
    return { bookCount: total, previewBookIds: items.map((book) => book.id) };
  } catch {
    return { bookCount: 0, previewBookIds: [] };
  }
}

function readParams(input) {
  if (typeof input === 'string' || input instanceof URLSearchParams) {
    const params = new URLSearchParams(typeof input === 'string' ? input.replace(/^\?/, '') : input);
    return (key) => params.getAll(key);
  }
  const obj = input && typeof input === 'object' ? input : {};
  return (key) => {
    const value = obj[key];
    return (Array.isArray(value) ? value : [value]).filter((v) => v !== undefined && v !== null).map(String);
  };
}

/** Разбирает фильтр (строка запроса или объект) в нормализованный объект; пустой фильтр — ошибка. */
export function parseSmartShelfFilter(input) {
  const all = readParams(input);
  const first = (key) => all(key)[0] ?? '';
  const year = Math.floor(Number(first('year')) || 0);
  const sort = first('sort');
  const order = first('order');
  const filter = {
    q: first('q').trim().slice(0, 200),
    genre: parseGenreList(all('genre')),
    genreMode: parseGenreMode(first('genreMode')),
    lang: first('lang').trim().slice(0, 10),
    format: first('format').trim().slice(0, 20),
    year: year >= 1800 && year <= 2100 ? year : 0,
    minRate: Math.min(5, Math.max(0, Math.floor(Number(first('minRate')) || 0))),
    hasSeries: parseHasSeries(first('hasSeries')),
    sort: SORTS.includes(sort) ? sort : 'title',
    order: order === 'asc' || order === 'desc' ? order : ''
  };
  const hasFilter = filter.q || filter.genre.length || filter.lang || filter.format || filter.year
    || filter.minRate || filter.hasSeries !== null;
  if (!hasFilter) throw new Error('Фильтр умной полки пуст');
  return filter;
}

/** Стабильная строка запроса, пригодная и для `/catalog?…`. */
export function serializeSmartShelfFilter(filter) {
  const p = new URLSearchParams();
  if (filter.q) p.set('q', filter.q);
  for (const g of filter.genre) p.append('genre', g);
  if (filter.genre.length > 1 && filter.genreMode === 'and') p.set('genreMode', 'and');
  if (filter.lang) p.set('lang', filter.lang);
  if (filter.format) p.set('format', filter.format);
  if (filter.year) p.set('year', String(filter.year));
  if (filter.minRate) p.set('minRate', String(filter.minRate));
  if (filter.hasSeries === 0 || filter.hasSeries === 1) p.set('hasSeries', String(filter.hasSeries));
  p.set('sort', filter.sort);
  if (filter.order) p.set('order', filter.order);
  return p.toString();
}

function cleanName(name) {
  const trimmed = String(name || '').trim().slice(0, NAME_MAX);
  if (!trimmed) throw new Error('Название полки не указано');
  return trimmed;
}

function toShelf(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    query: row.query,
    catalogUrl: `/catalog?${row.query}`,
    createdAt: row.created_at,
    onHome: row.on_home ? 1 : 0
  };
}

/** `withPreview` — добавляет `bookCount` и `previewBookIds` (обложки, как у обычных полок); это поиск на каждую полку. */
export function listSmartShelves(username, { withPreview = false } = {}) {
  const shelves = db.prepare('SELECT * FROM smart_shelves WHERE username = ? ORDER BY name COLLATE NOCASE, id').all(username).map(toShelf);
  if (!withPreview) return shelves;
  const langs = effectiveContentLangs(username);
  for (const shelf of shelves) {
    const { bookCount, previewBookIds } = getSmartShelfPreview(shelf, langs);
    shelf.bookCount = bookCount;
    shelf.previewBookIds = [...previewBookIds];
  }
  return shelves;
}

export function getSmartShelf(id, username) {
  return toShelf(db.prepare('SELECT * FROM smart_shelves WHERE id = ? AND username = ?').get(Number(id) || 0, username));
}

function assertNameFree(username, name, exceptId = 0) {
  if (db.prepare('SELECT 1 FROM smart_shelves WHERE username = ? AND name = ? AND id != ?').get(username, name, exceptId)) {
    throw new Error('Полка с таким названием уже существует');
  }
}

export function createSmartShelf(username, name, filterInput) {
  const cleanedName = cleanName(name);
  const query = serializeSmartShelfFilter(parseSmartShelfFilter(filterInput));
  assertNameFree(username, cleanedName);
  return Number(db.prepare('INSERT INTO smart_shelves(username, name, query) VALUES(?, ?, ?)').run(username, cleanedName, query).lastInsertRowid);
}

/** `name` и/или `filterInput` — что не передано, остаётся как было. Возвращает число изменённых строк. */
export function updateSmartShelf(id, username, { name, filter: filterInput } = {}) {
  const shelf = getSmartShelf(id, username);
  if (!shelf) return 0;
  const cleanedName = name === undefined ? shelf.name : cleanName(name);
  const query = filterInput === undefined ? shelf.query : serializeSmartShelfFilter(parseSmartShelfFilter(filterInput));
  assertNameFree(username, cleanedName, shelf.id);
  return db.prepare('UPDATE smart_shelves SET name = ?, query = ? WHERE id = ? AND username = ?').run(cleanedName, query, shelf.id, username).changes;
}

export function setSmartShelfOnHome(id, username, onHome) {
  return db.prepare('UPDATE smart_shelves SET on_home = ? WHERE id = ? AND username = ?').run(onHome ? 1 : 0, Number(id) || 0, username).changes;
}

export function deleteSmartShelf(id, username) {
  return db.prepare('DELETE FROM smart_shelves WHERE id = ? AND username = ?').run(Number(id) || 0, username).changes;
}

/** Страница книг полки: `{ items, total }` как у searchCatalog. */
export function getSmartShelfBooks(shelf, { page = 1, pageSize = 24, langs = null } = {}) {
  const f = parseSmartShelfFilter(shelf.query);
  return searchCatalog({
    query: f.q, field: 'books', page, pageSize, sort: f.sort, order: f.order,
    genre: f.genre.join(','), genreMode: f.genreMode, lang: f.lang, langs, format: f.format,
    year: f.year, minRate: f.minRate, hasSeries: f.hasSeries
  });
}

/* The catalog total of a smart shelf's filter (genre / language / format …) is a 0.3–0.9 s COUNT; the browse-total memo
   is wiped by every catalog change, so the first view afterwards counted on the main thread. Warm every shelf's total
   on the query worker (without and with the owner's profile languages, the two ways shelves are read). */
registerBrowsePrewarmHook(async () => {
  const seen = new Set();
  for (const row of db.prepare('SELECT username, query FROM smart_shelves LIMIT 200').all()) {
    let f;
    try { f = parseSmartShelfFilter(row.query); } catch { continue; }
    if (f.q) continue;
    let userLangs = null;
    try { userLangs = effectiveContentLangs(row.username); } catch { /* none */ }
    for (const langs of [null, userLangs]) {
      const args = { genre: f.genre.join(','), genreMode: f.genreMode, lang: f.lang, langs, format: f.format, year: f.year, minRate: f.minRate, hasSeries: f.hasSeries };
      const key = JSON.stringify(args);
      if (seen.has(key)) continue;
      seen.add(key);
      await warmBrowseTotal(args);
    }
  }
});

/**
 * Counts the catalog totals of the user's smart shelves on the query worker, so the shelf pages read next
 * (`getSmartShelfFirstPage`) find them in the memo instead of counting on the event loop (0.3–0.9 s per shelf
 * right after a restart or a catalog change). Both the home page and the shelves-list previews / API / OPDS
 * apply the owner's profile content languages (see `effectiveContentLangs`); the `home` flag only selects
 * pinned shelves. `pageSize` — also read the first page there
 * (`warmBrowsePage`) unless `getSmartShelfFirstPage` has it cached: a genre + rating + «в серии» shelf reads up to
 * 100 000 rows of the genre, which froze the server for 55 s on a cold disk after a restart. Never throws.
 */
export async function warmSmartShelfTotals(username, { home = false, pageSize = 0 } = {}) {
  try {
    const rows = db.prepare('SELECT query, on_home AS onHome FROM smart_shelves WHERE username = ?').all(username);
    if (!rows.length) return;
    if (!home && !pageSize) pageSize = PREVIEW_COUNT; // the shelves list previews (`listSmartShelves` withPreview)
    let langs = null;
    try { langs = effectiveContentLangs(username); } catch { /* none */ }
    const jobs = [];
    for (const row of rows) {
      if (home && !row.onHome) continue;
      let f;
      try { f = parseSmartShelfFilter(row.query); } catch { continue; }
      if (f.q) continue;
      const args = {
        genre: f.genre.join(','), genreMode: f.genreMode, lang: f.lang, langs, format: f.format,
        year: f.year, minRate: f.minRate, hasSeries: f.hasSeries
      };
      jobs.push(warmBrowseTotal(args));
      const cached = firstPageCache.get(firstPageKey(row.query, pageSize, langs));
      if (pageSize > 0 && !(cached && cached.expiresAt > Date.now())) {
        jobs.push(warmBrowsePage({ ...args, sort: f.sort, order: f.order, page: 1, pageSize }));
      }
    }
    await Promise.all(jobs);
  } catch (error) {
    if (error.code === 'SERVER_BUSY' || error.queryFailed) throw error;
  }
}

/** Warms total and requested page for a single smart shelf on the query worker (used by OPDS). */
export async function warmSmartShelfPage(shelf, { page = 1, pageSize = 100, langs = null } = {}) {
  if (!shelf?.query) return;
  try {
    const f = parseSmartShelfFilter(shelf.query);
    if (f.q) return;
    const args = {
      genre: f.genre.join(','), genreMode: f.genreMode, lang: f.lang, langs, format: f.format,
      year: f.year, minRate: f.minRate, hasSeries: f.hasSeries
    };
    await Promise.all([
      warmBrowseTotal(args),
      warmBrowsePage({ ...args, sort: f.sort, order: f.order, page, pageSize })
    ]);
  } catch (error) {
    if (error.code === 'SERVER_BUSY' || error.queryFailed) throw error;
  }
}
