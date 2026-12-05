import '../src/load-env.js';
import { db } from '../src/db.js';
import { mergeSeriesQualifierDuplicates } from '../src/inpx.js';

let exitCode = 0;
try {
  // The server already initialized the schema. The merge refreshes catalog counts itself.
  const merged = await mergeSeriesQualifierDuplicates();
  console.log(JSON.stringify({ merged }));
  db.close();
} catch (error) {
  console.error('[series] qualifier merge process failed:', error?.message || error);
  try { db.close(); } catch { /* ignore */ }
  exitCode = 1;
}
process.exit(exitCode);
