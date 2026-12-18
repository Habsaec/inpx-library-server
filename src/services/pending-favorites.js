/**
 * Favorites identified by name before the catalog has the author / series row.
 *
 * Portable restore writes favorites by catalog name, but a clean install may not be indexed yet.
 * Those names wait in `pending_favorite_authors` / `pending_favorite_series` and are moved into
 * the id-based favorite tables as soon as indexing (or a favorite toggle) creates the catalog row.
 * A pending row is still a persisted favorite: it survives restarts and backup round-trips.
 */
import { db } from '../db.js';

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/**
 * Resolve pending favorites for one user (or everybody) whose author / series exists now.
 * Returns the number of pending rows that became real favorites (or that were already present).
 *
 * @param {string|null} [username]
 * @returns {{ authors: number, series: number }}
 */
export function resolvePendingFavorites(username = null) {
  const user = username == null ? null : String(username);
  const byUser = user == null ? '' : 'WHERE p.username = ?';
  const byUserDelete = user == null ? '' : 'AND username = ?';
  const args = user == null ? [] : [user];
  let authors = 0;
  let series = 0;

  if (hasTable('pending_favorite_authors') && hasTable('authors') && hasTable('favorite_authors')) {
    db.prepare(`
      INSERT OR IGNORE INTO favorite_authors(username, author_id, created_at)
      SELECT p.username, a.id, p.created_at
      FROM pending_favorite_authors p
      JOIN authors a ON a.name = p.name
      ${byUser}
    `).run(...args);
    authors = db.prepare(`
      DELETE FROM pending_favorite_authors
      WHERE EXISTS (SELECT 1 FROM authors a WHERE a.name = pending_favorite_authors.name)
      ${byUserDelete}
    `).run(...args).changes;
  }

  if (hasTable('pending_favorite_series') && hasTable('series_catalog') && hasTable('favorite_series')) {
    db.prepare(`
      INSERT OR IGNORE INTO favorite_series(username, series_id, created_at)
      SELECT p.username, s.id, p.created_at
      FROM pending_favorite_series p
      JOIN series_catalog s ON s.name = p.name
      ${byUser}
    `).run(...args);
    series = db.prepare(`
      DELETE FROM pending_favorite_series
      WHERE EXISTS (SELECT 1 FROM series_catalog s WHERE s.name = pending_favorite_series.name)
      ${byUserDelete}
    `).run(...args).changes;
  }

  return { authors, series };
}
