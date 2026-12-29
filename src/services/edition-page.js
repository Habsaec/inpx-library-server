// Rows are newest first. Only the requested page crosses the worker boundary.
export function readEditionPage(stmt, [offset, limit, ...bindings], key = '__workKey') {
  const seen = new Set();
  const items = [];
  for (const row of stmt.iterate(...bindings)) {
    if (seen.has(row[key])) continue;
    seen.add(row[key]);
    if (seen.size <= offset) continue;
    if (key === '__workKey') delete row[key];
    items.push(row);
    if (items.length >= limit) break;
  }
  return items;
}
