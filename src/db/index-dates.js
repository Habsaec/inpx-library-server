import { db } from '../db.js';

// A full replacement commits its delete before the first import batch.
// Preserve the earliest snapshot across worker crashes and repeated attempts.
export function saveIndexDates(sourceId) {
  db.prepare(`INSERT OR IGNORE INTO index_previous_dates (source_id, id, created_at)
    SELECT source_id, id, created_at FROM books WHERE source_id = ?`).run(sourceId);
}

export function clearIndexDates(sourceId) {
  db.prepare('DELETE FROM index_previous_dates WHERE source_id = ?').run(sourceId);
}
