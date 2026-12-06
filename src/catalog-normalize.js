import { createSortKey, normalizeText, normalizeYo } from './text-normalize.js';
import { formatGenreLabel, genreLabelEn, capitalizeAuthorNamePart } from './genre-map.js';

/**
 * Строки .inp без `split(/\r?\n/)` на весь файл — на миллионах записей это создаёт гигантский массив,
 * провоцирует долгий GC и выглядит как «зависание на середине».
 */
export function* iterateInpTextLines(text) {
  const s = String(text || '');
  let start = 0;
  for (;;) {
    if (start >= s.length) return;
    const nl = s.indexOf('\n', start);
    if (nl === -1) {
      const tail = s.slice(start);
      if (tail) yield tail;
      return;
    }
    let end = nl;
    if (nl > start && s.charCodeAt(nl - 1) === 13) {
      end = nl - 1;
    }
    if (end > start) {
      yield s.slice(start, end);
    }
    start = nl + 1;
  }
}

export function parseSearchOperator(value = '') {
  const raw = String(value || '').trim();
  if (!raw) {
    return { operator: 'empty', value: '' };
  }

  const firstChar = raw[0];
  if (firstChar === '=' || firstChar === '*' || firstChar === '~') {
    return { operator: firstChar, value: raw.slice(1).trim() };
  }

  return { operator: 'prefix', value: raw };
}

