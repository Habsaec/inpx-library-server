import { initDb } from '../../src/db.js';
import { queryAsync } from '../../src/services/query-pool.js';

initDb();
const rows = await queryAsync('SELECT 1 AS x');
if (rows?.[0]?.x !== 1) process.exit(2);
console.log('RESULT', JSON.stringify(rows));
// Deliberately no stopQueryWorker(): an idle, unref'd worker must not keep the process alive.
