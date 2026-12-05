/**
 * Text normalisation shared by the indexer, search keys and the DB migrations.
 *
 * Lives in its own module because `db.js` needs the same sort key for the Cyrillic-aware
 * `search_name` backfill: SQLite's `LOWER()` only folds ASCII, so `LOWER('Пушкин')` stays
 * `'Пушкин'` and the OPDS alphabet range (`п` … `п￿`) never matches the author. Importing
 * `inpx.js` from `db.js` would create an import cycle (`inpx.js` already imports `db.js`).
 */
import iconv from 'iconv-lite';

/** Broken UTF-8 decoded as cp1251 («ÐŸÑƒÑˆÐºÐ¸Ð½») → readable text; unchanged when not mojibake. */
export function repairMojibake(value) {
  const input = String(value || '');
  if (!/[ÐÑРС]/.test(input)) {
    return input;
  }

  const repaired = iconv.encode(input, 'win1251').toString('utf8');
  return repaired.includes('�') ? input : repaired;
}

/** NBSP / thin spaces / newlines → one plain space, trimmed. */
export function normalizeWhitespace(value = '') {
  return String(value || '')
    .replace(/\u0000/g, '')
    .replace(/[\u00A0\u2000-\u200D\u202F\u205F\u3000]/g, ' ')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whitespace + mojibake normalisation; keeps letter case. */
export function normalizeText(value = '') {
  return normalizeWhitespace(repairMojibake(value));
}

/** ё→е, ъ→ь (both cases) so «Линия грёз» and «Линия грез» compare equal. */
export function normalizeYo(value = '') {
  return String(value).replace(/ё/g, 'е').replace(/Ё/g, 'Е').replace(/ъ/g, 'ь').replace(/Ъ/g, 'Ь');
}

/** Lower-case search key without quotes/punctuation: matches the `*_search` columns. */
export function createSortKey(value = '') {
  return normalizeYo(normalizeText(value))
    .toLowerCase()
    .replace(/["'`«»()\[\]{}!?.,:;\/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