export function matchesSearchValue(rawValue = '', searchValue = '', { normalizedValue = '', sortKey = '' } = {}) {
  const parsed = parseSearchOperator(searchValue);
  if (parsed.operator === 'empty') {
    return true;
  }

  const sourceRaw = String(rawValue || '');
  const sourceNormalized = normalizeYo(String(normalizedValue || normalizeText(rawValue))).toLowerCase();
  const sourceSortKey = String(sortKey || createSortKey(rawValue));
  const needleNormalized = normalizeYo(normalizeText(parsed.value)).toLowerCase();
  const needleSortKey = createSortKey(parsed.value);

  if (!needleNormalized && parsed.operator !== '~') {
    return true;
  }

  if (parsed.operator === '=') {
    return sourceNormalized === needleNormalized || sourceSortKey === needleSortKey;
  }

  if (parsed.operator === '*') {
    return sourceNormalized.includes(needleNormalized) || sourceSortKey.includes(needleSortKey);
  }

  if (parsed.operator === '~') {
    if (!parsed.value) {
      return true;
    }
    if (parsed.value.length > 200) {
      return false;
    }
    if (/([+*])\)[\s]*[+*?{]|\(\?[^)]*\(/.test(parsed.value)) {
      return false;
    }
    try {
      const regex = new RegExp(parsed.value, 'i');
      const testStr = sourceRaw.slice(0, 500);
      return regex.test(testStr);
    } catch {
      return false;
    }
  }

  return sourceNormalized.startsWith(needleNormalized) || sourceSortKey.startsWith(needleSortKey);
}

export function normalizeAuthorToken(value = '') {
  return normalizeText(value)
    .replace(/^,+|,+$/g, '')
    .replace(/^\?+$/, '')
    .trim();
}

export function splitFacetValues(value) {
  return normalizeText(value)
    .split(/[:,;]/)
    .map((item) => normalizeText(item))
    .map((item) => item.replace(/^\?+$/, '').trim())
    .filter(Boolean)
    .filter((item, index, items) => items.indexOf(item) === index);
}

export function formatSingleAuthorName(value = '') {
  const raw = normalizeAuthorToken(value);
  if (!raw) {
    return '';
  }

  const parts = raw
    .split(',')
    .map((item) => normalizeAuthorToken(item))
    .filter(Boolean);

  if (!parts.length) {
    return capitalizeAuthorNamePart(raw);
  }

  return parts.map((part) => capitalizeAuthorNamePart(part)).join(' ');
}

export function withAuthorDisplayNames(items) {
  if (!Array.isArray(items)) return items;
  for (const item of items) {
    if (!item) continue;
    const formatted = formatSingleAuthorName(item.displayName || item.name);
    if (formatted) item.displayName = formatted;
  }
  return items;
}

export function splitAuthorValues(value) {
  return normalizeText(value)
    .replace(/\s*;\s*/g, ':')
    .replace(/\s*:\s*/g, ':')
    .split(':')
    .map((item) => normalizeAuthorToken(item))
    .filter(Boolean);
}

export function authorSortKey(value = '') {
  const raw = normalizeAuthorToken(value);
  if (!raw) {
    return '';
  }

  const commaParts = raw
    .split(',')
    .map((item) => normalizeAuthorToken(item))
    .filter(Boolean);

  if (commaParts.length) {
    return commaParts.join(' ');
  }

  const spacedParts = raw.split(/\s+/).map((item) => normalizeAuthorToken(item)).filter(Boolean);
  if (spacedParts.length <= 1) {
    return raw;
  }

  const [lastName, firstName, middleName] = spacedParts;
  return [lastName, firstName, middleName].filter(Boolean).join(' ');
}

export function authorDisplayName(value = '') {
  return formatSingleAuthorName(value) || normalizeAuthorToken(value);
}

export function authorSearchName(value = '') {
  const displayName = authorDisplayName(value);
  const raw = normalizeAuthorToken(value);
  return [displayName, raw]
    .map((item) => createSortKey(item))
    .filter(Boolean)
    .filter((item, index, items) => items.indexOf(item) === index)
    .join(' | ');
}

export function seriesDisplayName(value = '') {
  return normalizeText(value);
}

export function seriesSortName(value = '') {
  return createSortKey(value);
}

export function seriesSearchName(value = '') {
  return [value, seriesDisplayName(value)]
    .map((item) => createSortKey(item))
    .filter(Boolean)
    .filter((item, index, items) => items.indexOf(item) === index)
    .join(' | ');
}

/**
 * Канонический ключ серии (`series_catalog.name`): регистр, ё/е и любые не-буквы/цифры
 * схлопываются, поэтому «Линия грёз», «линия грез.» и «Линия-грез» — одна серия.
 * Намеренно без нечёткого сравнения: «Дюна» и «Дюна 2» остаются разными.
 */
export function seriesCatalogKey(value = '') {
  const text = normalizeText(value).toLowerCase();
  const key = text.replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return key || text;
}

export function genreDisplayName(value = '') {
  return formatGenreLabel(value);
}

export function genreSortName(value = '') {
  return createSortKey(genreDisplayName(value) || value);
}

export function genreSearchName(value = '') {
  return [value, genreDisplayName(value), genreLabelEn(value)]
    .map((item) => createSortKey(item))
    .filter(Boolean)
    .filter((item, index, items) => items.indexOf(item) === index)
    .join(' | ');
}

export function resolvePrimaryAuthor(value = '') {
  return splitAuthorValues(value)[0] || '';
}

/** «Дозоры [межавторская серия]», «Вечная война [Винокуров]», «Дозоры. Лукьяненко» → { base, qualifier }. */
export function splitSeriesQualifier(displayName = '') {
  const text = normalizeText(displayName);
  const m = text.match(/^(.+?)\s*\[([^\]]{2,60})\]$/u)
    || text.match(/^(.+?)\s*\(([^)]{2,60})\)$/u)
    || text.match(/^(.+?)\.\s+([^.]{3,40})$/u);
  if (!m) return null;
  const base = seriesCatalogKey(m[1]);
  const qualifier = seriesCatalogKey(m[2]);
  return base && qualifier ? { base, qualifier } : null;
}

/** Qualifier word names an author (surname stem, ≥ 5 letters compared by 5-char stem, shorter ones whole). */
export function seriesQualifierMatchesSurnames(qualifier, surnames) {
  const words = String(qualifier || '').split(' ').filter((w) => w.length >= 3);
  for (const word of words) {
    for (const surname of surnames) {
      if (!surname) continue;
      if (word === surname) return true;
      if (word.length >= 5 && surname.length >= 5 && word.slice(0, 5) === surname.slice(0, 5)) return true;
    }
  }
  return false;
}
