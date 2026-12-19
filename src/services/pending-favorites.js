/**
 * Favorites identified by name before the catalog has the author / series row.
 *
 * Portable/admin backup writes favorites by catalog name, but a clean install may not be indexed
 * yet. Those names wait in `pending_favorite_authors` / `pending_favorite_series` and are moved into
 * the id-based favorite tables as soon as indexing (or a favorite toggle) creates the catalog row.
 * Resolution uses the same acceptance as user-backup: exact canonical name first, then a
 * case-insensitive name (Unicode-aware), then display name; series also accepts `seriesCatalogKey`.
 * Lookups are set-based per chunk, never one full table scan per pending row.
 */
import { db } from '../db.js';
import { seriesCatalogKey } from '../catalog-normalize.js';

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function lower(value) {
  return String(value ?? '').toLowerCase();
}

function chunks(list, size = 400) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function buildAuthorMaps(names) {
  const exact = new Map();
  const lowered = new Map();
  const display = new Map();
  for (const chunk of chunks(names)) {
    const ph = chunk.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT id, name, display_name FROM authors WHERE name IN (${ph})`).all(...chunk)) {
      if (row.name != null && !exact.has(row.name)) exact.set(row.name, row.id);
    }
    const lowerNames = chunk.map(lower);
    const requested = new Set(lowerNames);
    const phL = lowerNames.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id, name, display_name FROM authors
      WHERE lower_unicode(name) IN (${phL}) OR lower_unicode(display_name) IN (${phL})
    `).all(...lowerNames, ...lowerNames);
    for (const row of rows) {
      const nameKey = lower(row.name);
      if (requested.has(nameKey) && !lowered.has(nameKey)) lowered.set(nameKey, row.id);
      const displayKey = lower(row.display_name);
      if (displayKey && requested.has(displayKey) && !display.has(displayKey)) display.set(displayKey, row.id);
    }
  }
  return { exact, lowered, display };
}

function buildSeriesMaps(names, keys) {
  const candidates = [...new Set([...names, ...keys])];
  const exact = new Map();
  const byKey = new Map();
  const display = new Map();
  for (const chunk of chunks(candidates)) {
    const ph = chunk.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT id, name, display_name FROM series_catalog WHERE name IN (${ph})`).all(...chunk)) {
      if (row.name != null && !exact.has(row.name)) exact.set(row.name, row.id);
    }
    const lowerNames = chunk.map(lower);
    const requested = new Set(lowerNames);
    const phL = lowerNames.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id, name, display_name FROM series_catalog
      WHERE lower_unicode(name) IN (${phL}) OR lower_unicode(display_name) IN (${phL})
    `).all(...lowerNames, ...lowerNames);
    for (const row of rows) {
      const nameKey = lower(row.name);
      const seriesKey = seriesCatalogKey(row.name);
      if (requested.has(nameKey) || keys.includes(seriesKey)) {
        if (!byKey.has(seriesKey)) byKey.set(seriesKey, row.id);
      }
      const displayKey = lower(row.display_name);
      if (displayKey && requested.has(displayKey) && !display.has(displayKey)) display.set(displayKey, row.id);
    }
  }
  return { exact, byKey, display };
}

function pendingRowsFor(table, username) {
  const user = username == null ? null : String(username);
  return db.prepare(`SELECT username, name, created_at FROM ${table}${user == null ? '' : ' WHERE username = ?'}`)
    .all(...(user == null ? [] : [user]));
}

/**
 * Resolve only pending favorites that can match the author rows just created/updated/toggled.
 * Hot write paths must not call the full-catalog lower_unicode(name/display_name) scan when
 * they already know which catalog row became available.
 */
export function resolvePendingFavoritesForAuthors(rows, username = null) {
  if (!hasTable('pending_favorite_authors') || !hasTable('favorite_authors')) return 0;
  const catalogRows = (rows || []).filter((row) => row && row.id != null);
  if (!catalogRows.length) return 0;
  const pending = pendingRowsFor('pending_favorite_authors', username);
  if (!pending.length) return 0;
  const exact = new Map();
  const lowered = new Map();
  const display = new Map();
  for (const row of catalogRows) {
    if (row.name != null && !exact.has(row.name)) exact.set(row.name, row.id);
    const nameKey = lower(row.name);
    if (nameKey && !lowered.has(nameKey)) lowered.set(nameKey, row.id);
    const displayKey = lower(row.display_name);
    if (displayKey && !display.has(displayKey)) display.set(displayKey, row.id);
  }
  const findCanonical = db.prepare('SELECT id FROM authors WHERE name = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO favorite_authors(username, author_id, created_at) VALUES(?, ?, ?)');
  const remove = db.prepare('DELETE FROM pending_favorite_authors WHERE username = ? AND name = ?');
  let resolved = 0;
  for (const row of pending) {
    const key = lower(row.name);
    let authorId = exact.get(row.name);
    if (!authorId) {
      authorId = findCanonical.get(row.name)?.id
        ?? (key !== row.name ? findCanonical.get(key)?.id : undefined)
        ?? lowered.get(key)
        ?? display.get(key);
    }
    if (!authorId) continue;
    insert.run(row.username, authorId, row.created_at || null);
    remove.run(row.username, row.name);
    resolved += 1;
  }
  return resolved;
}

