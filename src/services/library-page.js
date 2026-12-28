import { db } from '../db.js';
import { queryAsync } from './query-pool.js';

const statements = new Map();

export function resetLibraryStatements() {
  statements.clear();
}

function prepared(sql) {
  if (!statements.has(sql)) {
    if (statements.size >= 64) statements.delete(statements.keys().next().value);
    statements.set(sql, db.prepare(sql));
  }
  return statements.get(sql);
}

// HTTP uses the read workers. Local callers keep the synchronous API (including
// visibility of their own uncommitted changes). Only hydrate the requested page.
export function readLibraryPage(countSql, countParams, pageSql, pageParams, background, hydrate, itemType) {
  function finish([row, rows]) {
    const result = { total: row.count, items: hydrate(rows) };
    if (itemType) result.itemType = itemType;
    return result;
  }
  if (background) {
    return Promise.all([
      queryAsync(countSql, countParams, { mode: 'get', lane: 'heavy' }),
      queryAsync(pageSql, pageParams, { lane: 'heavy' })
    ]).then(finish);
  }
  return finish([prepared(countSql).get(...countParams), prepared(pageSql).all(...pageParams)]);
}
