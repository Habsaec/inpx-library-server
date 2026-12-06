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
 * for a signed node.exe). Try an installed Node with a matching module ABI.
 * When neither can use OS temp, give the bundled runtime an isolated temp
 * folder inside the workspace so it can still load matching native modules.
 */
function canWriteTemp(nodePath, env = process.env, moduleAbi = '') {
  const probe = spawnSync(nodePath, ['-e',
    "const fs=require('fs'),os=require('os'),path=require('path');"
    + 'if(process.argv[1] && process.versions.modules!==process.argv[1]) process.exit(1);'
    + "const d=fs.mkdtempSync(path.join(os.tmpdir(),'inpx-test-node-'));"
    + 'fs.rmSync(d,{recursive:true,force:true});',
    moduleAbi
  ], { stdio: 'ignore', windowsHide: true, timeout: 20000, env });
  return probe.status === 0;
}

function findCompatibleNode(nodeBin) {
  const moduleAbi = spawnSync(nodeBin, ['-p', 'process.versions.modules'], {
    encoding: 'utf8', windowsHide: true, timeout: 20000,
  }).stdout?.trim();
  if (!moduleAbi) return null;

  const installed = process.platform === 'win32'
    ? spawnSync('where.exe', ['node.exe'], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
      .stdout?.trim().split(/\r?\n/).filter(Boolean) || []
    : [];
  const candidates = new Set([process.execPath, ...installed]);
  candidates.delete(nodeBin);
  return [...candidates].find((candidate) => canWriteTemp(candidate, process.env, moduleAbi));
}

let nodeBin = fs.existsSync(bundledNode) ? bundledNode : process.execPath;
let testEnv = process.env;
let testTempDir = null;
if (!canWriteTemp(nodeBin)) {
  const compatibleNode = findCompatibleNode(nodeBin);
  if (compatibleNode) {
    nodeBin = compatibleNode;
    console.log(`[test] the bundled runtime cannot use the temp directory here; running tests with ${nodeBin}`);
  } else {
    try {
      const workspaceTemp = path.join(rootDir, 'tmp');
      fs.mkdirSync(workspaceTemp, { recursive: true });
      testTempDir = fs.mkdtempSync(path.join(workspaceTemp, 'test-run-'));
      testEnv = { ...process.env, TMPDIR: testTempDir, TMP: testTempDir, TEMP: testTempDir };
      if (!canWriteTemp(nodeBin, testEnv)) throw new Error('test runtime cannot write to the workspace temp directory');
      console.log('[test] using an isolated temp directory inside the workspace');
    } catch (error) {
      if (testTempDir) fs.rmSync(testTempDir, { recursive: true, force: true });
      console.error(`[test] could not prepare temporary storage: ${error.message}`);
      process.exit(1);
    }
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
  { cwd: rootDir, stdio: 'inherit', env: testEnv }
);

if (testTempDir) {
  try { fs.rmSync(testTempDir, { recursive: true, force: true }); } catch { /* best effort */ }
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
    /* A floor, not a target: the numbers now are ~80 / 69 / 80, so a drop of a few points fails CI.
       Raise them when the suite gets better, never lower to make a red build green. */
    '--test-coverage-lines=76',
    '--test-coverage-branches=66',
    '--test-coverage-functions=75',
  ];
}

