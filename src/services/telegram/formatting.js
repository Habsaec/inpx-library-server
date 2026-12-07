/**
 * Pure formatting, escaping, and command-parsing helpers for the Telegram bot.
 */

export const TG_CAPTION_MAX = 1024;
export const ANNOTATION_MAX = 600;

const TG_CONFLICT_LOG_INTERVAL_MS = 60_000;
const TG_CONFLICT_LOG_INTERVAL_AFTER_STREAK_MS = 10 * 60_000;
const TG_CONFLICT_STREAK_THRESHOLD = 3;

export function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Пауза между записями о 409-конфликте: 1 мин для первых конфликтов, 10 мин для затяжной серии. */
export function telegramConflictLogIntervalMs(streak) {
  return Number(streak) > TG_CONFLICT_STREAK_THRESHOLD
    ? TG_CONFLICT_LOG_INTERVAL_AFTER_STREAK_MS
    : TG_CONFLICT_LOG_INTERVAL_MS;
}

export function isTelegramChatGoneError(description = '') {
  const text = String(description).toLowerCase();
  return text.includes('chat not found')
    || text.includes('bot was blocked')
    || text.includes('user is deactivated')
    || text.includes('group chat was deactivated')
    || text.includes('bot was kicked');
}

export function parseStartLinkToken(text) {
  const trimmed = String(text || '').trim();
  if (trimmed === '/start') return null;
  if (!trimmed.startsWith('/start ')) return null;
  const payload = trimmed.slice('/start '.length).trim();
  if (!payload.startsWith('link_')) return null;
  return payload.slice('link_'.length);
}

export function parsePersonalCommand(text) {
  const cmd = String(text || '').trim().split(/\s+/)[0]?.replace(/@\w+$/, '').toLowerCase() || '';
  if (['/shelves', '/полки', '/shelf', '/полка'].includes(cmd)) return { kind: 'shelves' };
  if (['/favorites', '/favourites', '/избранное', '/favorite'].includes(cmd)) return { kind: 'favorites' };
  if (['/fav_books', '/favbooks', '/избранные_книги'].includes(cmd)) return { kind: 'favorites-section', section: 'books' };
  if (['/fav_authors', '/favauthors', '/избранные_авторы'].includes(cmd)) return { kind: 'favorites-section', section: 'authors' };
  if (['/fav_series', '/favseries', '/избранные_серии'].includes(cmd)) return { kind: 'favorites-section', section: 'series' };
  if (['/want', '/wishlist', '/хочу', '/планирую', '/хочу_прочитать'].includes(cmd)) return { kind: 'want' };
  if (['/following', '/new', '/новое', '/новинки_любимых'].includes(cmd)) return { kind: 'following' };
  if (['/recommended', '/recommendations', '/рекомендации', '/recs'].includes(cmd)) return { kind: 'recommended' };
  return null;
}

export function parseUserQuery(text) {
  const trimmed = String(text || '').trim();
  const rules = [
    { re: /^\/search(?:@\w+)?(?:\s+(.*))?$/i, kind: 'books', empty: 'Введите запрос. Например:\n<code>/search Толстой война мир</code>' },
    { re: /^\/book(?:@\w+)?(?:\s+(.*))?$/i, kind: 'books', empty: 'Введите запрос. Например:\n<code>/book война и мир</code>' },
    { re: /^\/authors?(?:@\w+)?(?:\s+(.*))?$/i, kind: 'authors', empty: 'Введите имя автора. Например:\n<code>/author Кораблев</code>' },
    { re: /^\/series(?:@\w+)?(?:\s+(.*))?$/i, kind: 'series', empty: 'Введите название серии. Например:\n<code>/series другая сторона</code>' },
  ];
  for (const { re, kind, empty } of rules) {
    const m = trimmed.match(re);
    if (m) {
      const query = (m[1] || '').trim();
      return { kind, query, emptyHint: empty };
    }
  }
  if (trimmed.startsWith('/')) return null;
  return { kind: 'smart', query: trimmed, emptyHint: '' };
}

/** Форматирует книгу для вывода в Telegram (HTML). */
export function fmtBook(book) {
  const authors = book.authorsList?.join(', ') || book.authors || '—';
  const series = book.series
    ? ` <i>[${esc(book.series)}${book.seriesNo ? ` #${esc(String(book.seriesNo))}` : ''}]</i>`
    : '';
  const year = book.date ? ` (${String(book.date).slice(0, 4)})` : '';
  const lang = book.lang ? ` · ${book.lang.toUpperCase()}` : '';
  const ext = book.ext ? ` · ${book.ext.toUpperCase()}` : '';
  return `📖 <b>${esc(book.title)}</b>${series}\n👤 ${esc(authors)}${esc(year)}${lang}${ext}`;
}

export function plainAnnotation(text, isHtml) {
  if (!text) return '';
  const raw = isHtml
    ? String(text).replace(/<[^>]*>/g, ' ')
    : String(text);
  return raw.replace(/\s+/g, ' ').trim();
}

export function bookCaption(book, annotation, annotationIsHtml) {
  let cap = fmtBook(book);
  const plain = plainAnnotation(annotation, annotationIsHtml);
  if (plain) {
    const prefixLen = cap.length + 5; // \n\n📄
    const room = TG_CAPTION_MAX - prefixLen - 1;
    const maxLen = Math.min(ANNOTATION_MAX, Math.max(0, room));
    const chunk = plain.slice(0, maxLen);
    const suffix = chunk.length < plain.length ? '…' : '';
    cap += `\n\n📄 ${esc(chunk)}${suffix}`;
  }
  return cap.slice(0, TG_CAPTION_MAX);
}
