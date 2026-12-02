import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundledNode = path.join(rootDir, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
const testDir = path.join(rootDir, 'test');
const testEnvUrl = pathToFileURL(path.join(testDir, 'test-env.js')).href;
const testFiles = fs.readdirSync(testDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
  .map((entry) => path.join(testDir, entry.name))
  .sort();

/*
 * Prefer the bundled runtime (it matches the native modules), but a Node
 * binary that lives inside the workspace can be denied writes outside it by
 * a host sandbox (observed on Windows: mkdtemp in %TEMP% returns EPERM even
 * for a signed node.exe). Probe once; fall back to the system Node, or to a
 * copy of the bundled binary in the temp directory, instead of failing every
 * test file with EPERM.
 */
function canWriteTemp(nodePath) {
  const probe = spawnSync(nodePath, ['-e',
    "const fs=require('fs'),os=require('os'),path=require('path');"
    + "const d=fs.mkdtempSync(path.join(os.tmpdir(),'inpx-test-node-'));"
    + 'fs.rmSync(d,{recursive:true,force:true});'
  ], { stdio: 'ignore', windowsHide: true, timeout: 20000 });
  return probe.status === 0;
}

let nodeBin = fs.existsSync(bundledNode) ? bundledNode : process.execPath;
let cleanupNodeCopy = null;
if (!canWriteTemp(nodeBin)) {
  if (nodeBin !== process.execPath && canWriteTemp(process.execPath)) {
    nodeBin = process.execPath;
  } else {
    try {
      const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-test-node-'));
      const copyPath = path.join(copyDir, process.platform === 'win32' ? 'node.exe' : 'node');
      fs.copyFileSync(nodeBin, copyPath);
      if (process.platform !== 'win32') fs.chmodSync(copyPath, 0o755);
      nodeBin = copyPath;
      cleanupNodeCopy = () => fs.rmSync(copyDir, { recursive: true, force: true });
    } catch (error) {
      console.warn(`[test] could not prepare a temp copy of ${nodeBin}: ${error.message}`);
    }
  }
  if (nodeBin !== bundledNode) {
    console.log(`[test] the bundled runtime cannot use the temp directory here; running tests with ${nodeBin}`);
  }
}

const result = spawnSync(
  nodeBin,
  [
    '--import',
    testEnvUrl,
    '--test',
    ...coverageArgs(),
    ...testFiles,
  ],
  { cwd: rootDir, stdio: 'inherit' }
);

if (cleanupNodeCopy) {
  try { cleanupNodeCopy(); } catch { /* best effort */ }
}
process.exit(result.status ?? 1);

/**
 * `node scripts/run-tests.js --coverage` prints the built-in coverage report for the server
 * code only (src/**), so the percentage means "the shipped code", not "the tests themselves".
 * No extra dependency: Node 24 reports coverage natively.
 */
function coverageArgs() {
  if (!process.argv.includes('--coverage')) return [];
  return [
    '--experimental-test-coverage',
    '--test-coverage-include=src/**',
    '--test-coverage-exclude=test/**',
    /* A floor, not a target: the numbers now are ~73 / 68 / 73, so a drop of three points fails CI.
       Raise them when the suite gets better, never lower to make a red build green. */
    '--test-coverage-lines=70',
    '--test-coverage-branches=66',
    '--test-coverage-functions=69',
  ];
}

