// Rows are newest first. Only the requested page crosses the worker boundary.
// First param may be a numeric offset or `{ offset, seenKeys, keepWorkKey }` for keyset-anchored sequential pages.
export function readEditionPage(stmt, [offsetOrOpts, limit, ...bindings], key = '__workKey') {
  const isOpts = offsetOrOpts && typeof offsetOrOpts === 'object';
  const offset = isOpts ? Math.max(0, Number(offsetOrOpts.offset) || 0) : offsetOrOpts;
  const priorSeen = isOpts && Array.isArray(offsetOrOpts.seenKeys) ? offsetOrOpts.seenKeys : null;
  const keepWorkKey = isOpts && Boolean(offsetOrOpts.keepWorkKey);
  const seen = priorSeen ? new Set(priorSeen) : new Set();
  const skipTarget = seen.size + offset;
  const items = [];
  for (const row of stmt.iterate(...bindings)) {
    if (seen.has(row[key])) continue;
    seen.add(row[key]);
    if (seen.size <= skipTarget) continue;
    if (key === '__workKey' && !keepWorkKey) delete row[key];
    items.push(row);
    if (items.length >= limit) break;
  }
  return items;
}