/** Series counterpart of resolvePendingFavoritesForAuthors. */
export function resolvePendingFavoritesForSeries(rows, username = null) {
  if (!hasTable('pending_favorite_series') || !hasTable('favorite_series')) return 0;
  const catalogRows = (rows || []).filter((row) => row && row.id != null);
  if (!catalogRows.length) return 0;
  const pending = pendingRowsFor('pending_favorite_series', username);
  if (!pending.length) return 0;
  const exact = new Map();
  const byKey = new Map();
  const display = new Map();
  for (const row of catalogRows) {
    if (row.name != null && !exact.has(row.name)) exact.set(row.name, row.id);
    const seriesKey = seriesCatalogKey(row.name);
    if (seriesKey && !byKey.has(seriesKey)) byKey.set(seriesKey, row.id);
    const displayKey = lower(row.display_name);
    if (displayKey && !display.has(displayKey)) display.set(displayKey, row.id);
  }
  const findCanonical = db.prepare('SELECT id FROM series_catalog WHERE name = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO favorite_series(username, series_id, created_at) VALUES(?, ?, ?)');
  const remove = db.prepare('DELETE FROM pending_favorite_series WHERE username = ? AND name = ?');
  let resolved = 0;
  for (const row of pending) {
    const key = seriesCatalogKey(row.name);
    let seriesId = exact.get(row.name) ?? exact.get(key);
    if (!seriesId) {
      seriesId = findCanonical.get(row.name)?.id
        ?? (key !== row.name ? findCanonical.get(key)?.id : undefined)
        ?? byKey.get(key)
        ?? display.get(lower(row.name));
    }
    if (!seriesId) continue;
    insert.run(row.username, seriesId, row.created_at || null);
    remove.run(row.username, row.name);
    resolved += 1;
  }
  return resolved;
}

/**
 * Resolve pending favorites for one user (or everybody) whose author / series exists now.
 * Returns the number of pending rows that became real favorites.
 *
 * @param {string|null} [username]
 * @returns {{ authors: number, series: number }}
 */
export function resolvePendingFavorites(username = null) {
  const user = username == null ? null : String(username);
  const byUser = user == null ? '' : 'WHERE username = ?';
  const args = user == null ? [] : [user];
  let authors = 0;
  let series = 0;

  if (hasTable('pending_favorite_authors') && hasTable('authors') && hasTable('favorite_authors')) {
    const pending = db.prepare(`SELECT username, name, created_at FROM pending_favorite_authors ${byUser}`).all(...args);
    if (pending.length) {
      const maps = buildAuthorMaps([...new Set(pending.map((row) => String(row.name)))]);
      const insert = db.prepare('INSERT OR IGNORE INTO favorite_authors(username, author_id, created_at) VALUES(?, ?, ?)');
      const remove = db.prepare('DELETE FROM pending_favorite_authors WHERE username = ? AND name = ?');
      for (const row of pending) {
        const key = lower(row.name);
        const authorId = maps.exact.get(row.name) ?? maps.lowered.get(key) ?? maps.display.get(key);
        if (!authorId) continue;
        insert.run(row.username, authorId, row.created_at || null);
        remove.run(row.username, row.name);
        authors += 1;
      }
    }
  }

  if (hasTable('pending_favorite_series') && hasTable('series_catalog') && hasTable('favorite_series')) {
    const pending = db.prepare(`SELECT username, name, created_at FROM pending_favorite_series ${byUser}`).all(...args);
    if (pending.length) {
      const names = [...new Set(pending.map((row) => String(row.name)))];
      const keys = names.map((name) => seriesCatalogKey(name));
      const maps = buildSeriesMaps(names, keys);
      const insert = db.prepare('INSERT OR IGNORE INTO favorite_series(username, series_id, created_at) VALUES(?, ?, ?)');
      const remove = db.prepare('DELETE FROM pending_favorite_series WHERE username = ? AND name = ?');
      for (const row of pending) {
        const key = seriesCatalogKey(row.name);
        const seriesId = maps.exact.get(row.name) ?? maps.exact.get(key) ?? maps.byKey.get(key) ?? maps.display.get(lower(row.name));
        if (!seriesId) continue;
        insert.run(row.username, seriesId, row.created_at || null);
        remove.run(row.username, row.name);
        series += 1;
      }
    }
  }

  return { authors, series };
}
