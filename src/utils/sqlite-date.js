/**
 * SQLite CURRENT_TIMESTAMP stores UTC as `YYYY-MM-DD HH:MM:SS` without a timezone.
 * JavaScript treats that space-separated form as local time, so normalize it to ISO UTC first.
 */
const SQLITE_UTC_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

export function sqliteUtcToIso(value) {
  if (value == null || value === '') return value;
  const raw = String(value).trim();
  if (!raw || !SQLITE_UTC_RE.test(raw)) return value;
  return `${raw.replace(' ', 'T')}Z`;
}

export function sqliteUtcDate(value) {
  const iso = sqliteUtcToIso(value);
  if (iso == null || iso === '') return null;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date : null;
}
