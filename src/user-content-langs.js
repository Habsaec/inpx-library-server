import {
  db,
  getMeta,
  getSetting,
  getUserContentLangsRaw,
  setUserContentLangsRaw,
  catalogLangCountsReady,
  onViewRebuild,
  onCatalogLangsChange
} from './db.js';

const LANG_CODE = /^[a-z]{2,8}$/;

/** Lower-case language codes, de-duplicated, in first-seen order. */
export function normalizeContentLangList(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(',');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const code = String(item || '').trim().toLowerCase();
    if (!LANG_CODE.test(code) || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

export function getUserContentLangs(username) {
  return normalizeContentLangList(getUserContentLangsRaw(username));
}

export function setUserContentLangs(username, langs) {
  setUserContentLangsRaw(username, normalizeContentLangList(langs).join(','));
}

/**
 * SQL fragment for a book language column.
 * `langs` is the user's saved set. A single `lang` further narrows it.
 * A requested language outside the set matches nothing.
 * @returns {{ where: string, params: string[] } | null}
 */
export function languageFilterClause(column, lang = '', langs = null) {
  const rawList = Array.isArray(langs) ? langs : [];
  const prefs = normalizeContentLangList(rawList);
  if (rawList.length && !prefs.length) return { where: '0', params: [] };
  const requested = String(lang || '').trim().toLowerCase();
  const hasRequest = LANG_CODE.test(requested);
  if (hasRequest && prefs.length && !prefs.includes(requested)) {
    return { where: '0', params: [] };
  }
  const list = expandLangSpellings(hasRequest ? [requested] : prefs);
  if (!list.length) return null;
  if (list.length === 1) return { where: `${column} = ?`, params: list };
  return { where: `${column} IN (${list.map(() => '?').join(',')})`, params: list };
}

/**
 * What a book query should apply.
 * Empty prefs: only the page's `?lang=`.
 * Prefs set, no page lang: the saved set.
 * Both: the page lang when it is inside the set.
 */
export function mergeContentLangFilter(prefs, requestLang = '') {
  const saved = normalizeContentLangList(prefs);
  const requested = String(requestLang || '').trim().toLowerCase();
  const hasRequest = LANG_CODE.test(requested);
  if (hasRequest && saved.length && !saved.includes(requested)) {
    return { lang: '', langs: ['__none__'] };
  }
  if (hasRequest) return { lang: requested, langs: [] };
  if (!saved.length) return { lang: '', langs: [] };
  if (saved.length === 1) return { lang: saved[0], langs: [] };
  return { lang: '', langs: saved };
}

/**
 * Saved languages that the admin still allows.
 * A choice the admin has since turned off does not hide the catalog.
 */
export function effectiveContentLangs(username) {
  const saved = username ? getUserContentLangs(username) : [];
  if (!saved.length) return [];
  /* Filter against the admin's exclusion setting directly. `listEnabledContentLangs()` only
     contains languages currently present in `books`; using it here dropped a saved language
     while it had no indexed books, turning the filter off and showing every other language. */
  const presentEnabled = new Set(listEnabledContentLangs());
  const excluded = new Set(
    String(getSetting('excluded_languages') || '')
      .split(',')
      .map((code) => code.trim().toLowerCase())
      .filter(Boolean)
  );
  /* If some enabled raw spelling of a code remains, keep it (admin excludes raw spellings, not
     lower-case codes); otherwise an absent-but-allowed saved language also stays selected. */
  return saved.filter((code) => presentEnabled.has(code) || !excluded.has(code));
}

export function resolveContentLangFilter(username, requestLang = '') {
  return mergeContentLangFilter(effectiveContentLangs(username), requestLang);
}

export function contentLangCacheKey(langs) {
  return normalizeContentLangList(langs).join(',');
}

let _stmtPresentLangsFromCounts = null;
let _stmtHasKind0LangCounts = null;
let _stmtPresentLangsFromBooks = null;
let _presentLangsCache = null;
let _presentLangsCacheFromCounts = false;
let _presentLangsCacheAt = 0;
let _presentLangsRevision = null;
const PRESENT_LANGS_FALLBACK_TTL_MS = 60_000;

function canReadPresentLangsFromCounts() {
  if (!catalogLangCountsReady()) return false;
  if (getMeta('catalog_lang_counts_live') === '0') return false;
  const excludedNow = String(getSetting('excluded_languages') || '');
  const excludedAtBuild = String(getMeta('catalog_lang_counts_excluded') || '');
  return excludedNow === excludedAtBuild;
}

/**
 * Raw `books.lang` values: INPX may spell one language as `ru`, `RU` and `Ru`.
 * Reads active catalog raw languages from `catalog_lang_counts` (kind = 0) when ready
 * and invalidated on catalog/settings changes instead of scanning `books` every 60 s.
 */
function presentRawLangs() {
  const now = Date.now();
  if (_presentLangsCache && (_presentLangsCacheFromCounts
    ? getMeta('catalog_lang_counts_live') !== '0' && getMeta('catalog_lang_revision') === _presentLangsRevision
    : now - _presentLangsCacheAt < PRESENT_LANGS_FALLBACK_TTL_MS
      && getMeta('catalog_lang_revision') === _presentLangsRevision
      && !canReadPresentLangsFromCounts())) {
    return _presentLangsCache;
  }
  _presentLangsRevision = getMeta('catalog_lang_revision');
  if (canReadPresentLangsFromCounts()) {
    _stmtPresentLangsFromCounts ??= db.prepare(`
      SELECT lang AS code
      FROM catalog_lang_counts
      WHERE kind = 0 AND lang != '' AND book_count > 0
    `);
    const rows = _stmtPresentLangsFromCounts.all();
    if (rows.length > 0) {
      _presentLangsCache = rows.map((row) => String(row.code || ''));
      _presentLangsCacheFromCounts = true;
      _presentLangsCacheAt = now;
      return _presentLangsCache;
    }
    _stmtHasKind0LangCounts ??= db.prepare('SELECT 1 FROM catalog_lang_counts WHERE kind = 0 LIMIT 1');
    if (getMeta('catalog_lang_counts_live') === '1' || Boolean(_stmtHasKind0LangCounts.get())) {
      _presentLangsCache = [];
      _presentLangsCacheFromCounts = true;
      _presentLangsCacheAt = now;
      return _presentLangsCache;
    }
  }
  // Bulk imports temporarily drop the language index. Avoid a full scan per spelling then.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_books_lang'").get()) {
    _presentLangsCache = db.prepare("SELECT DISTINCT lang FROM active_books WHERE lang > ''").pluck().all();
  } else {
    _stmtPresentLangsFromBooks ??= db.prepare(`
      -- Seek straight to the next spelling in idx_books_lang. Validate just one
      -- visible book per spelling, preserving all active_books visibility rules.
      WITH RECURSIVE spellings(code) AS (
        SELECT MIN(lang) FROM books WHERE lang > ''
        UNION ALL
        SELECT (SELECT MIN(lang) FROM books WHERE lang > spellings.code)
        FROM spellings WHERE code IS NOT NULL
      )
      SELECT code FROM spellings
      WHERE code IS NOT NULL AND EXISTS (SELECT 1 FROM active_books b WHERE b.lang = spellings.code)
    `);
    _presentLangsCache = _stmtPresentLangsFromBooks.all().map((row) => String(row.code || ''));
  }
  _presentLangsCacheFromCounts = false;
  _presentLangsCacheAt = now;
  return _presentLangsCache;
}

/** The admin hides exact raw values (same comparison as the `active_books` view). */
function enabledRawLangs() {
  const excluded = new Set(
    String(getSetting('excluded_languages') || '')
      .split(',')
      .map((code) => code.trim())
      .filter(Boolean)
  );
  return presentRawLangs().filter((raw) => !excluded.has(raw.trim()));
}

/** Languages that still have books and that the admin left enabled. */
export function listEnabledContentLangs() {
  const seen = new Set();
  for (const raw of enabledRawLangs()) {
    const code = raw.trim().toLowerCase();
    if (LANG_CODE.test(code)) seen.add(code);
  }
  return [...seen].sort();
}

/** Raw spellings of lower-case codes, for an index-friendly `lang IN (...)`. */
function expandLangSpellings(codes) {
  /* An empty selection cannot expand to any spelling. Avoid loading the cache: its
     GROUP BY over the whole books table is expensive and used to run at boot merely
     to warm the unfiltered home sections. */
  if (!codes.length) return [];
  let raws;
  try {
    raws = enabledRawLangs();
  } catch {
    return codes;
  }
  const wanted = new Set(codes);
  const out = [...codes];
  for (const raw of raws) {
    if (wanted.has(raw.trim().toLowerCase()) && !out.includes(raw)) out.push(raw);
  }
  return out;
}

export function clearEnabledContentLangCache() {
  _presentLangsCache = null;
  _presentLangsCacheFromCounts = false;
  _presentLangsCacheAt = 0;
}

onViewRebuild(() => {
  _stmtPresentLangsFromCounts = null;
  _stmtHasKind0LangCounts = null;
  _stmtPresentLangsFromBooks = null;
  clearEnabledContentLangCache();
});
onCatalogLangsChange(() => {
  clearEnabledContentLangCache();
});
