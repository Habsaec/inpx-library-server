import { db, getMeta, setMeta, ensureSearchTitleTokensTable } from './db.js';
import { normalizeLookalikeSortKey } from './search-normalize.js';
import { createSortKey } from './text-normalize.js';

export const TITLE_TOKEN_DICT_LIMIT = 50_000;
export const TITLE_TOKEN_META_KEY = 'search_title_tokens_built';

let _titleTokenBuildScheduled = false;

export function levenshteinDistance(a, b) {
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

export function ensureTitleTokenDictionaryLazy() {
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
