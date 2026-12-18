/**
 * Favorites identified by name before the catalog has the author / series row.
 *
 * Portable/admin backup writes favorites by catalog name, but a clean install may not be indexed
 * yet. Those names wait in `pending_favorite_authors` / `pending_favorite_series` and are moved into
 * the id-based favorite tables as soon as indexing (or a favorite toggle) creates the catalog row.
 * Resolution uses the same name / display-name / normalized-series-key matching as user-backup.
 */
import { db } from '../db.js';
import { seriesCatalogKey } from '../catalog-normalize.js';

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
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
      const find = db.prepare(`
        SELECT id FROM authors
        WHERE name = ? OR display_name = ? COLLATE NOCASE
        LIMIT 1
      `);
      const insert = db.prepare('INSERT OR IGNORE INTO favorite_authors(username, author_id, created_at) VALUES(?, ?, ?)');
      const remove = db.prepare('DELETE FROM pending_favorite_authors WHERE username = ? AND name = ?');
      for (const row of pending) {
        const hit = find.get(row.name, row.name);
        if (!hit) continue;
        insert.run(row.username, hit.id, row.created_at || null);
        remove.run(row.username, row.name);
        authors += 1;
      }
    }
  }

  if (hasTable('pending_favorite_series') && hasTable('series_catalog') && hasTable('favorite_series')) {
    const pending = db.prepare(`SELECT username, name, created_at FROM pending_favorite_series ${byUser}`).all(...args);
    if (pending.length) {
      const find = db.prepare(`
        SELECT id FROM series_catalog
        WHERE name = ? OR name = ? OR display_name = ? COLLATE NOCASE
        LIMIT 1
      `);
      const insert = db.prepare('INSERT OR IGNORE INTO favorite_series(username, series_id, created_at) VALUES(?, ?, ?)');
      const remove = db.prepare('DELETE FROM pending_favorite_series WHERE username = ? AND name = ?');
      for (const row of pending) {
        const hit = find.get(row.name, seriesCatalogKey(row.name), row.name);
        if (!hit) continue;
        insert.run(row.username, hit.id, row.created_at || null);
        remove.run(row.username, row.name);
        series += 1;
      }
    }
  }

  return { authors, series };
}
