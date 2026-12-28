import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import { probeCalibreLibrary } from '../calibre.js';
import { findInpxFiles } from '../inpx-files.js';

fs.accessSync(workerData, fs.constants.R_OK);
parentPort.postMessage({
  calibre: probeCalibreLibrary(workerData),
  inpxFiles: findInpxFiles(workerData, { maxDepth: 2 })
});
