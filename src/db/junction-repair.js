// Avoid acquiring the SQLite writer lock for a clean catalog.
export function removeOrphanJunctions(db) {
  const removed = {};
  for (const [key, table] of Object.entries({
    authors: 'book_authors', series: 'book_series', genres: 'book_genres'
  })) {
    const where = `FROM ${table} WHERE book_id NOT IN (SELECT id FROM books)`;
    removed[key] = db.prepare(`SELECT 1 ${where} LIMIT 1`).get()
      ? db.prepare(`DELETE ${where}`).run().changes : 0;
  }
  return removed;
}
