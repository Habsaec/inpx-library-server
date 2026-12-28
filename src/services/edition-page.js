// Rows are newest first. Only the requested page crosses the worker boundary.
export function readEditionPage(stmt, [offset, limit, ...bindings]) {
  const seen = new Set();
  const items = [];
  for (const row of stmt.iterate(...bindings)) {
    if (seen.has(row.__workKey)) continue;
    seen.add(row.__workKey);
    if (seen.size <= offset) continue;
    delete row.__workKey;
    items.push(row);
    if (items.length >= limit) break;
  }
  return items;
}
