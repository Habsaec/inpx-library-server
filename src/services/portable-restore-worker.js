import { parentPort, workerData } from 'node:worker_threads';
import { db } from '../db.js';
import { importPortableBackup } from './portable-backup.js';

let result;
try {
  result = { summary: await importPortableBackup(workerData.filePath, workerData.options) };
} catch (error) {
  result = { error: { message: error.message, code: error.code } };
} finally {
  db.close();
}
parentPort.postMessage(result);
